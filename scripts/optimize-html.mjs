import { promises as fs } from 'fs';
import path from 'path';
import { minify } from 'html-minifier-terser';

const PUBLIC_DIR = path.resolve('public');

async function getHtmlFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await getHtmlFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.html')) {
      files.push(fullPath);
    }
  }
  return files;
}

function replaceCriticalCss(html) {
  // Replace synchronous critical css with preload + onload stylesheet link
  return html.replace(/<link\s+href="\/htp-critical\.css"\s+rel="stylesheet">/g,
    '<link rel="preload" href="/htp-critical.css" as="style" onload="this.rel=\'stylesheet\'">');
}

function ensureScriptDefer(html) {
  // Add defer to script tags that lack it and are not type="module"
  return html.replace(/<script\s+([^>]*src="[^"]+"[^>]*)(?!defer)(?!type="module")[^>]*>/g,
    (match, attrs) => {
      // If already has defer or type module, return unchanged
      if (/\bdefer\b/.test(attrs) || /\btype=[\"']module[\"']/.test(attrs)) return match;
      // Insert defer before closing >
      return `<script ${attrs} defer>`;
    });
}

function addLazyLoadingToImages(html) {
  // Add loading="lazy" to <img> tags that lack loading attribute and are not high priority
  return html.replace(/<img((?![^>]*\bloading=)[^>]*?)(?<!\bfetchpriority="high")>/gi,
    (match, attrs) => {
      // If fetchpriority high, keep as‑is
      if (/\bfetchpriority=[\"']high[\"']/.test(attrs)) return match;
      // Insert loading="lazy"
      return `<img${attrs} loading="lazy">`;
    });
}

async function processFile(filePath) {
  let content = await fs.readFile(filePath, 'utf8');
  // Apply transformations
  content = replaceCriticalCss(content);
  content = ensureScriptDefer(content);
  content = addLazyLoadingToImages(content);

  // Minify with html-minifier-terser
  const minified = await minify(content, {
    collapseWhitespace: true,
    removeComments: true,
    removeOptionalTags: true,
    minifyJS: true,
    minifyCSS: true,
    // keep closing slash for self‑closed tags to avoid breaking HTML parsers in older browsers
    keepClosingSlash: true,
  });

  await fs.writeFile(filePath, minified, 'utf8');
  console.log(`Optimized ${path.relative(process.cwd(), filePath)}`);
}

async function main() {
  const htmlFiles = await getHtmlFiles(PUBLIC_DIR);
  for (const file of htmlFiles) {
    try {
      await processFile(file);
    } catch (err) {
      console.error(`Error processing ${file}:`, err);
    }
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
