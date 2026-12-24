#!/usr/bin/env python3
"""
MOPS filings for every listed company: material news (重大訊息) and monthly
revenue (月營收), from the TWSE and TPEx open-data gateways.

    python3 pipeline/fetch_announcements.py

Each endpoint returns only its newest batch -- news: the companies' latest
day of announcements; revenue: the latest month reported so far -- so every
run merges what it gets into a store that keeps the history:

    web/data/raw/mops/news.json      the last KEEP_NEWS_DAYS days of announcements
    web/data/raw/mops/revenue.json   the last KEEP_REVENUE_MONTHS months, with the
                                     day each report was first seen

The whole market is stored, not just the watchlist: which stocks matter is the
export's question (pipeline/export_daily.py), and web/data/raw/ is never
published: it lives only in web/data/ and its R2 mirror (scripts/r2_sync.sh).
Four requests per run.

A source that fails is reported and skipped; the others are still merged. The
exit code is non-zero when any source failed, so daily_update.sh logs a warning.
"""

import json
import os
import re
import sys
import time
from datetime import date, timedelta

try:
    import requests
    import fetch_data as fd
except ImportError:  # --build-only runs with stdlib python3 (e.g. CI deploy job)
    requests = None
    fd = None

TWSE_API = "https://openapi.twse.com.tw/v1/opendata"
TPEX_API = "https://www.tpex.org.tw/openapi/v1"

# (kind, board) -> URL. L = 上市 (TWSE), O = 上櫃 (TPEx).
SOURCES = {
    ("news", "L"): f"{TWSE_API}/t187ap04_L",
    ("news", "O"): f"{TPEX_API}/mopsfin_t187ap04_O",
    ("revenue", "L"): f"{TWSE_API}/t187ap05_L",
    ("revenue", "O"): f"{TPEX_API}/mopsfin_t187ap05_O",
}

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = fd.DATA_DIR if fd else os.path.join(ROOT, "web", "data")
RAW_DIR = fd.RAW_DIR if fd else os.path.join(DATA_DIR, "raw")
MOPS_DIR = os.path.join(RAW_DIR, "mops")
NEWS_STORE = os.path.join(MOPS_DIR, "news.json")
REVENUE_STORE = os.path.join(MOPS_DIR, "revenue.json")
STOCK_MOPS_DIR = os.path.join(DATA_DIR, "stocks", "mops")

KEEP_NEWS_DAYS = 60
KEEP_REVENUE_MONTHS = 3
STOCK_REVENUE_MONTHS = 2
STOCK_NEWS_DAYS = 60
DETAIL_CHARS = 300      # 說明 can run to pages; the brief needs the gist

# Column names. TWSE spells them in Chinese (主旨 with a trailing space, which
# norm_keys strips). TPEx's mopsfin_t187ap05_O uses the same Chinese names; its
# news feed has not been checked against a live response, so the common
# English spellings are accepted too.
NEWS_COLS = {
    "symbol": ("公司代號", "SecuritiesCompanyCode", "CompanyCode"),
    "name": ("公司名稱", "CompanyName"),
    "date": ("發言日期", "SpeechDate", "Date"),
    "time": ("發言時間", "SpeechTime", "Time"),
    "subject": ("主旨", "Subject"),
    "clause": ("符合條款", "Terms", "Clause"),
    "event_date": ("事實發生日", "FactDate", "OccurrenceDate"),
    "detail": ("說明", "Description", "Explanation"),
}
REVENUE_COLS = {
    "symbol": ("公司代號", "SecuritiesCompanyCode", "CompanyCode"),
    "name": ("公司名稱", "CompanyName"),
    "period": ("資料年月", "DataYearMonth"),
    "revenue": ("營業收入-當月營收",),
    "mom_pct": ("營業收入-上月比較增減(%)",),
    "yoy_pct": ("營業收入-去年同月增減(%)",),
    "ytd_yoy_pct": ("累計營業收入-前期比較增減(%)",),
}


# --------------------------------------------------------------------------
# Parsing
# --------------------------------------------------------------------------

def norm_keys(row):
    return {str(k).strip(): v for k, v in row.items()}


def pick(row, names):
    for n in names:
        if n in row and row[n] not in (None, ""):
            return row[n]
    return None


def roc_date(raw):
    """'1151207' (ROC YYYMMDD) -> '2026-12-07'; also '115/12/07' and Gregorian forms."""
    if raw is None:
        return None
    s = str(raw).strip()
    m = re.fullmatch(r"(\d{2,3})(\d{2})(\d{2})", s)
    if m:
        try:
            return date(int(m.group(1)) + 1911, int(m.group(2)), int(m.group(3))).isoformat()
        except ValueError:
            return None
    return fd.parse_twse_date(s)


def roc_period(raw):
    """'11510' (ROC YYYMM) -> '2026-10'."""
    s = str(raw or "").strip()
    m = re.fullmatch(r"(\d{2,3})(\d{2})", s) or re.fullmatch(r"(\d{2,4})[/\-](\d{1,2})", s)
    if not m:
        return None
    y, mo = int(m.group(1)), int(m.group(2))
    y = y + 1911 if y < 1911 else y
    return f"{y:04d}-{mo:02d}" if 1 <= mo <= 12 else None


def clock(raw):
    """'83010' -> '08:30:10', '8:30' -> '08:30:00'. None when it is not a time of day."""
    s = str(raw or "").strip()
    m = (re.fullmatch(r"(\d{1,2}):(\d{2})(?::(\d{2}))?", s, re.ASCII)
         or re.fullmatch(r"(\d{2})(\d{2})(\d{2})", s.zfill(6) if len(s) >= 3 else "", re.ASCII))
    if not m:
        return None
    h, mi, sec = (int(x or 0) for x in m.groups())
    return f"{h:02d}:{mi:02d}:{sec:02d}" if h < 24 and mi < 60 and sec < 60 else None


def squeeze(text, limit=DETAIL_CHARS):
    s = re.sub(r"\s+", " ", str(text or "")).strip()
    return s if len(s) <= limit else s[:limit - 1].rstrip() + "…"


def parse_news(rows, board):
    out, skipped = [], 0
    for raw in rows:
        r = norm_keys(raw)
        sym = str(pick(r, NEWS_COLS["symbol"]) or "").strip()
        d = roc_date(pick(r, NEWS_COLS["date"]))
        subject = squeeze(pick(r, NEWS_COLS["subject"]), 200)
        if not sym or not d or not subject:
            skipped += 1
            continue
        out.append({"symbol": sym, "name": (str(pick(r, NEWS_COLS["name"]) or "").strip() or None),
                    "board": board, "date": d, "time": clock(pick(r, NEWS_COLS["time"])),
                    "subject": subject,
                    "clause": (str(pick(r, NEWS_COLS["clause"]) or "").strip() or None),
                    "event_date": roc_date(pick(r, NEWS_COLS["event_date"])),
                    "detail": squeeze(pick(r, NEWS_COLS["detail"])) or None})
    return out, skipped


def _pct(v):
    n = fd.parse_num(v)
    return None if n is None else round(n, 2)


def parse_revenue(rows, board):
    out, skipped = [], 0
    for raw in rows:
        r = norm_keys(raw)
        sym = str(pick(r, REVENUE_COLS["symbol"]) or "").strip()
        period = roc_period(pick(r, REVENUE_COLS["period"]))
        if not sym or not period:
            skipped += 1
            continue
        k = fd.parse_num(pick(r, REVENUE_COLS["revenue"]))     # 千元
        out.append({"symbol": sym, "name": (str(pick(r, REVENUE_COLS["name"]) or "").strip() or None),
                    "board": board, "period": period,
                    "revenue": None if k is None else int(round(k * 1000)),
                    "mom_pct": _pct(pick(r, REVENUE_COLS["mom_pct"])),
                    "yoy_pct": _pct(pick(r, REVENUE_COLS["yoy_pct"])),
                    "ytd_yoy_pct": _pct(pick(r, REVENUE_COLS["ytd_yoy_pct"]))})
    return out, skipped


# --------------------------------------------------------------------------
# The stores
# --------------------------------------------------------------------------

def load_store(path):
    """{'fetched': {source: date}, 'items': [...]}; empty when absent or unreadable."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            s = json.load(f)
        if isinstance(s, dict) and isinstance(s.get("items"), list):
            s.setdefault("fetched", {})
            return s
    except (OSError, ValueError):
        pass
    return {"fetched": {}, "items": []}


def news_key(n):
    return (n["symbol"], n["date"], n.get("time") or "", n["subject"])


def merge_news(store, items, today, keep_days=KEEP_NEWS_DAYS):
    """Add new announcements, drop ones older than keep_days. Returns how many were new."""
    have = {news_key(n): n for n in store["items"]}
    added = 0
    for n in items:
        k = news_key(n)
        if k not in have:
            added += 1
        have[k] = n
    cutoff = (today - timedelta(days=keep_days)).isoformat()
    store["items"] = sorted((n for n in have.values() if n["date"] >= cutoff),
                            key=lambda n: (n["date"], n.get("time") or "", n["symbol"]))
    return added


def merge_revenue(store, items, today, keep_months=KEEP_REVENUE_MONTHS):
    """
    Upsert by (symbol, period). first_seen is the day a report first appeared
    here -- the feed carries no per-company filing date -- and is kept across
    later runs that refresh its figures.
    """
    have = {(r["symbol"], r["period"]): r for r in store["items"]}
    added = 0
    for r in items:
        k = (r["symbol"], r["period"])
        old = have.get(k)
        if old is None:
            added += 1
        have[k] = dict(r, first_seen=old["first_seen"] if old else today.isoformat())
    periods = sorted({r["period"] for r in have.values()}, reverse=True)[:keep_months]
    store["items"] = sorted((r for r in have.values() if r["period"] in periods),
                            key=lambda r: (r["period"], r["symbol"]))
    return added


def _write_atomic(path, text):
    if fd is not None:
        return fd.write_atomic(path, text)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def save_store(path, store):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    _write_atomic(path, json.dumps(store, ensure_ascii=False, indent=1))


def write_stock_mops(stores, out_dir=STOCK_MOPS_DIR, today=None):
    """
    Emit one small lazy-loaded JS file per stock under web/data/stocks/mops/
    with the last STOCK_REVENUE_MONTHS months of revenue and STOCK_NEWS_DAYS
    days of material news. Removes stale files for stocks with no entries left.
    """
    os.makedirs(out_dir, exist_ok=True)
    cutoff = (today - timedelta(days=STOCK_NEWS_DAYS)).isoformat() if today else None
    news_items = []
    for n in stores.get("news", {}).get("items", []):
        sym = n.get("symbol", "")
        if not re.fullmatch(r"[0-9A-Za-z]+", sym):
            continue
        if cutoff and n["date"] < cutoff:
            continue
        news_items.append(n)
    news_since = min((n["date"] for n in news_items), default=None)

    by_sym = {}
    for r in stores.get("revenue", {}).get("items", []):
        sym = r.get("symbol", "")
        if not re.fullmatch(r"[0-9A-Za-z]+", sym):
            continue
        by_sym.setdefault(sym, {"rev": [], "news": []})["rev"].append({
            "p": r["period"], "v": r.get("revenue"),
            "mom": r.get("mom_pct"), "yoy": r.get("yoy_pct"), "ytd": r.get("ytd_yoy_pct"),
        })
    for n in news_items:
        sym = n["symbol"]
        entry = {"d": n["date"], "s": n["subject"]}
        if n.get("time"):
            entry["t"] = n["time"][:5]
        if n.get("event_date"):
            entry["ed"] = n["event_date"]
        if n.get("clause"):
            entry["c"] = n["clause"]
        if n.get("detail"):
            entry["b"] = n["detail"]
        by_sym.setdefault(sym, {"rev": [], "news": []})["news"].append(entry)

    # Never wipe existing per-stock files when both stores are empty (e.g. read error + outage).
    if not by_sym:
        return 0

    built_at = today.isoformat() if today else None
    written = set()
    for sym, data in by_sym.items():
        data["rev"].sort(key=lambda r: r["p"], reverse=True)
        data["rev"] = data["rev"][:STOCK_REVENUE_MONTHS]
        data["news"].sort(key=lambda n: (n["d"], n.get("t") or ""), reverse=True)
        if news_since is not None:
            data["ns"] = news_since
        if built_at is not None:
            data["at"] = built_at
        payload = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
        js = f"window.STOCK_MOPS=window.STOCK_MOPS||{{}};window.STOCK_MOPS[{json.dumps(sym)}]={payload};\n"
        path = os.path.join(out_dir, f"{sym}.js")
        written.add(f"{sym}.js")
        try:
            with open(path, "r", encoding="utf-8") as f:
                if f.read() == js:
                    continue
        except OSError:
            pass
        _write_atomic(path, js)

    for name in os.listdir(out_dir):
        if name.endswith(".js") and name not in written:
            try:
                os.remove(os.path.join(out_dir, name))
            except OSError:
                pass
    return len(written)


# --------------------------------------------------------------------------
# Fetching
# --------------------------------------------------------------------------

def get_rows(url, get=None):
    """The endpoint's JSON array, with the same retry/backoff as fetch_data.fetch."""
    get = get or fd.SESSION.get
    delay, last = 2.0, None
    for attempt in range(fd.MAX_RETRIES):
        try:
            r = get(url, timeout=60, headers={"Accept": "application/json"})
            if r.status_code == 429 or r.status_code >= 500:
                raise requests.HTTPError(f"HTTP {r.status_code}")
            r.raise_for_status()
            if r.text.lstrip().startswith("<"):
                raise ValueError("got HTML instead of JSON (rate limited or under maintenance)")
            rows = r.json()
            if not isinstance(rows, list):
                raise ValueError(f"expected a JSON array, got {type(rows).__name__}")
            return rows
        except Exception as e:  # noqa: BLE001 - retried, then reported
            last = e
            if attempt < fd.MAX_RETRIES - 1:
                time.sleep(delay)
                delay *= 2
    raise RuntimeError(f"{url}: failed after {fd.MAX_RETRIES} attempts: {last}")


def run(today=None, get=None, news_path=NEWS_STORE, revenue_path=REVENUE_STORE, pause=1.0, mops_dir=None):
    """Fetch all four sources and merge them. Returns a list of failure messages."""
    today = today or date.today()
    stores = {"news": load_store(news_path), "revenue": load_store(revenue_path)}
    parse = {"news": parse_news, "revenue": parse_revenue}
    merge = {"news": merge_news, "revenue": merge_revenue}
    failures = []
    succeeded = 0
    for i, ((kind, board), url) in enumerate(SOURCES.items()):
        if i and pause:
            time.sleep(pause)
        try:
            rows = get_rows(url, get=get)
            items, skipped = parse[kind](rows, board)
            if rows and not items:
                raise ValueError(f"none of {len(rows)} rows parsed; columns: "
                                 f"{sorted(norm_keys(rows[0]))}")
        except Exception as e:  # noqa: BLE001 - one source down must not stop the rest
            failures.append(f"{kind} {board}: {e}")
            print(f"  !! mops {kind} {board}: {e}", file=sys.stderr)
            continue
        added = merge[kind](stores[kind], items, today)
        stores[kind]["fetched"][f"{kind}-{board}"] = today.isoformat()
        succeeded += 1
        print(f"  mops {kind} {board}: {len(items)} rows, {added} new"
              + (f", {skipped} skipped" if skipped else ""))
    if succeeded > 0:
        save_store(news_path, stores["news"])
        save_store(revenue_path, stores["revenue"])
        if mops_dir is None and news_path == NEWS_STORE and revenue_path == REVENUE_STORE:
            mops_dir = STOCK_MOPS_DIR
        if mops_dir:
            n = write_stock_mops(stores, out_dir=mops_dir, today=today)
            print(f"  mops per-stock files: {n}")
    return failures


def build_from_stores(news_path=NEWS_STORE, revenue_path=REVENUE_STORE, mops_dir=STOCK_MOPS_DIR):
    """Rebuild per-stock MOPS JS files offline from existing raw stores."""
    stores = {"news": load_store(news_path), "revenue": load_store(revenue_path)}
    fetched = [d for s in stores.values() for d in s.get("fetched", {}).values() if d]
    ref_day = date.fromisoformat(max(fetched)) if fetched else date.today()
    n = write_stock_mops(stores, out_dir=mops_dir, today=ref_day)
    print(f"  mops per-stock files (offline): {n}")
    return n


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if "--build-only" in argv:
        build_from_stores()
        return 0
    failures = run()
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
