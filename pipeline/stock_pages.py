#!/usr/bin/env python3
"""
Third-party pages for fetch_stocks.py: weekly shareholder distribution
(norway.twsthr.info) and broker tables / main force (fubon-ebrokerdj, "DJ").

These are HTML pages, not JSON APIs: fetch_page() caches the raw body and the
parsers below pull the tables out of it. Broker pages cost one request per
stock per session, so only the tracked stocks get them.

Note: Chinese string literals below are matched against page content
(column headers, labels). They are data and must not be translated.
"""

import html
import json
import os
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, timedelta

import requests

import fetch_data as fd

# DJ broker pages are paced on their own: 0.8 s between requests per worker,
# doubled (up to DJ_SLEEP_MAX) whenever a request fails, so a site that starts
# pushing back is met with a slower crawl rather than a burst of retries. Every
# DJ_RECOVER clean requests in a row halve it again, so a passing hiccup does
# not slow the rest of a long backfill. DJ_WORKERS concurrent workers fetch
# missing/stale DJ pages ahead of build_stock(); a short backoff cooldown keeps
# simultaneous timeouts from one server hiccup from compounding the penalty.
DJ_WORKERS = 3
DJ_SLEEP, DJ_SLEEP_MAX, DJ_RECOVER = 0.8, 3.2, 200
DJ_BACKOFF_COOLDOWN = 5.0
_dj = {"sleep": DJ_SLEEP, "ok": 0, "backed_off_at": 0.0}
_dj_lock = threading.Lock()
_dj_tls = threading.local()


def _worker_session():
    """One requests.Session per worker thread (requests.Session is not thread-safe)."""
    s = getattr(_dj_tls, "session", None)
    if s is None:
        s = requests.Session()
        s.headers.update(fd.HEADERS)
        _dj_tls.session = s
    return s

HOLDERS_URL = "https://norway.twsthr.info/StockHolders.aspx?stock={code}"
DJ_BASE = "https://fubon-ebrokerdj.fbs.com.tw"
# zco_<code>_N.djhtm is a window as of the latest session, N from the page's own
# <select name="D">: 2 = 5 days, 4 = 20. Only these are fetched: the one-day
# page repeats the day table below, and 主力 is each day table's own totals.
DJ_BROKER_PERIODS = {"5": "_2", "20": "_4"}
DJ_BROKER_URL = DJ_BASE + "/z/zc/zco/zco_{code}{suffix}.djhtm"
# Custom range (e = from, f = to, unpadded Y-M-D): one session's broker table
# for any past day. Past days never change, so these are cached for good.
DJ_BROKER_DAY_URL = DJ_BASE + "/z/zc/zco/zco.djhtm?a={code}&e={d}&f={d}"


def fetch_page(source, key, url, encoding, rebuild_only=False, permanent=False,
               fresh_since=None):
    """
    GET a third-party page, cached for the day it was fetched on. These pages
    always show "latest", so there is no closed period to cache forever; one
    fetch per day per page is all a daily job needs. Returns text or None.
    A failed fetch falls back to the last copy on disk.

    `permanent` marks a page about a closed period (a past session): any
    cached copy is final. The caller drops a copy that turns out not to cover
    the period asked for (see fetch_broker_day). `fresh_since` (ISO date)
    accepts any copy fetched on or after it, for pages that change weekly.
    """
    cp = fd._cache_path(source, key)
    cached = fd.read_cache(cp)
    if cached is not None:
        if (rebuild_only or permanent
                or (cached.get("_fetchedOn") or "") >= (fresh_since or date.today().isoformat())):
            with _dj_lock:
                fd._stats["cache_hits"] += 1
            return cached.get("body")
    if rebuild_only:
        return None

    sess = getattr(_dj_tls, "session", None) or fd.SESSION
    delay, last_err = 2.0, None
    for attempt in range(fd.MAX_RETRIES):
        try:
            with _dj_lock:
                fd._stats["requests"] += 1
            r = sess.get(url, timeout=30, headers={"Referer": url})
            r.raise_for_status()
            body = r.content.decode(encoding, errors="replace")
            fd.write_atomic(cp, json.dumps({"_fetchedOn": date.today().isoformat(), "url": url,
                                            "body": body}, ensure_ascii=False))
            if source.startswith("DJ_"):
                with _dj_lock:
                    _dj["ok"] += 1
                    if _dj["ok"] >= DJ_RECOVER and _dj["sleep"] > DJ_SLEEP:
                        _dj["sleep"], _dj["ok"] = max(_dj["sleep"] / 2, DJ_SLEEP), 0
                        print(f"  .. DJ pacing back to {_dj['sleep']:.1f}s",
                              file=sys.stderr, flush=True)
                    pause = _dj["sleep"]
            else:
                pause = fd.SLEEP_BASE
            time.sleep(pause)
            return body
        except Exception as e:  # noqa: BLE001 - same retry policy as fetch()
            last_err = e
            with _dj_lock:
                fd._stats["retries"] += 1
                if source.startswith("DJ_"):
                    _dj["ok"] = 0
                    now = time.monotonic()
                    if (_dj["sleep"] < DJ_SLEEP_MAX
                            and now - _dj.get("backed_off_at", 0.0) >= DJ_BACKOFF_COOLDOWN):
                        _dj["sleep"] = min(_dj["sleep"] * 2, DJ_SLEEP_MAX)
                        _dj["backed_off_at"] = now
                        print(f"  .. {source} {key}: {e}; DJ pacing now {_dj['sleep']:.1f}s",
                              file=sys.stderr, flush=True)
            if attempt < fd.MAX_RETRIES - 1:
                time.sleep(delay)
                delay *= 2
    print(f"  !! {source} {key} failed: {last_err}", file=sys.stderr)
    return cached.get("body") if cached else None


def _cell_text(s):
    s = re.sub(r"<br\s*/?>|</br>", "", s, flags=re.I)
    s = re.sub(r"<[^>]+>", "", s)
    return html.unescape(s).replace("\xa0", " ").strip()


def html_rows(body):
    """Every <tr> as a list of cell texts. Tolerates the `<tr/>` both sites emit."""
    out = []
    for seg in re.split(r"<tr\b[^>]*>", body, flags=re.I)[1:]:
        cells = re.findall(r"<t[dh]\b[^>]*>(.*?)</t[dh]>", seg, flags=re.I | re.S)
        if cells:
            out.append([_cell_text(c) for c in cells])
    return out


# Header text (whitespace removed) -> output key
HOLDER_COLS = {
    "資料日期": "date",
    "集保總張數": "lots",
    "總股東人數": "holders",
    "平均張數/人": "avgLots",
    ">400張大股東持有百分比": "big400Pct",
    ">400張大股東人數": "big400",
    ">1000張人數": "big1000",
    ">1000張大股東持有百分比": "big1000Pct",
}


def parse_holders(body):
    """
    twsthr StockHolders page -> weekly rows, oldest first:
    {date, lots, holders, avgLots, big400, big400Pct, big1000, big1000Pct}.
    lots is the depository's total (集保總張數): the shares outstanding, in lots.

    A row with a handful of holders is the depository's placeholder in the
    week of a share split or capital reduction (2327 shows 1 holder owning
    100%); it is dropped rather than plotted as a cliff.
    """
    if not body:
        return []
    m = re.search(r"id='Details'.*?</table>", body, flags=re.S)
    rows = html_rows(m.group(0) if m else body)
    idx = None
    out = []
    for cells in rows:
        keys = [re.sub(r"\s+", "", c) for c in cells]
        if "資料日期" in keys:
            idx = {HOLDER_COLS[k]: i for i, k in enumerate(keys) if k in HOLDER_COLS}
            continue
        if idx is None or "date" not in idx or len(cells) <= max(idx.values()):
            continue
        raw = re.sub(r"\D", "", cells[idx["date"]])
        if not re.fullmatch(r"\d{8}", raw):
            continue
        rec = {"date": fd.parse_twse_date(raw)}
        for k, i in idx.items():
            if k != "date":
                rec[k] = fd.parse_num(cells[i])
        if rec.get("holders") is None or rec["holders"] < 100:
            continue
        out.append(rec)
    return sorted(out, key=lambda r: r["date"])


def parse_brokers(body):
    """
    zco page -> {"updated", "buy": [...], "sell": [...]}, top brokers each side.
    Each entry: {name, buy, sell, net, pct}; lots, pct is % of the period's volume.
    """
    if not body:
        return None
    buy, sell = [], []
    for cells in html_rows(body):
        if len(cells) != 10 or not cells[1].replace(",", "").isdigit():
            continue
        for side, c in ((buy, cells[0:5]), (sell, cells[5:10])):
            if c[0]:
                side.append({"name": c[0], "buy": fd.parse_num(c[1]),
                             "sell": fd.parse_num(c[2]), "net": fd.parse_num(c[3]),
                             "pct": fd.parse_num(c[4].rstrip("%"))})
    m = re.search(r"最後更新日：(\d{4}/\d{1,2}/\d{1,2})", body)
    if not buy and not sell:
        return None
    # The page's own totals (合計買超張數 / 合計賣超張數); their difference is
    # the day's main-force net. DJ's own 主力 series matches it to within 1 張
    # (rounding), so the series page is not fetched.
    text = _cell_text(body)
    tot = {k: re.search(k + r"\s*([\d,]+)", text) for k in ("合計買超張數", "合計賣超張數")}
    return {"updated": fd.parse_twse_date(m.group(1)) if m else None,
            "buy": buy, "sell": sell,
            "totalBuy": fd.parse_num(tot["合計買超張數"].group(1)) if tot["合計買超張數"] else None,
            "totalSell": fd.parse_num(tot["合計賣超張數"].group(1)) if tot["合計賣超張數"] else None}


def fetch_broker_day(code, d, rebuild_only=False):
    """
    One session's broker table, or None. DJ answers a day it has not published
    yet with an empty table or another day's; neither is kept, so the next run
    asks again.
    """
    y, m, dd = (int(x) for x in d.split("-"))
    key = f"{code}_{d.replace('-', '')}"
    b = parse_brokers(fetch_page("DJ_ZCO_DAY", key,
                                 DJ_BROKER_DAY_URL.format(code=code, d=f"{y}-{m}-{dd}"),
                                 "cp950", rebuild_only, permanent=True))
    if b is None or b["updated"] != d:
        cp = fd._cache_path("DJ_ZCO_DAY", key)
        if os.path.exists(cp):
            os.remove(cp)
        return None
    return b


def prefetch_brokers(tracked_codes, days, market, broker_from=None, workers=DJ_WORKERS):
    """
    Concurrently warm the DJ_ZCO_DAY and DJ_ZCO caches for `tracked_codes`
    ahead of build_stock(), using `workers` threads with shared adaptive pacing.
    Only uncached day tables (on or after `broker_from`) and stale 5/20-day
    windows are requested. Returns the number of pages queued.
    """
    if not tracked_codes or not days:
        return 0
    day_dir = os.path.join(fd.RAW_DIR, "DJ_ZCO_DAY")
    existing_day = set(os.listdir(day_dir)) if os.path.isdir(day_dir) else set()
    today_iso = date.today().isoformat()
    recent_days = [d for d in reversed(days) if broker_from is None or d >= broker_from]

    tasks = []
    seen = set()
    for code in tracked_codes:
        for d in recent_days:
            if code in market[d][0]:
                ymd = d.replace("-", "")
                if f"{code}_{ymd}.json" not in existing_day:
                    t = ("day", code, d)
                    if t not in seen:
                        seen.add(t)
                        tasks.append(t)
        for _label, suffix in DJ_BROKER_PERIODS.items():
            key = f"{code}{suffix or '_1'}"
            cached = fd.read_cache(fd._cache_path("DJ_ZCO", key))
            if not (cached and (cached.get("_fetchedOn") or "") >= today_iso):
                t = ("period", code, suffix)
                if t not in seen:
                    seen.add(t)
                    tasks.append(t)

    total = len(tasks)
    if not total:
        return 0
    print(f"  prefetching {total} DJ broker page(s) with {workers} worker(s)", flush=True)
    t0 = time.monotonic()

    def _run(task):
        kind, code, arg = task
        _worker_session()
        if kind == "day":
            fetch_broker_day(code, arg)
        else:
            key = f"{code}{arg or '_1'}"
            fetch_page("DJ_ZCO", key, DJ_BROKER_URL.format(code=code, suffix=arg), "cp950")

    done = 0
    batch_size = 600
    with ThreadPoolExecutor(max_workers=workers) as ex:
        for start in range(0, total, batch_size):
            futs = [ex.submit(_run, t) for t in tasks[start:start + batch_size]]
            for f in as_completed(futs):
                try:
                    f.result()
                except Exception as e:  # noqa: BLE001 - one bad page must not sink the run
                    print(f"  !! DJ prefetch failed: {e}", file=sys.stderr, flush=True)
                done += 1
                if done % 500 == 0 or done == total:
                    print(f"    DJ prefetch {done}/{total} ({(time.monotonic() - t0) / 60:.1f} min)",
                          flush=True)
    return total


def compact_brokers(b):
    """Per-day tables ride along for every session: rows as arrays, not objects."""
    row = lambda x: [x["name"], x["buy"], x["sell"], x["net"], x["pct"]]  # noqa: E731
    return {"buy": [row(x) for x in b["buy"]], "sell": [row(x) for x in b["sell"]],
            "totalBuy": b.get("totalBuy"), "totalSell": b.get("totalSell")}


def holders_fresh_since(today=None):
    """TDCC data is weekly; a shareholder page fetched since the last Saturday is current."""
    today = today or date.today()
    return (today - timedelta(days=(today.weekday() - 5) % 7)).isoformat()
