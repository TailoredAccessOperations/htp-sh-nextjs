const DEFAULT_ORIGIN = "https://htp.sh";
const PROXY_BASE = "/proxy";

const ATTR_RE = /(\b(?:href|src|srcset|action|poster)\s*=\s*)(["'])(.*?)\2/gi;
const CSS_URL_RE = /url\(\s*(["']?)([^"')\s]+)\1\s*\)/gi;

function rewriteUrl(value, originHost, proxyBase) {
  const v = value.trim();
  if (!v) return value;
  if (/^(#|data:|mailto:|javascript:|tel:|\?)/i.test(v)) return value;
  if (v.startsWith("//")) {
    const rest = v.slice(2);
    const slash = rest.indexOf("/");
    const host = slash === -1 ? rest : rest.slice(0, slash);
    const path = slash === -1 ? "/" : rest.slice(slash);
    if (host.toLowerCase() !== originHost.toLowerCase()) return value;
    return proxyBase + path;
  }
  const absolute = /^(https?:)\/\/([^/]+)(.*)$/i.exec(v);
  if (absolute) {
    if (absolute[2].toLowerCase() !== originHost.toLowerCase()) return value;
    const rest = absolute[3] || "/";
    return proxyBase + (rest.startsWith("/") ? rest : "/" + rest);
  }
  if (v.startsWith("/")) return proxyBase + v;
  return value;
}

function rewriteSrcset(value, originHost, proxyBase) {
  return value
    .split(",")
    .map((candidate) => {
      const token = candidate.trim().split(/\s+/);
      if (!token[0]) return candidate;
      const url = rewriteUrl(token[0], originHost, proxyBase);
      return [url, ...token.slice(1)].join(" ");
    })
    .join(", ");
}

export function rewriteHtml(html, origin, proxyBase = PROXY_BASE) {
  const originHost = new URL(origin).host;
  return html
    .replace(ATTR_RE, (match, attr, quote, value) => {
      const isSrcset = attr.toLowerCase().startsWith("srcset");
      const out = isSrcset
        ? rewriteSrcset(value, originHost, proxyBase)
        : rewriteUrl(value, originHost, proxyBase);
      return attr + quote + out + quote;
    })
    .replace(CSS_URL_RE, (match, quote, url) =>
      match.replace(url, rewriteUrl(url, originHost, proxyBase))
    );
}

export function rewriteCss(css, origin, proxyBase = PROXY_BASE) {
  const originHost = new URL(origin).host;
  return css.replace(CSS_URL_RE, (match, quote, url) =>
    match.replace(url, rewriteUrl(url, originHost, proxyBase))
  );
}

function proxyPostProcess(upstream, origin, method) {
  const ct = (upstream.headers.get("content-type") || "").toLowerCase();
  const isHtml = ct.includes("text/html");
  const isCss = ct.includes("text/css");

  const headers = new Headers(upstream.headers);
  headers.delete("content-security-policy");
  headers.delete("x-frame-options");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Cache-Control", upstream.status >= 400 ? "no-store" : "public, max-age=300, s-maxage=300");
  headers.set("X-Content-Type-Options", "nosniff");

  if (method === "HEAD") {
    return new Response(null, { status: upstream.status, headers });
  }

  if (isHtml || isCss) {
    const text = upstream.text();
    return text.then((body) => {
      const out = isHtml
        ? rewriteHtml(body, origin)
        : rewriteCss(body, origin);
      return new Response(out, { status: upstream.status, headers });
    });
  }

  return new Response(upstream.body, { status: upstream.status, headers });
}

function assetPostProcess(res, method, pathname) {
  const headers = new Headers(res.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Cache-Control", res.status >= 400 ? "no-store" : "public, max-age=300, s-maxage=3600");
  if (method === "HEAD") return new Response(null, { status: res.status, headers });
  return new Response(res.body, { status: res.status, headers });
}

export default {
  async fetch(request, env) {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD", "Cache-Control": "no-store" },
      });
    }

    const url = new URL(request.url);
    const origin = (env && env.ORIGIN) || DEFAULT_ORIGIN;

    if (url.pathname === PROXY_BASE || url.pathname.startsWith(PROXY_BASE + "/")) {
      let rest = url.pathname.slice(PROXY_BASE.length);
      if (!rest.startsWith("/")) rest = "/" + rest;
      const target = origin + rest + url.search;
      const upstream = await fetch(target, {
        headers: {
          "User-Agent": request.headers.get("user-agent") || "htp-sh-proxy/1.0",
          Accept: request.headers.get("accept") || "*/*",
        },
        cf: { cacheEverything: true, cacheTtl: 300 },
      });
      return proxyPostProcess(upstream, origin, method);
    }

    if (env && env.ASSETS) {
      const res = await env.ASSETS.fetch(request);
      return assetPostProcess(res, method, url.pathname);
    }

    return new Response("Not Found", {
      status: 404,
      headers: { "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" },
    });
  },
};