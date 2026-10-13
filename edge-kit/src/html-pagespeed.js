/**
 * html-pagespeed.js — PageSpeed HTML-filter engine (tokenizer + pure rewrites).
 *
 * Filters implemented (safe at the edge, no DOM/browser):
 *   remove_comments    → strips <!--...--> (never inside raw text)
 *   collapse_whitespace→ normalizes runs inside text tokens (raw text like
 *                        <script>/<style>/<pre>/<textarea> is preserved)
 *   remove_quotes      → drops quotes only from attr values that can't gain
 *                        whitespace or special meaning (conservative charset)
 *   add_head           → inserts a <head> element when none exists
 *
 * A single char-scan tokenizer yields byte-exact text/tag/rawtext/comment
 * segments so filters can't corrupt script/style bodies (no regex-over-HTML).
 */

const RAW_TEXT = /^(?:script|style|pre|textarea)$/i;

function pushText(tokens, html, start, end) {
  if (end > start) tokens.push({ type: 'text', value: html.slice(start, end) });
}

/**
 * Tokenize an HTML document into { type, value } segments:
 *   text     — plain markup text     (collapse/trim targets)
 *   tag      — <...> including doctype/comments handled separately
 *   comment  — <!--...-->              (removed by remove_comments)
 *   rawtext  — contents between <script>/<style>/<pre>/<textarea>
 */
export function tokenizeHtml(html) {
  const tokens = [];
  let i = 0;
  let textStart = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      pushText(tokens, html, textStart, n);
      break;
    }
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      const end = close === -1 ? n : close + 3;
      pushText(tokens, html, textStart, lt);
      tokens.push({ type: 'comment', value: html.slice(lt, end) });
      i = end;
      textStart = end;
      continue;
    }
    const openRaw = /^<(script|style|pre|textarea)\b/i.exec(html.slice(lt, lt + 64));
    if (openRaw) {
      const name = openRaw[1];
      const openEnd = html.indexOf('>', lt);
      const afterOpen = openEnd === -1 ? n : openEnd + 1;
      pushText(tokens, html, textStart, lt);
      tokens.push({ type: 'tag', value: html.slice(lt, afterOpen) });
      // raw text until the matching close tag
      const closeRe = new RegExp(`<\\/${name}\\s*>`, 'i');
      const closeM = closeRe.exec(html.slice(afterOpen));
      if (!closeM) { pushText(tokens, html, afterOpen, n); break; }
      const rawEnd = afterOpen + closeM.index;
      if (rawEnd > afterOpen) tokens.push({ type: 'rawtext', value: html.slice(afterOpen, rawEnd) });
      const closeEnd = rawEnd + closeM[0].length;
      tokens.push({ type: 'rawclose', value: html.slice(rawEnd, closeEnd) });
      i = closeEnd;
      textStart = closeEnd;
      continue;
    }
    if (html.startsWith('<![CDATA[', lt)) {
      const close = html.indexOf(']]>', lt + 9);
      const end = close === -1 ? n : close + 3;
      pushText(tokens, html, textStart, lt);
      tokens.push({ type: 'rawtext', value: html.slice(lt, end) });
      i = end;
      textStart = end;
      continue;
    }
    // ordinary tag (or <!doctype / <?pi): ends at the next '>'
    const gt = html.indexOf('>', lt);
    const end = gt === -1 ? n : gt + 1;
    pushText(tokens, html, textStart, lt);
    tokens.push({ type: 'tag', value: html.slice(lt, end) });
    i = end;
    textStart = end;
  }
  pushText(tokens, html, textStart, n);
  return tokens;
}

const serialize = (tokens) => tokens.map((t) => t.value).join('');

/**
 * remove_comments + collapse_whitespace + remove_quotes + add_head, applied
 * as one tokenizer pass. Individual filters are still exported for testing.
 */
export function rewriteHtml(html, opts = {}) {
  const tokens = tokenizeHtml(html);
  const dropComments = opts.removeComments !== false;
  const collapse = opts.collapseWhitespace !== false;
  const unquote = opts.removeQuotes !== false;

  const out = [];
  for (const t of tokens) {
    if (t.type === 'comment' && dropComments) continue;
    if (t.type === 'text' && collapse) {
      const collapsed = collapseText(t.value);
      if (!collapsed) continue;
      out.push({ type: 'text', value: collapsed });
      continue;
    }
    out.push(unquote && t.type === 'tag' ? { type: 'tag', value: unquoteTag(t.value) } : t);
  }

  let result = serialize(out);
  if (opts.addHead !== false && !/<head\b/i.test(result)) {
    const head = '<head></head>';
    if (/<html\b[^>]*>/i.test(result)) result = result.replace(/<html\b[^>]*>/i, '$&' + head);
    else result = head + result;
  }
  return result;
}

const WS_RUN = /[ \t\r\n\f]+/g;
const collapseText = (s) => s.replace(WS_RUN, (m) => (m.length > 1 || /\n/.test(m) ? ' ' : m));

/** Drop quotes only when the value cannot contain whitespace or specials. */
const SAFE_VALUE = /^[\w.\-/:%@+?&~!#$*_,;=~]+$/;
const QUOTED_ATTR = /\s([\w:-]+)\s*=\s*(["'])([^"']*?)\2/g;

export function unquoteTag(tag) {
  return tag.replace(QUOTED_ATTR, (whole, name, q, value) =>
    SAFE_VALUE.test(value) ? ` ${name}=${value}` : whole,
  );
}

/**
 * rewrite_css (conservative minify): drops comments (keeping /*! license
 * blocks), collapses whitespace runs, and trims whitespace next to CSS
 * punctuation — never touches quoted strings or url(...) payloads.
 */
const CSS_STRING = /'([^'\\]|\\.)*'|"([^"\\]|\\.)*"/g;

export function minifyCss(css) {
  let out = '';
  let last = 0;
  CSS_STRING.lastIndex = 0;
  let m;
  while ((m = CSS_STRING.exec(css))) {
    out += compressCssRange(css.slice(last, m.index));
    out += m[0];
    last = m.index + m[0].length;
  }
  out += compressCssRange(css.slice(last));
  return out;
}

function compressCssRange(block) {
  return block
    .replace(/\/\*!\s[\s\S]*?\*\/|\/\*[\s\S]*?\*\//g, (mm) => (mm.startsWith('/*!') ? mm : ''))
    .replace(/[ \t\r\n\f]+/g, ' ')
    .replace(/\*\/\s+/g, '*/')                 // license comments hug the next token
    .replace(/\s*([{}:;,])\s*/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/;\s*}/g, '}')
    .trim();
}