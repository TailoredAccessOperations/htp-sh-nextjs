#!/usr/bin/env node
import esbuild from 'esbuild';
import { readFile, writeFile, stat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { minify } from 'html-minifier-terser';

const build = async () => {
  try {
    // Ensure dist/js directory exists
    await mkdir(join('public', 'dist', 'js'), { recursive: true });

    // Optimize JavaScript files with esbuild
    const jsFiles = [
      { src: join('public', 'js', 'btc-verify.js'), name: 'btc-verify', vendor: false },
      { src: join('public', 'js', 'satoshi-21e8.js'), name: 'satoshi-21e8', vendor: false },
      { src: join('public', 'js', 'btc-message.js'), name: 'btc-message', vendor: false },
      { src: join('public', 'js', 'vendor', 'noble-secp256k1.js'), name: 'noble-secp256k1', vendor: true }
    ];

    console.error('\n🔧 Optimizing JavaScript files...');
    let jsTotalOriginal = 0;
    let jsTotalMinified = 0;

    for (const { src, name, vendor } of jsFiles) {
      try {
        // Read original file
        const originalContent = await readFile(src, 'utf8');
        const originalSize = (await stat(src)).size;

        // Build with esbuild
        await esbuild.build({
          entryPoints: [src],
          bundle: true,
          minify: true,
          sourcemap: false,
          outfile: join('public', 'dist', 'js', `${name}.min.js`),
          format: 'esm',
          target: 'es2020',
          // Externalize noble-secp256k1 for non-vendor files
          external: vendor ? [] : ['noble-secp256k1'],
          // Define any global replacements if needed
          define: {
            'process.env.NODE_ENV': '"production"'
          },
          // Allow overwriting output files
          allowOverwrite: true
        });

        // Read minified file to get size
        const minifiedContent = await readFile(join('public', 'dist', 'js', `${name}.min.js`), 'utf8');
        const minifiedSize = Buffer.byteLength(minifiedContent, 'utf8');

        const savings = ((1 - minifiedSize / originalSize) * 100).toFixed(1);
        jsTotalOriginal += originalSize;
        jsTotalMinified += minifiedSize;
        console.error(`  ✅ ${name}.min.js: ${originalSize.toLocaleString()} → ${minifiedSize.toLocaleString()} bytes (${savings}% savings)`);
      } catch (e) {
        console.error(`  ❌ Failed to process ${src}:`, e.message);
      }
    }

    // Optimize HTML files
    const htmlFiles = [
      join('public', 'index.html'),
      join('public', 'money.html'),
      join('public', 'osint', 'index.html'),
      join('public', 'chat', 'index.html')
    ];

    console.error('\n🔧 Optimizing HTML files...');
    let htmlTotalOriginal = 0;
    let htmlTotalMinified = 0;

    for (const htmlFile of htmlFiles) {
      try {
        let content = await readFile(htmlFile, 'utf8');
        const originalSize = (await stat(htmlFile)).size;

        // Fix for money.html: ensure the style tag is closed
        if (htmlFile.endsWith('money.html')) {
          const styleOpenTag = '<style id="htp-money-theme">';
          const styleCloseTag = '</style>';
          if (content.includes(styleOpenTag) && !content.includes(styleCloseTag)) {
            content += styleCloseTag;
          }
        }

        const minified = await minify(content, {
          collapseWhitespace: true,
          removeComments: true,
          removeRedundantAttributes: true,
          removeEmptyAttributes: true,
          removeScriptTypeAttributes: true,
          removeStyleLinkTypeAttributes: true,
          sortClassName: true,
          sortAttributes: true,
          useShortDoctype: true,
          minifyCSS: false,   // Turned off because we minify CSS separately
          minifyJS: false     // Turned off because we minify JS separately
        });

        const minifiedSize = Buffer.byteLength(minified, 'utf8');
        await writeFile(htmlFile, minified, 'utf8');

        const savings = ((1 - minifiedSize / originalSize) * 100).toFixed(1);
        htmlTotalOriginal += originalSize;
        htmlTotalMinified += minifiedSize;
        console.error(`  ✅ ${htmlFile.split('/').pop()}: ${originalSize.toLocaleString()} → ${minifiedSize.toLocaleString()} bytes (${savings}% savings)`);
      } catch (e) {
        console.error(`  ❌ Failed to optimize ${htmlFile}:`, e.message);
      }
    }

    // Optimize CSS files with esbuild (which can minify CSS)
    const cssFiles = [
      join('public', 'sv-efferd-htp-theme.css'),
      join('public', 'sv-matrix-htp-theme.css'),
      join('public', 'sv-money-matrix-htp-theme.css'),
      join('public', 'sv-particles-htp-theme.css'),
      join('public', 'sv-agentation-htp-theme.css'),
      join('public', 'sv-table-htp-theme.css'),
      join('public', 'sv-blocks-htp-theme.css'),
      join('public', 'sv-animations-htp-theme.css'),
      join('public', 'htp-inline-theme.css')
    ];

    console.error('\n🔧 Optimizing CSS files...');
    let cssTotalOriginal = 0;
    let cssTotalMinified = 0;

    for (const cssFile of cssFiles) {
      try {
        const content = await readFile(cssFile, 'utf8');
        const originalSize = (await stat(cssFile)).size;

        // Use esbuild to minify CSS
        await esbuild.build({
          entryPoints: [cssFile],
          bundle: false, // we don't want to bundle, just minify
          minify: true,
          sourcemap: false,
          outfile: cssFile, // overwrite the original
          loader: { '.css': 'css' }, // treat .css files as CSS
          allowOverwrite: true
        });

        const minifiedContent = await readFile(cssFile, 'utf8');
        const minifiedSize = Buffer.byteLength(minifiedContent, 'utf8');

        const savings = ((1 - minifiedSize / originalSize) * 100).toFixed(1);
        cssTotalOriginal += originalSize;
        cssTotalMinified += minifiedSize;
        console.error(`  ✅ ${cssFile.split('/').pop()}: ${originalSize.toLocaleString()} → ${minifiedSize.toLocaleString()} bytes (${savings}% savings)`);
      } catch (e) {
        console.error(`  ❌ Failed to optimize ${cssFile}:`, e.message);
      }
    }

    // Summary
    console.error('\n📊 Optimization Summary:');
    console.error(`  JavaScript: ${jsTotalOriginal.toLocaleString()} → ${jsTotalMinified.toLocaleString()} bytes (${
      ((1 - jsTotalMinified / jsTotalOriginal) * 100).toFixed(1)}% savings)`);
    console.error(`  HTML: ${htmlTotalOriginal.toLocaleString()} → ${htmlTotalMinified.toLocaleString()} bytes (${
      ((1 - htmlTotalMinified / htmlTotalOriginal) * 100).toFixed(1)}% savings)`);
    console.error(`  CSS: ${cssTotalOriginal.toLocaleString()} → ${cssTotalMinified.toLocaleString()} bytes (${
      ((1 - cssTotalMinified / cssTotalOriginal) * 100).toFixed(1)}% savings)`);

    const grandTotalOriginal = jsTotalOriginal + htmlTotalOriginal + cssTotalOriginal;
    const grandTotalMinified = jsTotalMinified + htmlTotalMinified + cssTotalMinified;
    const grandTotalSavings = ((1 - grandTotalMinified / grandTotalOriginal) * 100).toFixed(1);
    console.error(`  Grand Total: ${grandTotalOriginal.toLocaleString()} → ${grandTotalMinified.toLocaleString()} bytes (${grandTotalSavings}% savings)`);

    console.error('\n🎉 Build completed successfully!');

  } catch (error) {
    console.error('❌ Build failed:', error);
    process.exit(1);
  }
};

build();