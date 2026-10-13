import { describe, it, expect, vi, afterEach } from "vitest";
import worker, { rewriteHtml, rewriteCss } from "../proxy-worker/src/index.js";

const ORIGIN = "https://htp.sh";
const PROXY_BASE = "/proxy";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("proxy rewriteHtml", () => {
  it("rewrites absolute own-origin urls", () => {
    const html = `<link href="https://htp.sh/css/htp-base.css">`;
    const out = rewriteHtml(html, ORIGIN);
    expect(out).toContain(`href="/proxy/css/htp-base.css"`);
  });

  it("rewrites root-relative urls", () => {
    const html = `<img src="/imgs/user.jpg">`;
    expect(rewriteHtml(html, ORIGIN)).toContain(`src="/proxy/imgs/user.jpg"`);
  });

  it("rewrites srcset candidates", () => {
    const html = `<img srcset="/imgs/a.jpg 480w, https://htp.sh/imgs/b.jpg 2x">`;
    const out = rewriteHtml(html, ORIGIN);
    expect(out).toContain(`srcset="/proxy/imgs/a.jpg 480w, /proxy/imgs/b.jpg 2x"`);
  });

  it("leaves external urls alone", () => {
    const html = `<a href="https://github.com/TailoredAccessOperations">gh</a><img src="https://fonts.gstatic.com/f.woff2">`;
    const out = rewriteHtml(html, ORIGIN);
    expect(out).toContain("https://github.com/TailoredAccessOperations");
    expect(out).toContain("https://fonts.gstatic.com/f.woff2");
  });

  it("leaves mailto/data/js/tel/fragment refs alone", () => {
    const html = `<a href="mailto:x@htp.sh">m</a><a href="#top">t</a><img src="data:image/png;base64,xx">`;
    const out = rewriteHtml(html, ORIGIN);
    expect(out).toContain("mailto:x@htp.sh");
    expect(out).toContain("#top");
    expect(out).toContain("data:image/png");
  });

  it("handles protocol-relative own-host and query/hash passthrough", () => {
    const html = `<link href="//htp.sh/css/x.css?v=2#f"><script src="/js/init.js"></script>`;
    const out = rewriteHtml(html, ORIGIN);
    expect(out).toContain(`href="/proxy/css/x.css?v=2#f"`);
    expect(out).toContain(`src="/proxy/js/init.js"`);
  });

  it("leaves third-party protocol-relative urls alone", () => {
    const html = `<img src="//sv-table.vercel.app/logo.png">`;
    expect(rewriteHtml(html, ORIGIN)).toContain('src="//sv-table.vercel.app/logo.png"');
  });

  it("rewrites url() inside inline styles and css", () => {
    const html = `<div style="background:url(/imgs/wrong.webp)">x</div>`;
    expect(rewriteHtml(html, ORIGIN)).toContain("url(/proxy/imgs/wrong.webp)");
    const css = `.a{background:url(https://htp.sh/imgs/user.jpg) no-repeat}`;
    expect(rewriteCss(css, ORIGIN)).toContain("url(/proxy/imgs/user.jpg)");
    expect(rewriteCss(css, ORIGIN)).toContain("no-repeat");
  });
});

describe("proxy worker fetch handler", () => {
  it("proxies html and rewrites links + strips frame-blocking headers", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(`<a href="/money">m</a><img src="https://htp.sh/imgs/user.jpg">`, {
          headers: {
            "content-type": "text/html",
            "x-frame-options": "DENY",
            "content-security-policy": "frame-ancestors 'none'",
          },
        })
      )
    );

    const res = await worker.fetch(new Request(`https://x.workers.dev${PROXY_BASE}/`), {});
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain(`href="/proxy/money"`);
    expect(text).toContain(`src="/proxy/imgs/user.jpg"`);
    expect(res.headers.get("x-frame-options")).toBeNull();
    expect(res.headers.get("content-security-policy")).toBeNull();
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("cache-control")).toMatch(/max-age=300/);
  });

  it("forwards query strings to the origin", async () => {
    const mock = vi.fn(async (_url) => new Response("ok", { headers: { "content-type": "text/plain" } }));
    vi.stubGlobal("fetch", mock);

    const res = await worker.fetch(new Request(`https://x.workers.dev${PROXY_BASE}/money?mode=dark`), {});
    await res.text();
    const called = mock.mock.calls[0][0];
    expect(String(called)).toBe(`${ORIGIN}/money?mode=dark`);
  });

  it("rejects non-GET/HEAD methods", async () => {
    const res = await worker.fetch(new Request(`https://x.workers.dev${PROXY_BASE}/`, { method: "POST" }), {});
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET, HEAD");
  });

  it("returns 404 when no asset and not a proxy path", async () => {
    const res = await worker.fetch(new Request(`https://x.workers.dev/somewhere`), {});
    expect(res.status).toBe(404);
  });
});