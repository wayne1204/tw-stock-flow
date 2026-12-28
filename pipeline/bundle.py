#!/usr/bin/env python3
"""
Build a single self-contained HTML file.

    python3 pipeline/bundle.py   ->  dist/taiex-today-standalone.html  (index.html)
                                     dist/taiex-atlas-standalone.html  (drawdown.html)

Inlines ECharts, the merged dataset and the page's local scripts and stylesheet into one file
per page, with no external requests at all. That file opens straight from a phone's filesystem, works fully
offline, and can be moved around by Drive / email / USB without carrying a
directory structure or needing a web server.

The normal pages are unchanged and still the thing to use on a desktop.
"""

import os
import re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB = os.path.join(ROOT, "web")
DIST = os.path.join(ROOT, "dist")
VENDOR = os.path.join(ROOT, "vendor")

# The CDN tag carries integrity / crossorigin attributes; the inlined copy needs neither.
CDN_RE = re.compile(r'<script src="(https://cdn\.jsdelivr\.net/[^"]+)"[^>]*></script>')
STYLE_RE = re.compile(r'<link rel="stylesheet" href="((?!https?:)[^"]+)">')
LOCAL_RE = re.compile(r'<script src="((?!https?:)[^"]+)"></script>')
# Scripts a page runs without (it shows — instead): dropped when not built.
OPTIONAL = {"data/margin-call.js", "data/screener.js", "data/market-pulse.js"}


def read(path):
    with open(path, "r", encoding="utf-8") as f:
        return f.read()


def safe(js):
    """
    A literal </script> (in any case) inside inlined JS would close the tag early. Escaping the
    slash is invisible to the JS parser but stops the HTML parser terminating.
    """
    return re.sub(r"</(script)", r"<\\/\1", js, flags=re.IGNORECASE)


def echarts_source(url):
    """Prefer the npm copy; otherwise download once and cache under vendor/."""
    local = os.path.join(ROOT, "node_modules", "echarts", "dist", "echarts.min.js")
    if os.path.exists(local):
        return read(local), "node_modules"

    ver = re.search(r"echarts@([^/]+)/", url)
    cache_name = f"echarts-{ver.group(1)}.min.js" if ver else "echarts.min.js"
    cached = os.path.join(VENDOR, cache_name)
    if os.path.exists(cached):
        return read(cached), "vendor cache"

    print(f"  ECharts not found locally; downloading once from {url}")
    try:
        import requests
        r = requests.get(url, timeout=60)
        r.raise_for_status()
    except Exception as e:  # noqa: BLE001
        raise SystemExit(
            f"ERROR: could not obtain ECharts ({e}).\n"
            f"Either run `npm install`, or place {cache_name} in vendor/.")
    os.makedirs(VENDOR, exist_ok=True)
    with open(cached, "w", encoding="utf-8") as f:
        f.write(r.text)
    return r.text, "downloaded"


# page -> standalone file. The correction-analysis page keeps the original
# bundle name; the daily dashboard gets its own.
PAGES = [("index.html", "taiex-today-standalone.html"),
         ("market.html", "taiex-market-standalone.html"),
         ("tpex.html", "taiex-tpex-standalone.html"),
         ("drawdown.html", "taiex-atlas-standalone.html")]


def build(page, out_name):
    html = read(os.path.join(WEB, page))

    # 1. ECharts, from the CDN URL the page already references
    m = CDN_RE.search(html)
    if not m:
        raise SystemExit(f"ERROR: could not find the ECharts CDN tag in {page}")
    src, origin = echarts_source(m.group(1))
    html = html.replace(m.group(0), f"<script>{safe(src)}</script>", 1)
    print(f"  inlined ECharts ({len(src)//1024} KB, from {origin})")

    # 2. Every local <script src=...>
    for tag, rel in [(mm.group(0), mm.group(1)) for mm in LOCAL_RE.finditer(html)]:
        path = os.path.join(WEB, rel)
        if not os.path.exists(path) and rel in OPTIONAL:
            html = html.replace(tag, "", 1)
            print(f"  skipped {rel} (not built; optional)")
            continue
        if not os.path.exists(path):
            raise SystemExit(f"ERROR: {rel} referenced by {page} but not found")
        body = read(path)
        html = html.replace(tag, f"<script>{safe(body)}</script>", 1)
        print(f"  inlined {rel} ({len(body)//1024} KB)")

    # 3. Every local stylesheet
    for tag, rel in [(mm.group(0), mm.group(1)) for mm in STYLE_RE.finditer(html)]:
        path = os.path.join(WEB, rel)
        if not os.path.exists(path):
            raise SystemExit(f"ERROR: {rel} referenced by {page} but not found")
        body = read(path)
        html = html.replace(tag, "<style>" + body + "</style>", 1)
        print(f"  inlined {rel} ({len(body)//1024} KB)")

    if "<script src=" in html or '<link rel="stylesheet"' in html:
        leftover = re.findall(r'<script src="[^"]+"|<link rel="stylesheet"[^>]*>', html)
        raise SystemExit(f"ERROR: unresolved external file(s) in {page}: {leftover}")

    os.makedirs(DIST, exist_ok=True)
    out = os.path.join(DIST, out_name)
    with open(out, "w", encoding="utf-8") as f:
        f.write(html)

    size = os.path.getsize(out) / 1024
    print(f"  -> {out}  ({size:.0f} KB, fully self-contained)\n")


def main():
    data_js = os.path.join(WEB, "data", "taiex-daily.js")
    if not os.path.exists(data_js):
        raise SystemExit(
            "ERROR: web/data/taiex-daily.js not found — run `python3 pipeline/fetch_data.py` first.\n"
            "This build refuses to produce a page with no data rather than shipping "
            "an empty shell.")
    for page, out_name in PAGES:
        print(f"{page}:")
        build(page, out_name)
    print("     Copy one to a phone and open it; no server and no network needed.")
    print("     (The page tabs still point at sibling files, which a lone copy does not have.)")


if __name__ == "__main__":
    main()
