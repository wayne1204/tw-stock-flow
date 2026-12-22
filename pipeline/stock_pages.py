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

# Weekly TDCC shareholder pages (norway.twsthr.info) refresh ~2,400 stocks
# every Saturday; prefetch_holders() warms stale pages with HOLDERS_WORKERS
# concurrent workers, adaptive backoff, and a consecutive-failure circuit
# breaker so an outage does not block the whole run.
HOLDERS_WORKERS = 3
HOLDERS_SLEEP, HOLDERS_SLEEP_MAX, HOLDERS_RECOVER = 1.0, 4.0, 200
HOLDERS_OFFLINE_AFTER = 10
_holders = {"sleep": HOLDERS_SLEEP, "ok": 0, "backed_off_at": 0.0,
            "fail_streak": 0, "offline": False}

_dj_lock = threading.Lock()
_dj_tls = threading.local()

# Compact per-stock broker day-table cache: raw/DJ_ZCO_DAYS/<code>.json maps
# ISO date -> compact_brokers(b), replacing ~118k per-day raw HTML files.
# Note: because each stock's full history lives in one file, R2 sync via
# `rclone copy` is last-writer-wins per stock; always `r2_sync.sh pull` before
# a local fetch and `push` straight after.
DJ_DAYS_DIR = "DJ_ZCO_DAYS"
_broker_stores = {}
_broker_locks = {}


def _worker_session():
    """One requests.Session per worker thread (requests.Session is not thread-safe)."""
    s = getattr(_dj_tls, "session", None)
    if s is None:
        s = requests.Session()
        s.headers.update(fd.HEADERS)
        _dj_tls.session = s
    return s


def _broker_store_path(code):
    return os.path.join(fd.RAW_DIR, DJ_DAYS_DIR, f"{code}.json")


def _broker_store_lock(path):
    with _dj_lock:
        lock = _broker_locks.get(path)
        if lock is None:
            lock = threading.Lock()
            _broker_locks[path] = lock
        return lock


def _read_broker_store_file(path):
    """
    Read a per-stock compact broker store without deleting it on transient
    OSErrors. Genuine JSON corruption is renamed aside to `<path>.corrupt.<ts>`
    so multi-year history is preserved for forensics rather than silently lost.
    """
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return {}
    except ValueError as e:
        backup = f"{path}.corrupt.{int(time.time())}"
        try:
            os.replace(path, backup)
            print(f"  !! corrupt broker store {path}: {e}; moved to {backup} "
                  "(run r2_sync.sh pull before pushing to restore history)",
                  file=sys.stderr, flush=True)
        except OSError:
            print(f"  !! corrupt broker store {path}: {e}", file=sys.stderr, flush=True)
        return {}
    if not isinstance(data, dict):
        backup = f"{path}.corrupt.{int(time.time())}"
        try:
            os.replace(path, backup)
            print(f"  !! non-dict broker store {path}; moved to {backup}",
                  file=sys.stderr, flush=True)
        except OSError:
            pass
        return {}
    return data


def _load_broker_store(code):
    """Per-stock {iso_date: compact_brokers} dict from DJ_ZCO_DAYS/<code>.json."""
    path = _broker_store_path(code)
    lock = _broker_store_lock(path)
    with lock:
        cached = _broker_stores.get(path)
        if cached is not None:
            return cached
        data = _read_broker_store_file(path)
        _broker_stores[path] = data
        return data


def release_broker_store(code):
    """Drop a stock's broker store from the in-memory cache once built."""
    path = _broker_store_path(code)
    lock = _broker_store_lock(path)
    with lock:
        _broker_stores.pop(path, None)


def _save_broker_day(code, d, compact):
    """Persist one session's compact broker table into DJ_ZCO_DAYS/<code>.json."""
    path = _broker_store_path(code)
    lock = _broker_store_lock(path)
    with lock:
        store = _broker_stores.get(path)
        if store is None:
            store = _read_broker_store_file(path)
            _broker_stores[path] = store
        store[d] = compact
        os.makedirs(os.path.dirname(path), exist_ok=True)
        fd.write_atomic(path, json.dumps(store, ensure_ascii=False, separators=(",", ":")))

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
    if source == "TWSTHR":
        with _dj_lock:
            if _holders.get("offline"):
                return cached.get("body") if cached else None

    sess = getattr(_dj_tls, "session", None) or fd.SESSION
    delay, last_err = 2.0, None
    for attempt in range(fd.MAX_RETRIES):
        try:
            with _dj_lock:
                fd._stats["requests"] += 1
            r = sess.get(url, timeout=30, headers={"Referer": url})
            r.raise_for_status()
            body = r.content.decode(encoding, errors="replace")
            if not getattr(_dj_tls, "skip_raw_write", False):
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
            elif source == "TWSTHR":
                with _dj_lock:
                    _holders["ok"] += 1
                    _holders["fail_streak"] = 0
                    if _holders["ok"] >= HOLDERS_RECOVER and _holders["sleep"] > HOLDERS_SLEEP:
                        _holders["sleep"], _holders["ok"] = (
                            max(_holders["sleep"] / 2, HOLDERS_SLEEP), 0)
                        print(f"  .. TWSTHR pacing back to {_holders['sleep']:.1f}s",
                              file=sys.stderr, flush=True)
                    pause = _holders["sleep"]
            else:
                pause = fd.SLEEP_BASE
            time.sleep(pause)
            return body
        except Exception as e:  # noqa: BLE001 - same retry policy as fetch()
            last_err = e
            with _dj_lock:
                fd._stats["retries"] += 1
                now = time.monotonic()
                if source.startswith("DJ_"):
                    _dj["ok"] = 0
                    if (_dj["sleep"] < DJ_SLEEP_MAX
                            and now - _dj.get("backed_off_at", 0.0) >= DJ_BACKOFF_COOLDOWN):
                        _dj["sleep"] = min(_dj["sleep"] * 2, DJ_SLEEP_MAX)
                        _dj["backed_off_at"] = now
                        print(f"  .. {source} {key}: {e}; DJ pacing now {_dj['sleep']:.1f}s",
                              file=sys.stderr, flush=True)
                elif source == "TWSTHR":
                    _holders["ok"] = 0
                    if (_holders["sleep"] < HOLDERS_SLEEP_MAX
                            and now - _holders.get("backed_off_at", 0.0) >= DJ_BACKOFF_COOLDOWN):
                        _holders["sleep"] = min(_holders["sleep"] * 2, HOLDERS_SLEEP_MAX)
                        _holders["backed_off_at"] = now
                        print(f"  .. {source} {key}: {e}; TWSTHR pacing now {_holders['sleep']:.1f}s",
                              file=sys.stderr, flush=True)
            if attempt < fd.MAX_RETRIES - 1:
                time.sleep(delay)
                delay *= 2
    if source == "TWSTHR":
        with _dj_lock:
            _holders["fail_streak"] = _holders.get("fail_streak", 0) + 1
            if (_holders["fail_streak"] >= HOLDERS_OFFLINE_AFTER
                    and not _holders.get("offline")):
                _holders["offline"] = True
                print(f"  !! TWSTHR offline after {_holders['fail_streak']} consecutive "
                      "failures; falling back to cached copies for this run",
                      file=sys.stderr, flush=True)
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
    One session's broker table, or None. Reads from the compact per-stock store
    (raw/DJ_ZCO_DAYS/<code>.json) first; misses fall through to fetch_page()
    (which reads any unmigrated legacy DJ_ZCO_DAY file or fetches from DJ
    without writing a new legacy HTML file) and save the compact entry.
    DJ answers an unpublished day with an empty table or another day's; neither
    is kept, so the next run asks again.
    """
    store = _load_broker_store(code)
    entry = store.get(d)
    if entry is not None:
        with _dj_lock:
            fd._stats["cache_hits"] += 1
        return expand_brokers(d, entry)

    y, m, dd = (int(x) for x in d.split("-"))
    key = f"{code}_{d.replace('-', '')}"
    prev_skip = getattr(_dj_tls, "skip_raw_write", False)
    _dj_tls.skip_raw_write = True
    try:
        body = fetch_page("DJ_ZCO_DAY", key,
                          DJ_BROKER_DAY_URL.format(code=code, d=f"{y}-{m}-{dd}"),
                          "cp950", rebuild_only, permanent=True)
    finally:
        _dj_tls.skip_raw_write = prev_skip
    b = parse_brokers(body)
    if b is None or b["updated"] != d:
        cp = os.path.join(fd.RAW_DIR, "DJ_ZCO_DAY", f"{key}.json")
        if os.path.exists(cp):
            os.remove(cp)
        return None
    _save_broker_day(code, d, compact_brokers(b))
    return b


def compact_legacy_broker_days(prune=False):
    """
    Migrate legacy raw/DJ_ZCO_DAY/<code>_<ymd>.json HTML caches into per-stock
    compact raw/DJ_ZCO_DAYS/<code>.json stores. Safe to re-run; preserves any
    existing entries in DJ_ZCO_DAYS. When `prune` is True, removes migrated
    legacy files (and the directory once empty).
    Returns (stocks_written, days_compacted, skipped).
    """
    legacy_dir = os.path.join(fd.RAW_DIR, "DJ_ZCO_DAY")
    if not os.path.isdir(legacy_dir):
        return (0, 0, 0)
    by_code = {}
    for name in os.listdir(legacy_dir):
        if not name.endswith(".json"):
            continue
        stem = name[:-5]
        if "_" not in stem:
            continue
        code, ymd = stem.rsplit("_", 1)
        if not re.fullmatch(r"\d{8}", ymd):
            continue
        by_code.setdefault(code, []).append((f"{ymd[:4]}-{ymd[4:6]}-{ymd[6:]}",
                                             os.path.join(legacy_dir, name)))

    stocks_written = days_compacted = skipped = 0
    for code, items in sorted(by_code.items()):
        path = _broker_store_path(code)
        lock = _broker_store_lock(path)
        migrated_paths = []
        with lock:
            store = _read_broker_store_file(path)
            changed = False
            for d, lp in sorted(items):
                if d in store:
                    migrated_paths.append(lp)
                    continue
                cached = fd.read_cache(lp)
                b = parse_brokers((cached or {}).get("body"))
                if b is None or b["updated"] != d:
                    skipped += 1
                    continue
                store[d] = compact_brokers(b)
                days_compacted += 1
                changed = True
                migrated_paths.append(lp)
            if changed:
                os.makedirs(os.path.dirname(path), exist_ok=True)
                fd.write_atomic(path, json.dumps(store, ensure_ascii=False,
                                                 separators=(",", ":")))
                stocks_written += 1
            _broker_stores.pop(path, None)
        if prune:
            for lp in migrated_paths:
                try:
                    os.remove(lp)
                except OSError:
                    pass
    if prune:
        try:
            os.rmdir(legacy_dir)
        except OSError:
            pass
    return (stocks_written, days_compacted, skipped)


def prefetch_brokers(tracked_codes, days, market, broker_from=None, workers=DJ_WORKERS):
    """
    Concurrently warm the DJ_ZCO_DAYS and DJ_ZCO caches for `tracked_codes`
    ahead of build_stock(), using `workers` threads with shared adaptive pacing.
    Only uncached day tables (on or after `broker_from`) and stale 5/20-day
    windows are requested. Returns the number of pages queued.
    """
    if not tracked_codes or not days:
        return 0
    day_dir = os.path.join(fd.RAW_DIR, "DJ_ZCO_DAY")
    existing_legacy = set(os.listdir(day_dir)) if os.path.isdir(day_dir) else set()
    today_iso = date.today().isoformat()
    recent_days = [d for d in reversed(days) if broker_from is None or d >= broker_from]

    tasks = []
    seen = set()
    for code in tracked_codes:
        # Read only the date keys during planning so all 450 stores are not
        # pinned in memory for the rest of the run.
        try:
            cached_days = set(_read_broker_store_file(_broker_store_path(code)))
        except OSError as e:
            print(f"  !! {code} broker store unreadable: {e}; skipping prefetch",
                  file=sys.stderr, flush=True)
            continue
        for d in recent_days:
            if code in market[d][0]:
                ymd = d.replace("-", "")
                if d not in cached_days and f"{code}_{ymd}.json" not in existing_legacy:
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
            batch = tasks[start:start + batch_size]
            futs = [ex.submit(_run, t) for t in batch]
            for f in as_completed(futs):
                try:
                    f.result()
                except Exception as e:  # noqa: BLE001 - one bad page must not sink the run
                    print(f"  !! DJ prefetch failed: {e}", file=sys.stderr, flush=True)
                done += 1
                if done % 500 == 0 or done == total:
                    print(f"    DJ prefetch {done}/{total} ({(time.monotonic() - t0) / 60:.1f} min)",
                          flush=True)
            for kind, code, _arg in batch:
                if kind == "day":
                    release_broker_store(code)
    return total


def prefetch_holders(codes, workers=HOLDERS_WORKERS, fresh_since=None, permanent_codes=None):
    """
    Concurrently refresh stale or missing weekly TDCC shareholder pages
    (raw/TWSTHR/<code>.json) ahead of build_stock(). On weekdays all pages
    fetched since Saturday are already fresh so this returns 0 immediately;
    on Saturday it cuts the ~2,400-stock crawl from ~75 min to ~20 min.

    Codes in `permanent_codes` (e.g. delisted stocks) are treated as permanent
    once any cached copy exists, matching build_stock()'s rule. Stops early if
    the TWSTHR circuit breaker trips (`_holders["offline"]`).
    """
    if not codes:
        return 0
    cutoff = fresh_since or holders_fresh_since()
    perm_set = set(permanent_codes or ())
    stale = []
    seen = set()
    for code in codes:
        if code in seen:
            continue
        seen.add(code)
        is_perm = code in perm_set
        cp = os.path.join(fd.RAW_DIR, "TWSTHR", f"{code}.json")
        cached = fd.read_cache(cp) if os.path.exists(cp) else None
        if is_perm:
            if cached is None:
                stale.append((code, True))
        elif not (cached and (cached.get("_fetchedOn") or "") >= cutoff):
            stale.append((code, False))

    total = len(stale)
    if not total:
        return 0
    print(f"  prefetching {total} TWSTHR shareholder page(s) with {workers} worker(s)", flush=True)
    t0 = time.monotonic()

    def _run(item):
        code, is_perm = item
        with _dj_lock:
            if _holders.get("offline"):
                return
        _worker_session()
        fetch_page("TWSTHR", code, HOLDERS_URL.format(code=code), "utf-8",
                   permanent=is_perm, fresh_since=None if is_perm else cutoff)

    done = 0
    batch_size = 600
    with ThreadPoolExecutor(max_workers=workers) as ex:
        for start in range(0, total, batch_size):
            with _dj_lock:
                if _holders.get("offline"):
                    break
            futs = [ex.submit(_run, item) for item in stale[start:start + batch_size]]
            for f in as_completed(futs):
                try:
                    f.result()
                except Exception as e:  # noqa: BLE001 - one bad page must not sink the run
                    print(f"  !! TWSTHR prefetch failed: {e}", file=sys.stderr, flush=True)
                done += 1
                if done % 300 == 0 or done == total:
                    print(f"    TWSTHR prefetch {done}/{total} ({(time.monotonic() - t0) / 60:.1f} min)",
                          flush=True)
    return total


def compact_brokers(b):
    """Per-day tables ride along for every session: rows as arrays, not objects."""
    row = lambda x: [x["name"], x["buy"], x["sell"], x["net"], x["pct"]]  # noqa: E731
    return {"buy": [row(x) for x in b["buy"]], "sell": [row(x) for x in b["sell"]],
            "totalBuy": b.get("totalBuy"), "totalSell": b.get("totalSell")}


def expand_brokers(d, c):
    """Inverse of compact_brokers() for callers expecting parse_brokers() shape."""
    row = lambda r: {"name": r[0], "buy": r[1], "sell": r[2], "net": r[3], "pct": r[4]}  # noqa: E731
    return {"updated": d,
            "buy": [row(r) for r in c.get("buy") or []],
            "sell": [row(r) for r in c.get("sell") or []],
            "totalBuy": c.get("totalBuy"), "totalSell": c.get("totalSell")}


def holders_fresh_since(today=None):
    """TDCC data is weekly; a shareholder page fetched since the last Saturday is current."""
    today = today or date.today()
    return (today - timedelta(days=(today.weekday() - 5) % 7)).isoformat()
