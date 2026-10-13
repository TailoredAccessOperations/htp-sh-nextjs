#!/usr/bin/env python3
import argparse
import os
import posixpath
import re
import subprocess
import sys
import urllib.parse

CURL = "curl"
UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"

ATTR_RE = re.compile(
    r"""(\b(?:href|src|srcset|poster|action)\s*=\s*)(["'])(.*?)\2""",
    re.IGNORECASE | re.DOTALL,
)

SKIP_PREFIXES = ("#", "data:", "mailto:", "javascript:", "tel:", "?", "//")

def fetch(url):
    try:
        proc = subprocess.run(
            [CURL, "-sfL", "--compressed", "-A", UA, "--connect-timeout", "15",
             "--max-time", "300", "-w", "\n#HTP#%{http_code}#HTP#%{content_type}\n", url],
            capture_output=True,
        )
    except OSError:
        return None, "", b""
    out = proc.stdout
    marker = b"\n#HTP#"
    if marker not in out:
        return None, "", b""
    head, _, tail = out.rpartition(marker)
    code_str, _, ct = tail.decode("latin-1").partition("#HTP#")
    return int(code_str), ct.strip().split(";")[0].strip(), head

def is_html(ct, head):
    if ct.startswith("text/html"):
        return True
    for sniff in (b"<!doctype", b"<html", b"<!DOCTYPE", b"<HTML"):
        if head.lstrip().startswith(sniff):
            return True
    return False

def host_of(base):
    parts = urllib.parse.urlsplit(base)
    return parts.netloc.lower(), parts.scheme.lower()

def split_frag(value):
    if "#" in value:
        value, _, frag = value.partition("#")
        return value, "#" + frag
    return value, ""

def skip_value(value):
    if not value:
        return True
    if any(value.startswith(p) for p in SKIP_PREFIXES):
        return True
    low = value.lower()
    if "${" in low or "uname" in low or "swap" in low:
        return True
    if " " in urllib.parse.unquote(value):
        return True
    return False

def local_name_for(web_path, html):
    decoded = urllib.parse.unquote(web_path)
    if decoded == "":
        decoded = "/"
    if decoded.endswith("/"):
        decoded += "index.html"
    elif html and "." not in posixpath.basename(decoded):
        decoded += ".html"
    return decoded

def safe_local(local):
    norm = posixpath.normpath(local.replace("\\", "/"))
    if norm in (".", "..") or norm.startswith("../"):
        return None
    return norm

class MirrorWriter:
    def __init__(self, base, out_dir, no_assets):
        self.origin_netloc, self.scheme = host_of(base)
        self.origin = f"{self.scheme}://{self.origin_netloc}"
        self.out = out_dir
        self.no_assets = no_assets
        self.registry = {}
        self.fetched = set()
        self.pages_seen = set()

    def target(self, web_path, html=False):
        local = local_name_for(web_path, html)
        local = safe_local(local)
        if local is None:
            return None
        return os.path.join(self.out, *local.split("/"))

    def fetch_and_save(self, web_path):
        if web_path in self.fetched:
            return None, False
        self.fetched.add(web_path)
        url = self.origin + web_path
        code, ct, body = fetch(url)
        if code is None or code >= 400:
            print(f"SKIP {code} {url}")
            return None, False
        is_html_page = is_html(ct, body)
        local = self.target(web_path, is_html_page)
        if local is None:
            print(f"SKIP unsafe path {web_path}")
            return None, False
        os.makedirs(os.path.dirname(local) or self.out, exist_ok=True)
        self.registry[web_path] = local
        if self.no_assets and not is_html_page:
            return local, False
        with open(local, "wb") as fh:
            fh.write(body)
        print(f"SAVE  {url} -> {os.path.relpath(local, self.out)}")
        return local, is_html_page

    def rewrite_ref(self, value, cur_web, cur_local_dir):
        orig = value
        value, frag = split_frag(value.strip())
        if skip_value(value):
            return orig
        joined = urllib.parse.urljoin(self.origin + cur_web, value)
        parts = urllib.parse.urlsplit(joined)
        if parts.netloc.lower() != self.origin_netloc:
            return orig
        web_path = urllib.parse.unquote(parts.path) or "/"
        if web_path == "/":
            web_path = "/"
        local = local_name_for(web_path, True)
        local = safe_local(local)
        if local is None:
            return orig
        local_file = os.path.join(self.out, *local.split("/"))
        rel = os.path.relpath(local_file, os.path.join(self.out, cur_local_dir))
        return rel.replace(os.sep, "/") + frag

    def rewrite_html(self, text, cur_web, cur_local_dir):
        def repl(match):
            attr = match.group(1)
            quote = match.group(2)
            value = match.group(3)
            if attr.strip().lower().startswith("srcset"):
                cs = []
                for cand in value.split(","):
                    token = cand.strip().split()
                    if not token:
                        cs.append(cand)
                        continue
                    out = self.rewrite_ref(token[0], cur_web, cur_local_dir)
                    cs.append((out + " " + " ".join(token[1:]).strip()).strip() if token[1:] else out)
                new_value = ", ".join(c for c in cs if c)
            else:
                new_value = self.rewrite_ref(value, cur_web, cur_local_dir)
            return attr + quote + new_value + quote
        return ATTR_RE.sub(repl, text)

    def collect_refs(self, text, base_web, base_local_dir):
        out = []
        for match in ATTR_RE.finditer(text):
            attr = match.group(1).strip().lower()
            value = match.group(3)
            if attr.startswith("srcset"):
                for cand in value.split(","):
                    token = cand.strip().split()
                    if token:
                        out.append(token[0])
            else:
                out.append(value)
        for value in out:
            value = split_frag(value.strip())[0]
            if skip_value(value):
                continue
            if value.startswith("//"):
                continue
            joined = urllib.parse.urljoin(self.origin + base_web, value)
            parts = urllib.parse.urlsplit(joined)
            if parts.netloc.lower() != self.origin_netloc:
                continue
            yield urllib.parse.unquote(parts.path) or "/"

    def crawl(self, max_pages):
        queue = ["/"]
        parsed = 0
        while queue and parsed < max_pages:
            web_path = queue.pop(0)
            if web_path in self.pages_seen:
                continue
            local, is_page = self.fetch_and_save(web_path)
            if local is None:
                continue
            if not is_page:
                continue
            parsed += 1
            self.pages_seen.add(web_path)
            with open(local, "r", encoding="utf-8", errors="replace") as fh:
                text = fh.read()
            cur_local_dir = os.path.dirname(os.path.relpath(local, self.out)).replace(os.sep, "/")
            for ref in self.collect_refs(text, web_path, cur_local_dir):
                if ref not in self.pages_seen and ref not in self.fetched:
                    queue.append(ref)
            rewritten = self.rewrite_html(text, web_path, cur_local_dir)
            if rewritten != text:
                with open(local, "w", encoding="utf-8") as fh:
                    fh.write(rewritten)
        return parsed

def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Mirror https://htp.sh to disk. curl does the fetching; Python crawls and rewrites links."
    )
    parser.add_argument("--base", default="https://htp.sh", help="Origin to mirror (default: https://htp.sh)")
    parser.add_argument("--out", default="mirror", help="Output directory (default: mirror)")
    parser.add_argument("--max-pages", type=int, default=200, help="Max HTML pages to parse (default: 200)")
    parser.add_argument("--no-assets", action="store_true", help="Download pages but skip non-HTML assets")
    args = parser.parse_args(argv)

    writer = MirrorWriter(args.base, args.out, args.no_assets)
    parsed = writer.crawl(args.max_pages)
    print(f"parsed {parsed} pages into {args.out}")
    return 0

if __name__ == "__main__":
    sys.exit(main())