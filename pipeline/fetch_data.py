#!/usr/bin/env python3
"""
TW Stock Flow - TAIEX data fetcher

Pulls the TWSE (and one TAIFEX) public datasets below and merges them into a
single daily series:

  1. TAIEX daily OHLC        MI_5MINS_HIST   (monthly query)
  2. Market turnover         FMTQIK          (monthly query)
  3. Institutional trading   BFI82U          (single-day query)
  4. Margin & short stats    MI_MARGN        (single-day query)
  5. Margin maintenance ratio MI_MARGN ALL + MI_INDEX (single-day, whole market,
                              from 2017; shared with fetch_stocks.py's cache)
  6. Futures net OI          TAIFEX 區分各期貨契約 (monthly CSV, 臺股期貨 foreign
                              net open interest; TAIFEX serves only ~3 years);
                              its OpenAPI's latest session if the CSV is refused

Outputs:
  web/data/taiex-daily.json          merged daily series
  web/data/taiex-daily.js            same payload as window.TAIEX_DATA, so index.html
                                     works when opened directly over file://
  web/data/raw/<endpoint>/*.json     raw response cache (re-runs skip these entirely)

Usage:
  python3 pipeline/fetch_data.py                  # full run (~150 min first time; almost
                                                  #   all of it is rate-limit sleeping)
  python3 pipeline/fetch_data.py --start 2024-01  # backfill a narrower window
  python3 pipeline/fetch_data.py --rebuild        # no requests at all; rebuild outputs
                                                  #   from the existing cache

Note: the Chinese string literals below are matched against TWSE response
payloads (row labels such as the foreign-investor and margin rows). They are
data, not user-facing text, and must not be translated.
"""

import argparse
import json
import math
import os
import random
import re
import statistics
import sys
import threading
import time
from datetime import date, datetime, timedelta

import requests

# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------

BASE = "https://www.twse.com.tw/rwd/zh"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(ROOT, "web", "data")
RAW_DIR = os.path.join(DATA_DIR, "raw")

DEFAULT_START = "2017-01"

# TWSE throttles at roughly 3 requests per 5 seconds. Do not lower these to make
# the run faster - you will start getting 429s and HTML maintenance pages.
SLEEP_BASE = 1.6
SLEEP_JITTER = 0.4
MAX_RETRIES = 3

# How far back to re-ask days cached as "no data". Covers a fetch that ran before
# TWSE published, plus a long weekend/holiday either side of it.
EMPTY_RECHECK_DAYS = 5

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/javascript, */*; q=0.01",
    "Referer": "https://www.twse.com.tw/zh/index.html",
}

SESSION = requests.Session()
SESSION.headers.update(HEADERS)

_stats = {"requests": 0, "cache_hits": 0, "retries": 0, "refreshed": 0}
_stats_lock = threading.Lock()


def _stat_inc(key):
    with _stats_lock:
        _stats[key] += 1


# --------------------------------------------------------------------------
# Shared helpers
# --------------------------------------------------------------------------

PLAIN_NUMBER = re.compile(r"[+-]?(\d+\.?\d*|\.\d+)", re.ASCII)


def parse_num(raw):
    """Clean a TWSE numeric field. Returns None (never 0) when unparseable."""
    if raw is None:
        return None
    s = str(raw).strip().replace(",", "").replace("　", "")
    if s in ("", "--", "---", "-", "X", "x", "N/A", "n/a"):
        return None
    # A few fields wrap negatives in parentheses
    neg = s.startswith("(") and s.endswith(")")
    if neg:
        s = s[1:-1]
    # TPEx quote change strings put a space after the sign (e.g. "- 0.25", "+ 0.10")
    s = re.sub(r"^([+-])\s+", r"\1", s)
    # float() also takes "nan", "inf" and "1_000", none of which is a figure
    if not PLAIN_NUMBER.fullmatch(s):
        return None
    v = float(s)
    return -abs(v) if neg else v


def parse_twse_date(raw):
    """
    TWSE / TPEx dates come back as ROC calendar (`115/07/17`, `115.12.17`,
    `113年07月01日`, `1130205`) or Gregorian (`2026/07/17`, `20260717`).
    Detect rather than hardcode; always return ISO.
    """
    if raw is None:
        return None
    s = str(raw).strip()
    m = (re.match(r"^(\d{2,4})[/\-.](\d{1,2})[/\-.](\d{1,2})$", s)
         or re.match(r"^(\d{2,4})年(\d{1,2})月(\d{1,2})日$", s))
    if m:
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
    else:
        m = re.match(r"^(\d{3,4})(\d{2})(\d{2})$", s)
        if m:
            y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        else:
            return None
    # TWSE never serves data before 1911, so any year below that is ROC calendar
    if y < 1911:
        y += 1911
    try:
        return date(y, mo, d).isoformat()
    except ValueError:
        return None


def _cache_path(endpoint, key):
    d = os.path.join(RAW_DIR, endpoint)
    os.makedirs(d, exist_ok=True)
    return os.path.join(d, f"{key}.json")


def write_atomic(path, text):
    """
    Write `text` to `path` through a temp file and a rename, so a run killed
    mid-write (a shutdown, a cron overlap) leaves the previous file intact
    rather than a truncated one. Includes thread id for concurrent writers.
    """
    tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def read_cache(path):
    """
    A cache entry as a dict, or None when it is absent. An entry that is not a
    JSON object (truncated by an interrupted run from before writes were
    atomic, or hand edited) is removed, so the caller refetches it instead of
    failing on it every night. One that could not be opened (too many open
    files, a disk error) says nothing about its contents and stays in place.
    """
    try:
        with open(path, "r", encoding="utf-8") as f:
            payload = json.load(f)
    except OSError:
        return None
    except ValueError:
        payload = None
    if not isinstance(payload, dict):
        try:
            os.remove(path)
        except OSError:
            pass
        return None
    return payload


def is_stale(key, payload):
    """
    A cache entry is final only once the period it covers is closed. Two cases
    are not:

      * a monthly response (key `YYYYMM`) fetched while that month was still
        open - it grows a row after every session, so a copy fetched partway
        through the month is short some days. This is not just "key equals
        the current month": a run late on the month's last trading day (or
        one that simply never re-ran before the calendar rolled over) leaves
        behind a cache stamped with that month's key but fetched before the
        month actually finished, and it would otherwise be trusted as final
        forever. `_fetchedOn` (set when the entry is written) pins that down
        precisely: stale iff it was fetched during the same month it covers;
      * an `_empty` marker on a recent day (key `YYYYMMDD`) - TWSE publishes the
        daily chip data a few hours after the close, so a run that lands before
        publication would otherwise freeze "no data" in place permanently.

    Anything older than that never changes again, so it stays a hard cache hit.
    """
    today = date.today()
    if re.fullmatch(r"\d{6}", key):
        fetched_on = payload.get("_fetchedOn")
        if fetched_on is None:
            # Pre-existing cache from before _fetchedOn was tracked - fall back
            # to the old, coarser check rather than assume it needs a refetch.
            return key == f"{today.year:04d}{today.month:02d}"
        return fetched_on[:4] + fetched_on[5:7] == key
    if payload.get("_empty"):
        if re.fullmatch(r"\d{8}", key):
            d = parse_twse_date(key)
            if d is None:
                return False
            return (today - date.fromisoformat(d)).days <= EMPTY_RECHECK_DAYS
        # Per-event detail keys (e.g. TWT49U_DETAIL `5706_20240705`) only exist
        # for confirmed events; an `_empty` marker means a transient TWSE error
        # or parse failure and should be retried on a later run.
        if re.fullmatch(r"[0-9A-Z]+_\d{8}", key):
            return True
    return False


# How the exchanges say "nothing for that day / month". Any other reply that is
# not OK (busy, maintenance) is a passing error: retried, and never cached.
NO_DATA_RE = re.compile("沒有符合條件|查無資料|無符合")


def fetch(endpoint, path, params, key, rebuild_only=False, slim=None, base=BASE,
          headers=None, session=None, outcome=None, min_version=None):
    """
    Cached GET with exponential backoff. Returns a dict, or None when that
    day/month has no data. A cache hit issues no request at all - this is what
    makes the second run finish in seconds.

    `slim`, when given, maps an OK payload to the (smaller) dict that is cached
    and returned instead - for whole-market responses where only a few columns
    are ever read back. A slim result marked `_empty` is cached as "no data",
    so a recent day is asked again (see is_stale).

    `base` points the same cache and retry logic at another host (TPEx).
    `session` lets concurrent worker threads use their own requests.Session
    (requests.Session is not thread-safe).
    `outcome`, when a dict is passed, records outcome["status"] as "cache",
    "ok", or "fail" so callers can drive per-host circuit breakers accurately.
    `min_version`, when set, forces a refresh of cached payloads whose `_v`
    is below `min_version` when `not rebuild_only`.
    """
    cp = _cache_path(endpoint, key)
    today = date.today()
    cached = read_cache(cp)
    if cached is not None:
        v_ok = (min_version is None) or bool(cached.get("_empty")) or ((cached.get("_v") or 1) >= min_version)
        # In rebuild mode there are no requests to fall back on, so a stale
        # entry is still the best available answer.
        if rebuild_only or (not is_stale(key, cached) and v_ok):
            _stat_inc("cache_hits")
            if outcome is not None:
                outcome["status"] = "cache"
            return cached
        _stat_inc("refreshed")

    if rebuild_only:
        if outcome is not None:
            outcome["status"] = "cache"
        return None

    sess = session or SESSION
    url = f"{base}/{path}"
    delay = 2.0
    last_err = None

    for attempt in range(MAX_RETRIES):
        try:
            _stat_inc("requests")
            r = sess.get(url, params=params, timeout=30, headers=headers)
            if r.status_code == 429 or r.status_code >= 500:
                raise requests.HTTPError(f"HTTP {r.status_code}")
            r.raise_for_status()

            body = r.text.lstrip()
            if body.startswith("<"):
                # When throttled, TWSE serves an HTML maintenance page, not JSON
                raise ValueError("got HTML instead of JSON (rate limited or under maintenance)")

            payload = r.json()
            stat = payload.get("stat", "")
            if str(stat).upper() != "OK":      # TPEx answers "ok"
                # A transient non-OK on a refresh must not overwrite any
                # populated cache (monthly or daily v1->v2 upgrade).
                if cached is not None and not cached.get("_empty"):
                    if outcome is not None:
                        outcome["status"] = "fail"
                    return cached
                if not NO_DATA_RE.search(str(stat)):
                    raise ValueError(f"unexpected reply: {stat or 'no stat'}")
                # Non-trading day / no data - normal. Cache an empty marker so we
                # never ask again.
                payload = {"stat": stat, "_empty": True}
            elif slim is not None:
                payload = slim(payload)
                # Also guard any populated cache against an "OK" response
                # that unexpectedly carries zero rows (e.g. transient glitch).
                if payload.get("_empty") and cached is not None and not cached.get("_empty"):
                    if outcome is not None:
                        outcome["status"] = "fail"
                    return cached
            if re.fullmatch(r"\d{6}", key):
                payload["_fetchedOn"] = today.isoformat()
            write_atomic(cp, json.dumps(payload, ensure_ascii=False))
            time.sleep(SLEEP_BASE + random.uniform(0, SLEEP_JITTER))
            if outcome is not None:
                outcome["status"] = "ok"
            return payload

        except Exception as e:  # noqa: BLE001 - retry layer swallows everything
            last_err = e
            _stat_inc("retries")
            if attempt < MAX_RETRIES - 1:
                time.sleep(delay)
                delay *= 2

    print(f"  !! {endpoint} {key} failed after {MAX_RETRIES} attempts: {last_err}",
          file=sys.stderr)
    if outcome is not None:
        outcome["status"] = "fail"
    # A failed refresh must not lose data we already hold - keep the stale copy
    # rather than dropping the whole period out of the merged series.
    return cached


def merge_with_existing(path, fetched):
    """
    Union this run's rows with the previous output, keyed by date.

    Returns (merged_rows_sorted_by_date, days_carried_over). A row from `fetched`
    always beats a stored row for the same date - a refetch is by definition
    newer. Anything unreadable is treated as absent: a corrupt or hand-edited
    output file must not be able to inject rows into a clean fetch.

    To genuinely shrink the series, delete web/data/taiex-daily.json and refetch.
    """
    if not os.path.exists(path):
        return list(fetched), 0
    try:
        with open(path, "r", encoding="utf-8") as f:
            prior = json.load(f)
    except (json.JSONDecodeError, OSError) as e:
        print(f"  existing output unreadable ({e}); writing only this run's range",
              file=sys.stderr)
        return list(fetched), 0
    if not isinstance(prior, list):
        return list(fetched), 0

    by_date = {r["date"]: r for r in prior
               if isinstance(r, dict) and isinstance(r.get("date"), str)}
    fetched_dates = {r["date"] for r in fetched}
    carried = sum(1 for d in by_date if d not in fetched_dates)
    by_date.update({r["date"]: r for r in fetched})
    merged = [by_date[d] for d in sorted(by_date)]
    if fetched:
        keys = list(dict.fromkeys([
            *(k for r in fetched for k in r.keys()),
            *(k for r in merged for k in r.keys()),
        ]))
        if any(len(r) != len(keys) or any(k not in r for k in keys) for r in merged):
            merged = [{k: r.get(k) for k in keys} for r in merged]
    return merged, carried


def month_range(start_ym, end_ym):
    y, m = int(start_ym[:4]), int(start_ym[5:7])
    ey, em = int(end_ym[:4]), int(end_ym[5:7])
    out = []
    while (y, m) <= (ey, em):
        out.append(f"{y:04d}{m:02d}")
        m += 1
        if m > 12:
            m, y = 1, y + 1
    return out


def rows_of(payload):
    """MI_MARGN nests rows under tables[]; the others use a flat data[]."""
    if not payload or payload.get("_empty"):
        return []
    if "data" in payload and isinstance(payload["data"], list):
        return payload["data"]
    for t in payload.get("tables", []) or []:
        if isinstance(t.get("data"), list) and t["data"]:
            return t["data"]
    return []


# --------------------------------------------------------------------------
# Per-endpoint parsing
# --------------------------------------------------------------------------

def fetch_index_month(ym, rebuild_only=False):
    """TAIEX daily OHLC. Columns: date, open, high, low, close."""
    p = fetch("MI_5MINS_HIST", "TAIEX/MI_5MINS_HIST",
              {"date": f"{ym}01", "response": "json"}, ym, rebuild_only)
    out = {}
    for row in rows_of(p):
        if len(row) < 5:
            continue
        d = parse_twse_date(row[0])
        if not d:
            continue
        out[d] = {
            "open": parse_num(row[1]),
            "high": parse_num(row[2]),
            "low": parse_num(row[3]),
            "close": parse_num(row[4]),
        }
    return out


def fetch_turnover_month(ym, rebuild_only=False):
    """Market turnover. Columns: date, shares, value, trades, TAIEX close, change."""
    p = fetch("FMTQIK", "afterTrading/FMTQIK",
              {"date": f"{ym}01", "response": "json"}, ym, rebuild_only)
    out = {}
    for row in rows_of(p):
        if len(row) < 5:
            continue
        d = parse_twse_date(row[0])
        if not d:
            continue
        amount = parse_num(row[2])          # turnover value, in NT dollars
        out[d] = {
            "turnoverYi": round(amount / 1e8, 2) if amount is not None else None,
            "closeCheck": parse_num(row[4]),  # cross-check against the OHLC close
        }
    return out


def desk_of(name):
    """
    Which of the three institutional desks a BFI82U row belongs to, or None for
    rows we do not aggregate (the 合計 total line).

    Order matters. TWSE ships five rows:

        自營商(自行買賣)  自營商(避險)  投信
        外資及陸資(不含外資自營商)      外資自營商      合計

    "外資自營商" contains BOTH tokens, and it is foreign money - so the foreign
    test has to run first, or the foreign dealer desk would be double-counted
    into the domestic dealer bucket. Each side's two rows are summed, which is
    the market convention for quoting either figure.
    """
    if "外資" in name:
        return "foreign"
    if "投信" in name:
        return "trust"
    if "自營商" in name:
        return "dealer"
    return None


def fetch_institutions_day(ymd, rebuild_only=False):
    """
    Institutional trading. Columns: desk, buy, sell, net (all in NT dollars).

    Returns net flow per desk in NT$100M, e.g.
    {"foreignNetYi": -483.12, "trustNetYi": 139.97, "dealerNetYi": -152.27}.
    A desk absent from the response is absent from the dict rather than 0 -
    "no row" and "flat on the day" are different facts.

    (The spec said the foreign split began in 2022; it is in fact present at
    least as far back as 2019-01, verified against the raw response.)
    """
    p = fetch("BFI82U", "fund/BFI82U",
              {"dayDate": ymd, "type": "day", "response": "json"}, ymd, rebuild_only)
    rows = rows_of(p)
    if not rows:
        return None
    totals = {}
    for row in rows:
        if len(row) < 4:
            continue
        desk = desk_of(str(row[0]))
        if desk is None:
            continue
        v = parse_num(row[3])
        if v is None:
            continue
        totals[desk] = totals.get(desk, 0) + v
    if not totals:
        return None
    return {f"{d}NetYi": round(v / 1e8, 2)      # NT dollars -> NT$100M
            for d, v in totals.items()}


def fetch_dealer_split_day(ymd, rebuild_only=False):
    """
    Domestic dealer proprietary vs. hedging split from BFI82U, in NT$100M.
    Returns {"dealerPropNetYi": ..., "dealerHedgeNetYi": ...} or None.
    """
    p = fetch("BFI82U", "fund/BFI82U",
              {"dayDate": ymd, "type": "day", "response": "json"}, ymd, rebuild_only)
    rows = rows_of(p)
    if not rows:
        return None
    prop = hedge = None
    for row in rows:
        if len(row) < 4:
            continue
        label = str(row[0])
        if "外資" in label or "自營商" not in label:
            continue
        v = parse_num(row[3])
        if v is None:
            continue
        if "自行買賣" in label:
            prop = (prop or 0) + v
        elif "避險" in label:
            hedge = (hedge or 0) + v
    if prop is None and hedge is None:
        return None
    return {
        "dealerPropNetYi": round(prop / 1e8, 2) if prop is not None else None,
        "dealerHedgeNetYi": round(hedge / 1e8, 2) if hedge is not None else None,
    }


def fetch_margin_day(ymd, rebuild_only=False):
    """
    Margin & short statistics (selectType=MS).
    Columns: item, buy, sell, cash redemption, prev balance, today's balance.
    We need today's margin balance in NT$ thousands.
    """
    p = fetch("MI_MARGN", "marginTrading/MI_MARGN",
              {"date": ymd, "selectType": "MS", "response": "json"}, ymd, rebuild_only)
    rows = rows_of(p)
    if not rows:
        return None
    for row in rows:
        if len(row) < 6:
            continue
        if "融資金額" not in str(row[0]):      # margin balance, NT$ thousands
            continue
        today_bal = parse_num(row[5])
        if today_bal is not None:
            return {"marginBalanceYi": round(today_bal / 1e5, 2)}   # 仟元 -> 億元
    return None


def fetch_margin_credit_day(ymd, rebuild_only=False):
    """
    Market-wide margin & short-sale lots from MI_MARGN (selectType=MS).
    Returns {"marginLots": ..., "shortBalanceLots": ..., "shortChangeLots": ...} or None.
    """
    p = fetch("MI_MARGN", "marginTrading/MI_MARGN",
              {"date": ymd, "selectType": "MS", "response": "json"}, ymd, rebuild_only)
    rows = rows_of(p)
    if not rows:
        return None
    margin_lots = short_bal = short_chg = None
    for row in rows:
        if len(row) < 6:
            continue
        label = str(row[0])
        if "融資(交易單位)" in label:
            today_bal = parse_num(row[5])
            if today_bal is not None:
                margin_lots = int(round(today_bal))
        elif "融券(交易單位)" in label:
            prev_bal = parse_num(row[4])
            today_bal = parse_num(row[5])
            if today_bal is not None:
                short_bal = int(round(today_bal))
                if prev_bal is not None:
                    short_chg = int(round(today_bal - prev_bal))
    if margin_lots is None and short_bal is None:
        return None
    return {
        "marginLots": margin_lots,
        "shortBalanceLots": short_bal,
        "shortChangeLots": short_chg,
    }


# --------------------------------------------------------------------------
# TAIFEX: institutional open interest in TAIEX futures (臺股期貨, TX)
# --------------------------------------------------------------------------
#
# Not a TWSE endpoint: the futures exchange serves 三大法人「區分各期貨契約」 as a
# CSV download over a POSTed date range. Two quirks shape the code below:
#
#   * it keeps only the last ~3 years - a range starting earlier is refused
#     outright (日期時間錯誤 DateTime error) rather than clipped, so the start is
#     clamped to the retention window and older months are never asked for;
#   * a range ending after the newest published session is refused the same
#     way, so the end steps back a day at a time until it lands on one.
#
# A range with no sessions in it answers 查無資料. Both refusals come back as a
# small HTML page, not a CSV.
#
# Since 2026-12-25 the site puts a browser check (Cloudflare, HTTP 403) in front
# of the download. TAIFEX's OpenAPI, meant for programs, has the same figures
# for the newest session only, so each run then adds that one session.

TAIFEX_URL = "https://www.taifex.com.tw/cht/3/futContractsDateDown"
TAIFEX_API_URL = ("https://openapi.taifex.com.tw/v1/"
                  "MarketDataOfMajorInstitutionalTradersDetailsOfFuturesContractsBytheDate")
TAIFEX_RETENTION_YEARS = 3
TAIFEX_ENDPOINT = "TAIFEX_FUT"
# 身份別 labels. Older files say 外資 rather than 外資及陸資.
FUT_DESKS = (("外資", "foreign"), ("投信", "trust"), ("自營商", "dealer"))
FUT_LONG_OI_COL = 9          # 多方未平倉口數
FUT_SHORT_OI_COL = 11        # 空方未平倉口數
FUT_NET_OI_COL = 13          # 多空未平倉口數淨額


def taifex_earliest(today):
    """First day the download still serves (a day inside the window, to be safe)."""
    y = today.year - TAIFEX_RETENTION_YEARS
    try:
        d = today.replace(year=y)
    except ValueError:                 # 29 Feb with no leap day three years back
        d = today.replace(year=y, day=28)
    return d + timedelta(days=1)


def parse_fut_csv(text):
    """
    The 區分各期貨契約 CSV -> {iso_date: {"foreign": lots, "trust": .., "dealer": ..}}.

    Values are net open interest (long minus short) in contracts. A desk with
    no row that day is absent, never 0.

    Before TAIFEX publishes a session (seen at 14:30), the download already
    lists that day with every desk at 0. Real positions never all net to
    zero at once, so such a day is dropped as unpublished rather than kept
    as data.
    """
    out = {}
    for line in text.splitlines()[1:]:
        cols = [c.strip() for c in line.split(",")]
        if len(cols) <= FUT_NET_OI_COL:
            continue
        d = parse_twse_date(cols[0])
        desk = next((k for label, k in FUT_DESKS if label in cols[2]), None)
        v = parse_num(cols[FUT_NET_OI_COL])
        if d is None or desk is None or v is None:
            continue
        out.setdefault(d, {})[desk] = int(v)
    return _published(out)


def parse_fut_csv_detail(text):
    """
    The 區分各期貨契約 CSV -> {iso_date: {"foreignLong": .., "foreignShort": .., ...}}.
    Drops unpublished all-zero sessions consistent with parse_fut_csv.
    """
    net_days = parse_fut_csv(text)
    out = {}
    for line in text.splitlines()[1:]:
        cols = [c.strip() for c in line.split(",")]
        if len(cols) <= FUT_NET_OI_COL:
            continue
        d = parse_twse_date(cols[0])
        if d not in net_days:
            continue
        desk = next((k for label, k in FUT_DESKS if label in cols[2]), None)
        if desk is None:
            continue
        lng = parse_num(cols[FUT_LONG_OI_COL])
        sht = parse_num(cols[FUT_SHORT_OI_COL])
        rec = out.setdefault(d, {})
        if lng is not None:
            rec[f"{desk}Long"] = int(lng)
        if sht is not None:
            rec[f"{desk}Short"] = int(sht)
    return {d: v for d, v in out.items() if v}


def parse_fut_api(records):
    """The OpenAPI's 區分各期貨契約 records, to the same shape as parse_fut_csv."""
    out = {}
    for r in records:
        if r.get("ContractCode") != "臺股期貨":
            continue
        d = parse_twse_date(r.get("Date"))
        desk = next((k for label, k in FUT_DESKS if label in r.get("Item", "")), None)
        v = parse_num(r.get("OpenInterest(Net)"))
        if d is not None and desk is not None and v is not None:
            out.setdefault(d, {})[desk] = int(v)
    return _published(out)


def parse_fut_api_detail(records):
    """The OpenAPI's 區分各期貨契約 records -> {iso_date: {"foreignLong": .., ...}}."""
    net_days = parse_fut_api(records)
    out = {}
    for r in records:
        if r.get("ContractCode") != "臺股期貨":
            continue
        d = parse_twse_date(r.get("Date"))
        if d not in net_days:
            continue
        desk = next((k for label, k in FUT_DESKS if label in r.get("Item", "")), None)
        if desk is None:
            continue
        lng = parse_num(r.get("OpenInterest(Long)"))
        sht = parse_num(r.get("OpenInterest(Short)"))
        rec = out.setdefault(d, {})
        if lng is not None:
            rec[f"{desk}Long"] = int(lng)
        if sht is not None:
            rec[f"{desk}Short"] = int(sht)
    return {d: v for d, v in out.items() if v}


def _published(days):
    return {d: v for d, v in days.items()
            if not (len(v) == len(FUT_DESKS) and not any(v.values()))}


def _taifex_get(start, end):
    """
    One POST. Returns ("ok", csv_text), ("empty", None) for 查無資料, or
    ("range", None) when TAIFEX rejects the dates. Raises on anything else.
    """
    _stats["requests"] += 1
    r = SESSION.post(TAIFEX_URL, timeout=30, headers={
        "Referer": "https://www.taifex.com.tw/cht/3/futContractsDate",
        "Accept": "text/csv,text/html;q=0.9,*/*;q=0.8",
    }, data={
        "queryStartDate": start.strftime("%Y/%m/%d"),
        "queryEndDate": end.strftime("%Y/%m/%d"),
        "commodityId": "TXF",
    })
    if r.status_code == 429 or r.status_code >= 500:
        raise requests.HTTPError(f"HTTP {r.status_code}")
    r.raise_for_status()
    text = r.content.decode("cp950", errors="replace")
    time.sleep(SLEEP_BASE + random.uniform(0, SLEEP_JITTER))
    if not text.lstrip().startswith("<"):
        return "ok", text
    if "查無資料" in text:
        return "empty", None
    if "DateTime error" in text:
        return "range", None
    raise ValueError("unexpected HTML from TAIFEX (maintenance page?)")


def _taifex_latest_raw():
    """Fetch TAIFEX OpenAPI records, or [] on failure."""
    _stats["requests"] += 1
    try:
        r = SESSION.get(TAIFEX_API_URL, timeout=30)
        r.raise_for_status()
        return json.loads(r.content.decode("utf-8-sig"))
    except Exception as err:  # noqa: BLE001 - a fallback: the caller keeps what it has
        print(f"  !! TAIFEX OpenAPI failed: {err}", file=sys.stderr)
        return []


def _taifex_latest():
    """The newest session from TAIFEX's OpenAPI, {} when it cannot be had."""
    return parse_fut_api(_taifex_latest_raw())


def _fetch_futures_payload(ym, rebuild_only=False, today=None, upgrade_cache=False):
    today = today or date.today()
    cp = _cache_path(TAIFEX_ENDPOINT, ym)
    cached = read_cache(cp)
    if cached is not None:
        v_ok = (not upgrade_cache) or bool(cached.get("_empty")) or ((cached.get("_v") or 1) >= 2)
        if rebuild_only or (not is_stale(ym, cached) and v_ok):
            _stats["cache_hits"] += 1
            return cached
        _stats["refreshed"] += 1
    if rebuild_only:
        return {}

    first = date(int(ym[:4]), int(ym[4:]), 1)
    last = (first.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)
    start, end = max(first, taifex_earliest(today)), min(last, today)
    if start > end:
        return cached or {}

    last_err = None
    for attempt in range(MAX_RETRIES):
        try:
            # Walk the end back over unpublished days: today before ~15:00,
            # plus a weekend or holiday behind it.
            e = end
            status, text = _taifex_get(start, e)
            while status == "range" and e > start and (end - e).days < 7:
                e -= timedelta(days=1)
                status, text = _taifex_get(start, e)
            if status == "range":
                # Nothing published in this range yet; do not cache a guess.
                return cached or {}
            if status == "ok":
                new_rows = parse_fut_csv(text)
                new_detail = parse_fut_csv_detail(text)
                if not new_rows and cached is not None and not cached.get("_empty") and cached.get("rows"):
                    return cached
                old_rows = dict(cached.get("rows") or {}) if cached else {}
                old_detail = dict(cached.get("detail") or {}) if cached else {}
                payload = {
                    "stat": "OK", "_v": 2,
                    "rows": {**old_rows, **new_rows},
                    "detail": {**old_detail, **new_detail},
                }
            else:
                if cached is not None and not cached.get("_empty") and cached.get("rows"):
                    return cached
                payload = {"stat": "查無資料", "_empty": True, "_v": 2, "rows": {}, "detail": {}}
            payload["_fetchedOn"] = today.isoformat()
            write_atomic(cp, json.dumps(payload, ensure_ascii=False))
            return payload
        except Exception as err:  # noqa: BLE001 - same retry policy as fetch()
            last_err = err
            if getattr(getattr(err, "response", None), "status_code", None) == 403:
                break                  # the browser check: asking again gets the same
            _stats["retries"] += 1
            if attempt < MAX_RETRIES - 1:
                time.sleep(2.0 * 2 ** attempt)
    print(f"  !! {TAIFEX_ENDPOINT} {ym} failed after {attempt + 1} attempt(s): {last_err}",
          file=sys.stderr)
    rows = dict(cached.get("rows", {})) if cached else {}
    detail = dict(cached.get("detail", {})) if cached else {}
    if (today - last).days > 7:        # the newest session cannot be in this month
        return {"rows": rows, "detail": detail}
    records = _taifex_latest_raw()
    new_rows = {d: v for d, v in parse_fut_api(records).items()
                if first.isoformat() <= d <= last.isoformat()}
    new_detail = {d: v for d, v in parse_fut_api_detail(records).items()
                  if first.isoformat() <= d <= last.isoformat()}
    if new_rows:
        rows.update(new_rows)
        detail.update(new_detail)
        # Dated inside the month, so is_stale() never takes it for the whole month
        write_atomic(cp, json.dumps(
            {"stat": "OK", "_v": 2, "rows": rows, "detail": detail,
             "_fetchedOn": min(new_rows)}, ensure_ascii=False))
        print(f"  -> TAIFEX OpenAPI: {', '.join(new_rows)}")
    return {"rows": rows, "detail": detail}


def fetch_futures_month(ym, rebuild_only=False, today=None):
    """
    Institutional net open interest in 臺股期貨 for one month, keyed by ISO date.
    """
    return _fetch_futures_payload(ym, rebuild_only=rebuild_only, today=today).get("rows", {})


def fetch_futures_detail_month(ym, rebuild_only=False, today=None, upgrade_cache=False):
    """
    All-institution net + long/short open interest in 臺股期貨 for one month.
    Returns {iso_date: {"foreign": .., "trust": .., "dealer": ..,
                        "foreignLong": .., "foreignShort": .., ...}}.
    """
    p = _fetch_futures_payload(
        ym, rebuild_only=rebuild_only, today=today, upgrade_cache=upgrade_cache)
    rows = p.get("rows") or {}
    detail = p.get("detail") or {}
    return {d: {**rows[d], **(detail.get(d) or {})} for d in rows}


# The maintenance ratio needs every listed stock's margin lots and close, one
# whole-market request each per day, the same tables fetch_stocks.py caches
# (both start in 2017), so the series covers the 2018 and 2020 crashes like
# the rest of the market data.
MARGIN_RATIO_START = "2017-01-01"


# Share of the purchase price a margin buyer borrows (融資成數).
FINANCING_RATE = {"TWSE": 0.6, "TPEx": 0.5}

# A per-stock ratio whose loan had to be guessed is trusted after this many
# sessions, and only once most of that guess has been repaid: a balance that
# hardly turns over is still the opening guess long after.
MARGIN_WARMUP = 60
MAX_GUESSED_SHARE = 0.5

SHARES_PER_LOT = 1000


def is_etf(code):
    """TWSE/TPEx ETF codes (stock, bond, leveraged, active) all start with 00."""
    return code.startswith("00")


class MarginBook:
    """
    Estimated outstanding margin loan per stock, in NT dollars.

    TWSE publishes the loan amount (融資金額) only as a market total; per stock
    there are just lots. The loan is rebuilt from the daily balance change: a
    rise is new borrowing at that day's close x the financing rate, a fall
    repays the same share of the loan (positions close at their average cost).
    Summed over every listed stock this tracks the published total within a
    few percent, and its ETF slice agrees with what WantGoo shows.

    A stock first seen already holding margin has an unknown cost; its loan
    starts at `init_ratio` (market value / loan) and its ratio is withheld for
    `warmup` sessions and until no more than MAX_GUESSED_SHARE of the loan is
    that guess (`warmup=0` withholds nothing). A stock first seen with no
    margin, or whose margin went to zero, is exact.

    A session's "previous balance" is not always the balance of the session
    before. After a split it is in new lots: the loan is the same money. On
    some days the exchange restates it: those lots carry the average cost.
    Whichever explains the price better is taken. A balance that comes back
    from zero already holding lots is a first sight again.
    """

    def __init__(self, rate, init_ratio=None, warmup=MARGIN_WARMUP):
        self.rate = rate
        self.init_ratio = init_ratio or 1 / rate      # default: bought at today's price
        self.warmup = warmup
        self.loan, self.lots, self.close = {}, {}, {}
        self.wait = {}         # sessions the ratio is still withheld for
        self.guess = {}        # the part of the loan that is the opening guess
        self.mark = {}         # close at the last step, to tell a split from a restatement

    STATE = ("loan", "lots", "close", "wait", "guess", "mark")

    def state(self, code):
        """`code`'s position as a JSON-ready dict, for resume()."""
        return {k: getattr(self, k)[code] for k in self.STATE if code in getattr(self, k)}

    def resume(self, code, state):
        for k in self.STATE:
            if k in state:
                getattr(self, k)[code] = state[k]

    def _open(self, code, prev, px):
        """First sight of a position: `prev` lots at an unknown cost."""
        self.loan[code] = prev * SHARES_PER_LOT * px / self.init_ratio if prev > 0 else 0.0
        self.guess[code] = self.loan[code]
        # +1: this session is counted down in step() like every later one
        self.wait[code] = self.warmup + 1 if prev > 0 and self.warmup else 0

    def _carry(self, code, prev, px):
        """Bring yesterday's lots to today's `prev`, when the two differ."""
        held, mark = self.lots.get(code, 0), self.mark.get(code)
        if prev == 0:                                 # nothing left of it: exact again
            self.loan[code], self.guess[code], self.wait[code] = 0.0, 0.0, 0
        if prev == held or prev == 0 or held == 0 or not px or not mark:
            return
        lots, move = prev / held, px / mark
        off = lambda x: max(x, 1 / x)                 # noqa: E731 - distance from "unchanged"
        if off(move) <= off(move * lots):             # the price did not move with the lots
            self.loan[code] *= lots
            self.guess[code] *= lots

    def step(self, code, prev, bal, close, rate=None):
        """
        One session's margin balance (lots before and after) for `code`.
        `rate`: that session's financing rate, for a stock that changed exchange.
        """
        if close is not None:
            self.close[code] = close
        px = self.close.get(code)
        if prev is None or bal is None:
            return
        if code not in self.loan:
            if prev > 0 and px is None:
                return                               # no price yet to value it
            self._open(code, prev, px)
        elif prev > 0 and not self.lots.get(code) and px is not None:
            self._open(code, prev, px)
        else:
            self._carry(code, prev, px)
        loan = self.loan[code]
        if bal > prev and px is not None:
            loan += (bal - prev) * SHARES_PER_LOT * px * (rate or self.rate)
        elif bal < prev:
            loan = loan * bal / prev if prev > 0 else 0.0
            self.guess[code] = self.guess[code] * bal / prev if prev > 0 else 0.0
        if bal == 0:
            loan, self.guess[code], self.wait[code] = 0.0, 0.0, 0
        elif self.wait[code]:
            self.wait[code] -= 1
        self.loan[code], self.lots[code] = loan, bal
        if px is not None:
            self.mark[code] = px

    def value(self, code):
        """Market value of the margin position, NT dollars."""
        px = self.close.get(code)
        return self.lots.get(code, 0) * SHARES_PER_LOT * px if px is not None else 0.0

    def ratio(self, code):
        """Maintenance ratio in percent, or None (no margin, or still mostly a guess)."""
        loan = self.loan.get(code)
        if not loan or self.wait.get(code) or not self.lots.get(code):
            return None
        if self.warmup and self.guess[code] > loan * MAX_GUESSED_SHARE:
            return None
        return round(self.value(code) / loan * 100, 2)


def margin_market_by_day(trading_days, balances, rebuild_only=False):
    """
    Per day: {"collateralYi", "etfCollateralYi", "etfLoanYi"} for TWSE-listed
    margin, NT$100M. Collateral is sum(lots x 1000 x close); divided by the
    published balance (融資金額) it is the market maintenance ratio
    (大盤融資維持率) as brokers and the press quote it.

    The ETF loan is a MarginBook estimate, started at the market's own ratio on
    the first day, so the ex-ETF split needs no warm-up. A stock with no trade
    is valued at its last close. Days before MARGIN_RATIO_START, or whose
    whole-market tables are missing, are absent.
    """
    # exchange_tables imports this module as `fetch_data`. Run as a script we
    # are `__main__`, so register under that name too, or the import would
    # build a second copy with its own session and counters.
    if __name__ in sys.modules:
        sys.modules.setdefault("fetch_data", sys.modules[__name__])
    import exchange_tables as tables

    out, book = {}, None
    for d in trading_days:
        if d < MARGIN_RATIO_START:
            continue
        ymd = d.replace("-", "")
        quotes, _ = tables.fetch_quotes_day(ymd, rebuild_only)
        lots = tables.fetch_margin_all_day(ymd, rebuild_only)
        if book is None:
            book = MarginBook(FINANCING_RATE["TWSE"], warmup=0)
        for code, q in quotes.items():
            if q[3] is not None:
                book.close[code] = q[3]
        if not quotes or not lots:
            continue
        if not book.loan:
            # First usable day: start every stock at the market's ratio, so the
            # estimated loans add up to the published balance.
            mv = sum(bal * SHARES_PER_LOT * book.close[c]
                     for c, (_, bal) in lots.items() if bal and c in book.close)
            if not mv or not balances.get(d):
                continue
            book.init_ratio = mv / (balances[d] * 1e8)
        for code, (prev, bal) in lots.items():
            book.step(code, prev, bal, None)
        coll = etf_coll = etf_loan = 0.0
        for code in lots:
            v = book.value(code)
            coll += v
            if is_etf(code):
                etf_coll += v
                etf_loan += book.loan.get(code, 0.0)
        if coll > 0:
            out[d] = {"collateralYi": coll / 1e8, "etfCollateralYi": etf_coll / 1e8,
                      "etfLoanYi": etf_loan / 1e8}
    return out


def margin_fields(mkt, balance_yi):
    """
    The market ratio, plus the ex-ETF balance and ratio (published balance less
    the estimated ETF loan). All None where the day has no whole-market data.
    """
    if not mkt or not balance_yi:
        return {"marginRatio": None, "marginBalanceExEtfYi": None, "marginRatioExEtf": None}
    ex_bal = balance_yi - mkt["etfLoanYi"]
    return {
        "marginRatio": margin_ratio(mkt["collateralYi"], balance_yi),
        "marginBalanceExEtfYi": round(ex_bal, 2),
        "marginRatioExEtf": margin_ratio(mkt["collateralYi"] - mkt["etfCollateralYi"], ex_bal),
    }


def margin_ratio(collateral_yi, balance_yi):
    """Maintenance ratio in percent, or None when either side is missing."""
    if collateral_yi is None or not balance_yi:
        return None
    return round(collateral_yi / balance_yi * 100, 2)


# --------------------------------------------------------------------------
# Market breadth & TPEx institutional flow aggregates
# --------------------------------------------------------------------------

ORDINARY_STOCK_RE = re.compile(r"[1-9]\d{3}")
PRICE_TICKS = ((10, 0.01), (50, 0.05), (100, 0.1), (500, 0.5), (1000, 1), (float("inf"), 5))


def _tick_of(px):
    for top, tick in PRICE_TICKS:
        if px < top:
            return tick
    return 5


def limit_up_price(ref):
    p = ref * 1.1
    t = _tick_of(p)
    return round(math.floor(p / t + 1e-6) * t, 2)


def limit_down_price(ref):
    p = ref * 0.9
    t = _tick_of(p)
    return round(math.ceil(p / t - 1e-6) * t, 2)


def compute_breadth_day(twse_quotes, tpex_quotes, prev_closes, refs=None,
                        session_idx=None, x_codes=None):
    """
    Compute market breadth over ordinary stocks ([1-9]\\d{3}) across TWSE + TPEx.
    Uses published exchange reference price `refs` when available (preventing
    ex-dividend / ex-rights skew), falling back to `prev_closes` (checking
    consecutive `session_idx` when `(prev_idx, close)` tuples are supplied).
    Returns {advancing, declining, flat, limitUp, limitDown, medianChgPct}
    (all None if no stock has both close and prior reference).
    """
    merged = {**(twse_quotes or {}), **(tpex_quotes or {})}
    adv = dec = flt = lim_up = lim_dn = 0
    chgs = []
    for code, q in merged.items():
        if not ORDINARY_STOCK_RE.fullmatch(code):
            continue
        if not q or len(q) < 4:
            continue
        if x_codes and code in x_codes:
            continue
        high, low, close = q[1], q[2], q[3]
        if close is None or close <= 0:
            continue
        ref_px = refs.get(code) if refs else None
        if ref_px is not None and ref_px > 0:
            prev = ref_px
        else:
            prev_entry = (prev_closes or {}).get(code)
            if isinstance(prev_entry, tuple):
                p_idx, prev = prev_entry
                if session_idx is not None and p_idx != session_idx - 1:
                    prev = None
            else:
                prev = prev_entry
        if prev is None or prev <= 0:
            continue
        chg_pct = (close / prev - 1.0) * 100.0
        chgs.append(chg_pct)
        if close > prev:
            adv += 1
        elif close < prev:
            dec += 1
        else:
            flt += 1
        if high is not None and abs(close - high) <= 1e-6 and abs(close - limit_up_price(prev)) <= 1e-4:
            lim_up += 1
        if low is not None and abs(close - low) <= 1e-6 and abs(close - limit_down_price(prev)) <= 1e-4:
            lim_dn += 1
    if not chgs:
        return {
            "advancing": None, "declining": None, "flat": None,
            "limitUp": None, "limitDown": None, "medianChgPct": None,
        }
    return {
        "advancing": adv,
        "declining": dec,
        "flat": flt,
        "limitUp": lim_up,
        "limitDown": lim_dn,
        "medianChgPct": round(statistics.median(chgs), 2),
    }


def compute_tpex_inst_flows(tpex_inst, tpex_quotes, tpex_dealer_split=None):
    """
    Aggregate TPEx institutional net buying in NT$100M (億元) using
    sum(shares * close) / 1e8. Returns all None when quotes or inst missing.
    """
    keys = ("tpexForeignNetYi", "tpexTrustNetYi", "tpexDealerNetYi",
            "tpexDealerPropNetYi", "tpexDealerHedgeNetYi")
    if not tpex_inst or not tpex_quotes:
        return {k: None for k in keys}
    sums = [0.0, 0.0, 0.0]
    counts = [0, 0, 0]
    split_sums = [0.0, 0.0]
    split_counts = [0, 0]
    for code, inst in tpex_inst.items():
        q = tpex_quotes.get(code)
        close = q[3] if q and len(q) >= 4 else None
        if close is None or close <= 0:
            continue
        for idx in range(3):
            v = inst[idx] if idx < len(inst) else None
            if v is not None:
                sums[idx] += v * close
                counts[idx] += 1
        if tpex_dealer_split and code in tpex_dealer_split:
            sp = tpex_dealer_split[code]
            for idx in range(2):
                v = sp[idx] if idx < len(sp) else None
                if v is not None:
                    split_sums[idx] += v * close
                    split_counts[idx] += 1
    return {
        "tpexForeignNetYi": round(sums[0] / 1e8, 2) if counts[0] else None,
        "tpexTrustNetYi": round(sums[1] / 1e8, 2) if counts[1] else None,
        "tpexDealerNetYi": round(sums[2] / 1e8, 2) if counts[2] else None,
        "tpexDealerPropNetYi": round(split_sums[0] / 1e8, 2) if split_counts[0] else None,
        "tpexDealerHedgeNetYi": round(split_sums[1] / 1e8, 2) if split_counts[1] else None,
    }


def _has_cache(endpoint, key):
    return os.path.exists(_cache_path(endpoint, key))


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------

DEFAULT_BACKFILL_DAYS = 60


def main():
    ap = argparse.ArgumentParser(
        description="Fetch TWSE data and build web/data/taiex-daily.json")
    ap.add_argument("--start", default=DEFAULT_START,
                    help="start month YYYY-MM (default 2017-01)")
    ap.add_argument("--end", default=None, help="end month YYYY-MM (default: today)")
    ap.add_argument("--rebuild", action="store_true",
                    help="issue no requests; rebuild outputs from the cache only")
    ap.add_argument("--upgrade-cache", action="store_true",
                    help="upgrade cached v1 payloads to v2 schemas when not in --rebuild")
    ap.add_argument("--backfill-days", type=int, default=DEFAULT_BACKFILL_DAYS,
                    help=f"sessions from latest to fetch new daily endpoints (default {DEFAULT_BACKFILL_DAYS})")
    args = ap.parse_args()

    if __name__ in sys.modules:
        sys.modules.setdefault("fetch_data", sys.modules[__name__])
    import exchange_tables as tables

    today = date.today()
    end_ym = args.end or f"{today.year:04d}-{today.month:02d}"
    months = month_range(args.start, end_ym)

    os.makedirs(DATA_DIR, exist_ok=True)
    t0 = time.time()

    mode = "REBUILD (no requests)" if args.rebuild else "FETCH"
    print(f"[{mode}] range {args.start} -> {end_ym} ({len(months)} months)")

    # --- Stage 1: monthly queries (OHLC + turnover + TPEx index) ------------
    print("\n[1/3] TAIEX daily OHLC + market turnover (monthly queries)")
    index_data, turnover_data, tpex_index_data, tpex_ohlc_data = {}, {}, {}, {}
    for i, ym in enumerate(months, 1):
        index_data.update(fetch_index_month(ym, args.rebuild))
        turnover_data.update(fetch_turnover_month(ym, args.rebuild))
        tpex_index_data.update(tables.fetch_tpex_index_month(ym, args.rebuild))
        tpex_ohlc_data.update(tables.fetch_tpex_index_ohlc_month(ym, args.rebuild))
        print(f"  {ym}  {len(index_data)} trading days so far   ({i}/{len(months)})",
              flush=True)

    if not index_data:
        raise SystemExit(
            "ERROR: no TAIEX OHLC data retrieved. Check connectivity, or whether "
            "the endpoint changed shape. Aborting rather than emitting partial data.")

    tpex_ohlc_data.update(tables.fetch_tpex_index_ohlc(args.rebuild, today=today))

    # The OHLC series defines the trading calendar; everything else left-joins onto it
    trading_days = sorted(index_data.keys())
    print(f"  -> {len(trading_days)} trading days "
          f"({trading_days[0]} to {trading_days[-1]})")

    backfill_n = max(0, args.backfill_days)
    backfill_cutoff = (
        trading_days[-backfill_n] if backfill_n and len(trading_days) > backfill_n
        else (trading_days[0] if backfill_n else "9999-99-99")
    )

    # --- Stage 2: daily queries (foreign flow + margin + SBL + daytrade) ----
    todo = len(trading_days) * 2
    if not args.rebuild:
        eta = todo * (SLEEP_BASE + SLEEP_JITTER / 2) / 60
        print(f"\n[2/3] Foreign net + margin balance (daily queries, {todo} requests, "
              f"~{eta:.0f} min when uncached; new endpoints backfill from {backfill_cutoff})")
    else:
        print("\n[2/3] Foreign net + margin balance (daily queries, rebuild mode)")

    flows, dealer_splits, margin, margin_credits = {}, {}, {}, {}
    sbl_stats, daytrade_stats, tpex_flows, tpex_margin_bal, breadth_stats = {}, {}, {}, {}, {}
    prev_closes = {}
    # Seed prev_closes from the cached session immediately preceding --start (M1).
    y0, m0 = int(args.start[:4]), int(args.start[5:7])
    py, pm = (y0 - 1, 12) if m0 == 1 else (y0, m0 - 1)
    prev_idx = fetch_index_month(f"{py:04d}{pm:02d}", rebuild_only=True)
    prev_day = max((d for d in prev_idx if d < trading_days[0]), default=None)
    if prev_day:
        p_ymd = prev_day.replace("-", "")
        tw_prev, _ = tables.fetch_quotes_day(p_ymd, rebuild_only=True)
        tp_prev = tables.fetch_tpex_detail_day(p_ymd, rebuild_only=True)["quotes"]
        for code, q in {**tw_prev, **tp_prev}.items():
            if q and len(q) >= 4 and q[3] is not None and q[3] > 0:
                prev_closes[code] = (0, q[3])
    seeded_prev_closes = bool(prev_closes)
    day0_had_both = False

    for i, d in enumerate(trading_days, 1):
        ymd = d.replace("-", "")
        f = fetch_institutions_day(ymd, args.rebuild)
        if f is not None:
            flows[d] = f
        ds = fetch_dealer_split_day(ymd, args.rebuild)
        if ds is not None:
            dealer_splits[d] = ds
        m = fetch_margin_day(ymd, args.rebuild)
        if m is not None:
            margin[d] = m
        mc = fetch_margin_credit_day(ymd, args.rebuild)
        if mc is not None:
            margin_credits[d] = mc

        in_backfill = d >= backfill_cutoff
        ro_new = args.rebuild or (not in_backfill)
        upgrade_v2 = (not args.rebuild) and (args.upgrade_cache or in_backfill)

        tw_ro = args.rebuild or (
            not in_backfill and not (args.upgrade_cache and _has_cache("MI_INDEX", ymd))
        )
        tw_quotes, _, tw_refs, tw_xcodes = tables.fetch_quotes_detail_day(
            ymd, rebuild_only=tw_ro if not in_backfill else args.rebuild,
            min_version=2 if upgrade_v2 else None)
        tp_ro = args.rebuild or (
            not in_backfill
            and not (args.upgrade_cache and (
                _has_cache("TPEX_INST", ymd) or _has_cache("TPEX_MARGIN", ymd)
                or _has_cache("TPEX_QUOTES", ymd)))
        )
        tp_res = tables.fetch_tpex_detail_day(
            ymd, rebuild_only=tp_ro, min_version=2 if upgrade_v2 else None)
        tp_quotes = tp_res["quotes"]
        if i == 1:
            day0_had_both = bool(tw_quotes and tp_quotes)
        # M2: combined breadth requires BOTH TWSE and TPEx quote tables.
        if tw_quotes and tp_quotes:
            refs = {**tw_refs, **tp_res["refs"]}
            if prev_closes or refs:
                breadth_stats[d] = compute_breadth_day(
                    tw_quotes, tp_quotes, prev_closes, refs=refs,
                    session_idx=i, x_codes=tw_xcodes)
        for code, q in {**tw_quotes, **tp_quotes}.items():
            if q and len(q) >= 4 and q[3] is not None and q[3] > 0:
                prev_closes[code] = (i, q[3])

        tpex_flows[d] = compute_tpex_inst_flows(
            tp_res["inst"], tp_quotes, tp_res["dealerSplit"])
        if tp_res["marketMarginYi"] is not None:
            tpex_margin_bal[d] = tp_res["marketMarginYi"]

        # M2: combined SBL totals require BOTH TWSE and TPEx SBL tables.
        tw_sbl = tables.fetch_twse_sbl_day(ymd, rebuild_only=ro_new)
        tp_sbl = tables.fetch_tpex_sbl_day(ymd, rebuild_only=ro_new)
        if tw_sbl and tp_sbl:
            sbl_rows = {**tw_sbl, **tp_sbl}
            sells = [v[0] for v in sbl_rows.values() if v[0] is not None]
            bals = [v[1] for v in sbl_rows.values() if v[1] is not None]
            sbl_stats[d] = {
                "sblShortSellLots": int(sum(sells)) if sells else None,
                "sblShortBalanceLots": int(sum(bals)) if bals else None,
            }

        _, dt_tw_pct, dt_tp_pct = tables.fetch_daytrade_day(ymd, rebuild_only=ro_new)
        if dt_tw_pct is not None or dt_tp_pct is not None:
            daytrade_stats[d] = {
                "dayTradePct": dt_tw_pct,
                "tpexDayTradePct": dt_tp_pct,
            }

        if i % 25 == 0 or i == len(trading_days):
            pct = i / len(trading_days) * 100
            el = (time.time() - t0) / 60
            print(f"  {d}  {i}/{len(trading_days)} ({pct:.0f}%)  "
                  f"flows {len(flows)} / margin {len(margin)}  {el:.1f} min elapsed",
                  flush=True)

    # The whole-market tables are usually cache hits: fetch_stocks.py reads the
    # same ones. Only a day it has not seen yet costs two requests here.
    print("\n      Margin maintenance ratio (whole-market tables from "
          f"{MARGIN_RATIO_START[:7]})", flush=True)
    mkt = margin_market_by_day(
        trading_days, {d: m.get("marginBalanceYi") for d, m in margin.items()}, args.rebuild)

    # TAIFEX keeps ~3 years, so only the months inside that window are asked;
    # older ones are skipped without a request and stay null in the output.
    print("\n      All-institution OI in TAIEX futures (TAIFEX, monthly, "
          f"from {taifex_earliest(today).isoformat()[:7]})", flush=True)
    futures = {}
    cutoff_ym = backfill_cutoff[:7].replace("-", "")
    for ym in months:
        up_fut = (not args.rebuild) and (args.upgrade_cache or ym >= cutoff_ym)
        futures.update(fetch_futures_detail_month(
            ym, args.rebuild, today, upgrade_cache=up_fut))
    print(f"  -> {len(futures)} sessions with futures positioning", flush=True)

    # --- Stage 3: merge and write -------------------------------------------
    print("\n[3/3] Merging")
    fetched = []
    mismatch = 0
    for d in trading_days:
        k = index_data[d]
        t = turnover_data.get(d, {})
        m = margin.get(d, {})
        ds = dealer_splits.get(d, {})
        mc = margin_credits.get(d, {})
        sbl = sbl_stats.get(d, {})
        dt = daytrade_stats.get(d, {})
        fut = futures.get(d, {})
        ti = tpex_index_data.get(d, {})
        tohlc = tpex_ohlc_data.get(d, {})
        tf = tpex_flows.get(d, {})
        br = breadth_stats.get(d, {})

        # Cross-check: the close reported by FMTQIK should match the OHLC close
        cc = t.get("closeCheck")
        if cc is not None and k["close"] is not None and abs(cc - k["close"]) > 0.5:
            mismatch += 1

        fetched.append({
            "date": d,
            "open": k["open"], "high": k["high"], "low": k["low"], "close": k["close"],
            "turnoverYi": t.get("turnoverYi"),
            **{key: flows.get(d, {}).get(key)
               for key in ("foreignNetYi", "trustNetYi", "dealerNetYi")},
            "dealerPropNetYi": ds.get("dealerPropNetYi"),
            "dealerHedgeNetYi": ds.get("dealerHedgeNetYi"),
            "marginBalanceYi": m.get("marginBalanceYi"),
            **margin_fields(mkt.get(d), m.get("marginBalanceYi")),
            "marginLots": mc.get("marginLots"),
            "shortBalanceLots": mc.get("shortBalanceLots"),
            "shortChangeLots": mc.get("shortChangeLots"),
            "sblShortBalanceLots": sbl.get("sblShortBalanceLots"),
            "sblShortSellLots": sbl.get("sblShortSellLots"),
            "dayTradePct": dt.get("dayTradePct"),
            "foreignTxNetOI": fut.get("foreign"),
            "trustTxNetOI": fut.get("trust"),
            "dealerTxNetOI": fut.get("dealer"),
            "foreignTxLongOI": fut.get("foreignLong"),
            "foreignTxShortOI": fut.get("foreignShort"),
            "trustTxLongOI": fut.get("trustLong"),
            "trustTxShortOI": fut.get("trustShort"),
            "dealerTxLongOI": fut.get("dealerLong"),
            "dealerTxShortOI": fut.get("dealerShort"),
            "tpexOpen": tohlc.get("tpexOpen"),
            "tpexHigh": tohlc.get("tpexHigh"),
            "tpexLow": tohlc.get("tpexLow"),
            "tpexClose": ti.get("tpexClose") if ti.get("tpexClose") is not None else tohlc.get("tpexClose"),
            "tpexTurnoverYi": ti.get("tpexTurnoverYi"),
            "tpexForeignNetYi": tf.get("tpexForeignNetYi"),
            "tpexTrustNetYi": tf.get("tpexTrustNetYi"),
            "tpexDealerNetYi": tf.get("tpexDealerNetYi"),
            "tpexDealerPropNetYi": tf.get("tpexDealerPropNetYi"),
            "tpexDealerHedgeNetYi": tf.get("tpexDealerHedgeNetYi"),
            "tpexMarginBalanceYi": tpex_margin_bal.get(d),
            "tpexDayTradePct": dt.get("tpexDayTradePct"),
            "advancing": br.get("advancing"),
            "declining": br.get("declining"),
            "flat": br.get("flat"),
            "limitUp": br.get("limitUp"),
            "limitDown": br.get("limitDown"),
            "medianChgPct": br.get("medianChgPct"),
        })

    # Fold this run's range into whatever the previous run wrote. --start names
    # the range to FETCH, not the range to keep: without this, topping up the
    # current month with `--start 2026-07` would replace a seven-year series
    # with twenty days. Freshly fetched days win on collision.
    out_json = os.path.join(DATA_DIR, "taiex-daily.json")
    if (not seeded_prev_closes and day0_had_both and fetched
            and fetched[0].get("advancing") is None and os.path.exists(out_json)):
        try:
            with open(out_json, "r", encoding="utf-8") as f:
                prior_rows = json.load(f)
            if isinstance(prior_rows, list):
                prior_day0 = next(
                    (r for r in prior_rows
                     if isinstance(r, dict) and r.get("date") == fetched[0]["date"]),
                    None,
                )
                if prior_day0 and prior_day0.get("advancing") is not None:
                    for bk in ("advancing", "declining", "flat",
                               "limitUp", "limitDown", "medianChgPct"):
                        fetched[0][bk] = prior_day0.get(bk)
        except (OSError, ValueError):
            pass
    merged, carried = merge_with_existing(out_json, fetched)
    if carried:
        print(f"  carried over {carried} day(s) from the existing output "
              f"outside {args.start} -> {end_ym}")

    write_atomic(out_json, json.dumps(merged, ensure_ascii=False, separators=(",", ":")))

    # Emit the same payload as a JS file so index.html works over file:// -
    # fetch() is blocked by CORS there, but a <script src> is not.
    meta = {
        "generatedAt": datetime.now().isoformat(timespec="seconds"),
        "start": merged[0]["date"],
        "end": merged[-1]["date"],
        "tradingDays": len(merged),
        "coverage": {
            "turnover": sum(1 for r in merged if r["turnoverYi"] is not None),
            "foreign": sum(1 for r in merged if r["foreignNetYi"] is not None),
            "trust": sum(1 for r in merged if r["trustNetYi"] is not None),
            "dealer": sum(1 for r in merged if r["dealerNetYi"] is not None),
            "margin": sum(1 for r in merged if r["marginBalanceYi"] is not None),
            "marginRatio": sum(1 for r in merged if r.get("marginRatio") is not None),
            "futures": sum(1 for r in merged if r.get("foreignTxNetOI") is not None),
            "tpexClose": sum(1 for r in merged if r.get("tpexClose") is not None),
            "shortBalance": sum(1 for r in merged if r.get("shortBalanceLots") is not None),
            "sblShort": sum(1 for r in merged if r.get("sblShortBalanceLots") is not None),
            "dayTrade": sum(1 for r in merged if r.get("dayTradePct") is not None),
            "dealerSplit": sum(1 for r in merged if r.get("dealerPropNetYi") is not None),
            "futuresAll": sum(1 for r in merged if r.get("trustTxLongOI") is not None),
        },
    }
    out_js = os.path.join(DATA_DIR, "taiex-daily.js")
    write_atomic(out_js,
                 "window.TAIEX_META=" + json.dumps(meta, ensure_ascii=False) + ";\n"
                 + "window.TAIEX_DATA=" + json.dumps(merged, ensure_ascii=False,
                                                     separators=(",", ":")) + ";\n")

    el = time.time() - t0
    c = meta["coverage"]
    n = len(merged)
    print(f"""
--------------------------------------------------
  Trading days     {n}  ({meta['start']} to {meta['end']})
  Turnover         {c['turnover']}  ({c['turnover']/n*100:.1f}%)
  Foreign net      {c['foreign']}  ({c['foreign']/n*100:.1f}%)
  Margin balance   {c['margin']}  ({c['margin']/n*100:.1f}%)
  Margin ratio     {c['marginRatio']}  (from {MARGIN_RATIO_START})
  Futures net OI   {c['futures']}  (TAIFEX keeps ~{TAIFEX_RETENTION_YEARS} years)
  Close cross-check {n - mismatch}/{n} match
  {_stats['requests']} requests / {_stats['cache_hits']} cache hits / {_stats['refreshed']} stale refreshed / {_stats['retries']} retries
  Elapsed {el/60:.1f} min
  -> {out_json}
  -> {out_js}
--------------------------------------------------""")

    if c["foreign"] < n * 0.9 or c["margin"] < n * 0.9:
        print("WARNING: chip-data coverage below 90%. Re-run to fill the gaps "
              "(cached days will not be refetched).", file=sys.stderr)


if __name__ == "__main__":
    main()
