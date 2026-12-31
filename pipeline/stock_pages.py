#!/usr/bin/env python3
"""
Third-party pages and datasets for fetch_stocks.py: weekly shareholder
distribution from TDCC official Open Data CSV (opendata.tdcc.com.tw, "TDCC")
and broker tables / main force (fubon-ebrokerdj, "DJ").

DJ broker tables are HTML pages: fetch_page() caches the raw body and
parse_brokers() pulls the table out of it. Broker pages cost one request per
stock per session, so only the tracked stocks get them.

TDCC shareholder distribution is a single whole-market weekly CSV (~2.4 MB,
covering all TWSE/TPEx/emerging securities). fetch_tdcc_holders() downloads it
at most once per week, parses it into compact weekly snapshots under
raw/TDCC/<YYYY-MM-DD>.json, and returns accumulated weekly rows per stock so
--rebuild works offline and merge_holders() preserves all prior history.

Note: Chinese string literals below are matched against upstream content
(column headers, labels). They are data and must not be translated.
"""

import csv
import html
import io
import json
import os
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, timedelta
from decimal import Decimal, ROUND_HALF_UP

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
# Trip the DJ circuit breaker after this many consecutive failed pages (matches
# exchange_tables.TPEX_GIVE_UP_DAYS semantics), so a gone or unreachable host
# (e.g. HTTP 410) stops in seconds instead of burning hours on ~450 stocks.
DJ_GIVE_UP = 5
_dj = {"sleep": DJ_SLEEP, "ok": 0, "backed_off_at": 0.0, "failed": 0, "offline": False}

# Official TDCC Open Data 1-5 (集保戶股權分散表): one whole-market CSV per week.
# Primary endpoint responds in <1s; smart.tdcc.com.tw is kept as a fallback.
TDCC_DIR = "TDCC"
TDCC_URLS = (
    "https://opendata.tdcc.com.tw/getOD.ashx?id=1-5",
    "https://smart.tdcc.com.tw/opendata/getOD.ashx?id=1-5",
)
TDCC_TIMEOUT = 45
TDCC_MIN_HOLDERS = 100
TDCC_SNAPSHOT_RE = re.compile(r"^\d{4}-\d{2}-\d{2}\.json$")

# Uniform holder row key order for TWPack.packRows (matches existing stock files
# so historical rows and new TDCC rows share the exact same Object.keys order).
HOLDER_KEYS = (
    "date", "lots", "holders", "avgLots",
    "big400Pct", "big400", "big1000", "big1000Pct",
)
_HOLDER_VAL_KEYS = HOLDER_KEYS[1:]
_TWO_PLACES = Decimal("0.01")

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

DJ_BASE = "https://fubon-ebrokerdj.fbs.com.tw"
# zco_<code>_N.djhtm is a window as of the latest session, N from the page's own
# <select name="D">: 2 = 5 days, 4 = 20. Only these are fetched: the one-day
# page repeats the day table below, and 主力 is each day table's own totals.
DJ_BROKER_PERIODS = {"5": "_2", "20": "_4"}
DJ_BROKER_URL = DJ_BASE + "/z/zc/zco/zco_{code}{suffix}.djhtm"
# Custom range (e = from, f = to, unpadded Y-M-D): one session's broker table
# for any past day. Past days never change, so these are cached for good.
DJ_BROKER_DAY_URL = DJ_BASE + "/z/zc/zco/zco.djhtm?a={code}&e={d}&f={d}"


def _is_non_retryable_http_error(exc):
    """True for permanent HTTP 4xx responses (e.g. 404/410) where retrying is futile."""
    if not isinstance(exc, requests.HTTPError):
        return False
    resp = getattr(exc, "response", None)
    status = getattr(resp, "status_code", None)
    return isinstance(status, int) and 400 <= status < 500 and status not in (408, 429)


def _dj_offline():
    with _dj_lock:
        return bool(_dj.get("offline", False))


def _record_dj_failure(err=None):
    """Advance the DJ circuit breaker after a logical page fetch fails."""
    with _dj_lock:
        _dj["failed"] = _dj.get("failed", 0) + 1
        if _dj["failed"] >= DJ_GIVE_UP and not _dj.get("offline", False):
            _dj["offline"] = True
            suffix = f" (last: {err})" if err else ""
            print(
                f"  !! DJ ({DJ_BASE}) unreachable for {DJ_GIVE_UP} requests in a row"
                f"{suffix}; using cached DJ data only for the rest of this run",
                file=sys.stderr, flush=True,
            )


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
    is_dj = source.startswith("DJ_")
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
    if is_dj and _dj_offline():
        return cached.get("body") if cached else None

    sess = getattr(_dj_tls, "session", None) or fd.SESSION
    delay, last_err = 2.0, None
    for attempt in range(fd.MAX_RETRIES):
        if is_dj and _dj_offline():
            return cached.get("body") if cached else None
        try:
            with _dj_lock:
                fd._stats["requests"] += 1
            r = sess.get(url, timeout=30, headers={"Referer": url})
            r.raise_for_status()
            body = r.content.decode(encoding, errors="replace")
            if not getattr(_dj_tls, "skip_raw_write", False):
                fd.write_atomic(cp, json.dumps({"_fetchedOn": date.today().isoformat(), "url": url,
                                                "body": body}, ensure_ascii=False))
            if is_dj:
                with _dj_lock:
                    _dj["failed"] = 0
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
            non_retryable = _is_non_retryable_http_error(e)
            with _dj_lock:
                if not non_retryable:
                    fd._stats["retries"] += 1
                now = time.monotonic()
                if is_dj:
                    _dj["ok"] = 0
                    if (_dj["sleep"] < DJ_SLEEP_MAX
                            and now - _dj.get("backed_off_at", 0.0) >= DJ_BACKOFF_COOLDOWN):
                        _dj["sleep"] = min(_dj["sleep"] * 2, DJ_SLEEP_MAX)
                        _dj["backed_off_at"] = now
                        print(f"  .. {source} {key}: {e}; DJ pacing now {_dj['sleep']:.1f}s",
                              file=sys.stderr, flush=True)
            if non_retryable:
                break
            if attempt < fd.MAX_RETRIES - 1:
                time.sleep(delay)
                delay *= 2
    print(f"  !! {source} {key} failed: {last_err}", file=sys.stderr)
    if is_dj:
        _record_dj_failure(last_err)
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


def _round_half_up_2(num, den):
    """Exact Decimal ROUND_HALF_UP to 2 decimal places for ratio num / den."""
    return float((Decimal(num) / Decimal(den)).quantize(_TWO_PLACES, rounding=ROUND_HALF_UP))


def normalize_holder_row(r):
    """Return a holder row with identical HOLDER_KEYS order for TWPack.packRows."""
    return {k: r.get(k) for k in HOLDER_KEYS}


def merge_holders(existing, incoming):
    """
    Merge existing historical holder rows (e.g. prev["holders"]) with new TDCC
    weekly snapshot rows. Preserves all prior weeks intact, updates matching
    dates idempotently with incoming TDCC rows, normalizes key order for
    TWPack.packRows, and returns rows sorted oldest-first by date.
    """
    by_date = {}
    for r in existing or ():
        if isinstance(r, dict) and r.get("date"):
            by_date[r["date"]] = normalize_holder_row(r)
    for r in incoming or ():
        if isinstance(r, dict) and r.get("date"):
            by_date[r["date"]] = normalize_holder_row(r)
    return [by_date[d] for d in sorted(by_date)]


def parse_tdcc_csv(body):
    """
    Parse TDCC Open Data 1-5 CSV into `(snap_date, {code: holder_row})`.

    Expected headers: 資料日期, 證券代號, 持股分級, 人數, 股數 (and 占集保庫存數比例%,
    which is intentionally ignored because TDCC truncates per-level percentages
    to 2 decimals). Levels 12..15 are >400 lots, level 15 is >1000 lots,
    level 16 is the depository adjustment (excluded from level 17 headcount and
    already netted into level 17 shares), and level 17 is the authoritative total.

    Drops placeholder rows with < TDCC_MIN_HOLDERS holders or <= 0 total shares
    (e.g. split / capital-reduction weeks where TDCC briefly reports 1 holder).
    Returns `(None, {})` on empty, HTML, or unrecognized input.
    """
    if not body or not isinstance(body, str):
        return None, {}
    text = body.lstrip("\ufeff")
    reader = csv.reader(io.StringIO(text))
    header = None
    for row in reader:
        if any(cell.strip() for cell in row):
            header = [re.sub(r"\s+", "", cell) for cell in row]
            break
    if not header:
        return None, {}
    req = ("資料日期", "證券代號", "持股分級", "人數", "股數")
    col = {name: header.index(name) for name in req if name in header}
    if len(col) != len(req):
        return None, {}
    i_date, i_code, i_lvl = col["資料日期"], col["證券代號"], col["持股分級"]
    i_ppl, i_sh = col["人數"], col["股數"]
    need = max(col.values()) + 1

    grouped = {}
    for row in reader:
        if len(row) < need:
            continue
        iso_date = fd.parse_twse_date(row[i_date].strip())
        code = row[i_code].strip()
        if not iso_date or not code:
            continue
        try:
            lvl = int(row[i_lvl].strip())
            ppl = int(row[i_ppl].strip().replace(",", ""))
            sh = int(row[i_sh].strip().replace(",", ""))
        except ValueError:
            continue
        grouped.setdefault(iso_date, {}).setdefault(code, {})[lvl] = (ppl, sh)

    if not grouped:
        return None, {}
    snap_date = max(grouped)
    out = {}
    for code, levels in grouped[snap_date].items():
        if 17 not in levels:
            continue
        holders, total_shares = levels[17]
        if holders < TDCC_MIN_HOLDERS or total_shares <= 0:
            continue
        big400 = sum(levels[k][0] for k in (12, 13, 14, 15) if k in levels)
        big400_shares = sum(levels[k][1] for k in (12, 13, 14, 15) if k in levels)
        big1000, big1000_shares = levels.get(15, (0, 0))
        if big400 < 0 or big400_shares < 0 or big1000 < 0 or big1000_shares < 0:
            continue
        out[code] = {
            "date": snap_date,
            "lots": (total_shares + 500) // 1000,
            "holders": holders,
            "avgLots": _round_half_up_2(total_shares, 1000 * holders),
            "big400Pct": _round_half_up_2(big400_shares * 100, total_shares),
            "big400": big400,
            "big1000": big1000,
            "big1000Pct": _round_half_up_2(big1000_shares * 100, total_shares),
        }
    if not out:
        return None, {}
    return snap_date, out


def _compact_holder_row(r):
    return [r.get(k) for k in _HOLDER_VAL_KEYS]


def _expand_holder_row(d, raw):
    if isinstance(raw, dict):
        return normalize_holder_row({**raw, "date": d})
    if isinstance(raw, list) and len(raw) == len(_HOLDER_VAL_KEYS):
        rec = {"date": d}
        for k, v in zip(_HOLDER_VAL_KEYS, raw):
            rec[k] = v
        return rec
    return None


def _tdcc_dir():
    return os.path.join(fd.RAW_DIR, TDCC_DIR)


def _read_tdcc_snapshots():
    """
    Read all cached weekly TDCC snapshots from raw/TDCC/<YYYY-MM-DD>.json.
    Returns (snapshots_by_date, latest_fetched_on) where snapshots_by_date maps
    ISO date -> {code: compact_or_dict_row}.
    """
    d = _tdcc_dir()
    if not os.path.isdir(d):
        return {}, None
    snapshots = {}
    latest_fetched = None
    for name in sorted(os.listdir(d)):
        if not TDCC_SNAPSHOT_RE.fullmatch(name):
            continue
        payload = fd.read_cache(os.path.join(d, name))
        if not payload:
            continue
        snap_date = payload.get("date") or name[:-5]
        rows = payload.get("rows")
        if not isinstance(rows, dict) or not rows:
            continue
        snapshots[snap_date] = rows
        fetched_on = payload.get("_fetchedOn") or ""
        if fetched_on and (latest_fetched is None or fetched_on > latest_fetched):
            latest_fetched = fetched_on
    return snapshots, latest_fetched


def _download_tdcc_csv(urls=TDCC_URLS):
    """Download the official TDCC Open Data 1-5 CSV, trying fallback URLs on failure."""
    headers = {"Accept": "text/csv, */*;q=0.8", "Referer": "https://www.tdcc.com.tw/"}
    last_err = None
    for url in urls:
        delay = 2.0
        for attempt in range(fd.MAX_RETRIES):
            try:
                fd._stat_inc("requests")
                r = fd.SESSION.get(url, timeout=TDCC_TIMEOUT, headers=headers)
                r.raise_for_status()
                cl = r.headers.get("Content-Length")
                if cl and cl.isdigit() and len(r.content) < int(cl):
                    raise OSError(f"truncated TDCC CSV ({len(r.content)}/{cl} bytes)")
                body = r.content.decode("utf-8-sig", errors="replace")
                snap_date, parsed = parse_tdcc_csv(body)
                if not snap_date or not parsed:
                    raise ValueError("unrecognized or empty TDCC CSV response")
                return snap_date, parsed, url
            except Exception as e:  # noqa: BLE001 - retry across transient errors and fallback URL
                last_err = e
                fd._stat_inc("retries")
                if attempt < fd.MAX_RETRIES - 1:
                    time.sleep(delay)
                    delay *= 2
    print(f"  !! TDCC Open Data fetch failed: {last_err}", file=sys.stderr, flush=True)
    return None, {}, None


def fetch_tdcc_holders(rebuild_only=False, fresh_since=None, today=None, urls=TDCC_URLS):
    """
    Ensure this week's official TDCC Open Data 1-5 CSV snapshot is cached under
    raw/TDCC/<YYYY-MM-DD>.json (at most one whole-market download per week),
    then return `{code: [holder_row, ...]}` accumulated across all cached weekly
    snapshots, oldest-first.

    With `rebuild_only=True`, issues zero network requests and loads strictly
    from cached snapshots on disk. On network or parse failure, preserves all
    existing cached snapshots untouched and returns them as fallback.
    """
    today = today or date.today()
    today_iso = today.isoformat()
    cutoff = fresh_since or holders_fresh_since(today)
    week_start = (date.fromisoformat(cutoff) - timedelta(days=6)).isoformat()

    snapshots, latest_fetched = _read_tdcc_snapshots()
    latest_snap = max(snapshots) if snapshots else None

    is_fresh = (
        (latest_snap is not None and latest_snap >= week_start)
        or (latest_fetched is not None and latest_fetched >= today_iso)
    )
    if rebuild_only or is_fresh:
        if snapshots:
            fd._stat_inc("cache_hits")
    else:
        snap_date, parsed, used_url = _download_tdcc_csv(urls=urls)
        if snap_date and parsed:
            compact_rows = {code: _compact_holder_row(rec) for code, rec in parsed.items()}
            out_dir = _tdcc_dir()
            os.makedirs(out_dir, exist_ok=True)
            path = os.path.join(out_dir, f"{snap_date}.json")
            payload = {
                "_fetchedOn": today_iso,
                "date": snap_date,
                "url": used_url,
                "rows": compact_rows,
            }
            fd.write_atomic(path, json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
            snapshots[snap_date] = compact_rows
            print(f"  [TDCC] {snap_date}: {len(compact_rows)} securities cached", flush=True)

    by_code = {}
    for snap_date in sorted(snapshots):
        for code, raw in snapshots[snap_date].items():
            rec = _expand_holder_row(snap_date, raw)
            if rec is not None:
                by_code.setdefault(code, []).append(rec)
    return by_code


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
        if _dj_offline():
            return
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
            if _dj_offline():
                break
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
