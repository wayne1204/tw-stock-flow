#!/usr/bin/env python3
"""
The files fetch_stocks.py writes for the pages, and reading them back:

  web/data/stocks/<code>.js          one stock, as window.STOCK_DATA[code]
  web/data/stocks/brokers/<code>.js  a tracked stock's per-day broker tables
                                     (window.STOCK_BROKERS[code]), loaded on demand
  web/data/stocks/index.js           window.STOCK_LIST: every built stock
  web/data/margin-call.js            window.MARGIN_CALL: stocks under the call line

All are <script>-loadable assignments, so the pages work over file://. Every
write is atomic (fetch_data.write_atomic).
"""

import json
import os
import re
from datetime import date, datetime

import fetch_data as fd

OUT_DIR = os.path.join(fd.DATA_DIR, "stocks")

# Uniform daily row key order for TWPack.packRows (every row in daily[]
# must share the exact same Object.keys signature).
DAILY_KEYS = (
    "date", "open", "high", "low", "close", "volume",
    "foreign", "trust", "dealer", "dealerProp", "dealerHedge",
    "marginBalance", "marginChange", "marginRatio", "marginQuota",
    "shortBalance", "shortChange", "shortQuota",
    "sblShortBalance", "sblShortSell",
    "dayTradeLots", "dayTradePct",
    "foreignHoldPct", "fullDelivery",
    "mainForce", "pe", "pb", "yield",
)

# Header keys serialized ahead of `daily` so stock_end()'s 600-byte scan
# always finds `"end":"YYYY-MM-DD"`.
_HEADER_ORDER = (
    "code", "name", "tracked", "exchange", "delisted",
    "generatedAt", "start", "end",
    "marginBefore", "sector", "fullDelivery", "disposalForecast",
)


def normalize_daily_rows(daily):
    """Return `daily` with identical DAILY_KEYS on every row (missing -> None)."""
    if not daily:
        return []
    return [{k: r.get(k) for k in DAILY_KEYS} for r in daily]


# Brokers call margin below this maintenance ratio (%); the home page counts
# the stocks under it, written to MARGIN_CALL_JS.
MARGIN_CALL = 130
MARGIN_CALL_JS = os.path.join(fd.DATA_DIR, "margin-call.js")

# Sessions a stock may miss, up to the newest one, before it counts as no
# longer listed (see is_delisted). Sessions, not days: a long holiday is none.
DELISTED_AFTER_SESSIONS = 6

# TDCC shows a split's new share count days to weeks after trading resumes
# (seen up to 65 days): a snapshot this close after one is on neither basis.
# Same window as pipeline/conditions.js ADJ_WINDOW.
ADJ_WINDOW = (-10, 70)


def is_delisted(calendar, last_day):
    """True once a code's newest quote is more than DELISTED_AFTER_SESSIONS sessions old."""
    return bool(last_day) and sum(d > last_day for d in calendar[-DELISTED_AFTER_SESSIONS - 1:]) > DELISTED_AFTER_SESSIONS


def snapshot_lots(h):
    """Shares outstanding (lots) in one TDCC row: the exact total, else holders × average."""
    if h.get("lots"):
        return h["lots"]
    if h.get("holders") and h.get("avgLots"):
        return h["holders"] * h["avgLots"]
    return None


def share_events(s):
    """Events that change the issued share count (splits, capital reductions, stock dividends)."""
    out = []
    for e in s.get("adjustments") or []:
        r = e.get("sharesRatio", e.get("ratio", 1.0))
        if r:
            out.append((e["date"], r))
    for e in s.get("dividends") or []:
        r = e.get("sharesRatio")
        if r and r != 1:
            out.append((e["date"], r))
        elif "權" in str(e.get("kind") or ""):
            # Ex-rights without a fetched sharesRatio still changes the share
            # base in TDCC snapshots (triggers ADJ_WINDOW skip without scaling).
            out.append((e["date"], 1.0))
    return out


def latest_lots(s):
    """
    The newest usable shares-outstanding figure (lots), on today's basis:
    a snapshot from before a split, capital reduction or stock dividend is
    rescaled to today's share count; one inside the TDCC lag window is skipped.
    Cash dividends do not change the share count and are ignored here.
    """
    events = share_events(s)
    for h in reversed(s.get("holders") or []):
        lots = snapshot_lots(h)
        if not lots:
            continue
        t = date.fromisoformat(h["date"])
        if any(ADJ_WINDOW[0] <= (t - date.fromisoformat(d)).days <= ADJ_WINDOW[1] for d, _ in events):
            continue
        for d, r in events:
            if h["date"] < d:
                lots *= r
        return lots
    return None


def market_cap(s):
    """Market capitalisation in 億 (NT$100M) at the newest close, or None."""
    daily = s.get("daily") or []
    close = daily[-1].get("close") if daily else None
    lots = latest_lots(s)
    return round(close * lots * 1000 / 1e8, 2) if close and lots else None


JS_PREFIX = re.compile(r'^\(window\.STOCK_DATA=window\.STOCK_DATA\|\|\{\}\)\["[^"]*"\]=')


def load_previous(code):
    """The last output for `code` (its .js file), or {}."""
    try:
        with open(os.path.join(OUT_DIR, f"{code}.js"), "r", encoding="utf-8") as f:
            text = f.read().strip()
        prev = json.loads(JS_PREFIX.sub("", text).rstrip(";"))
        return prev if isinstance(prev, dict) else {}
    except (OSError, ValueError):
        return {}


def broker_path(code):
    return os.path.join(OUT_DIR, "brokers", f"{code}.js")


def write_stock(s):
    """
    <code>.js is what the page needs to draw a stock. The per-day broker
    tables are two thirds of a tracked stock's bytes and are read one day at a
    time, so they go to brokers/<code>.js (window.STOCK_BROKERS[code]), which
    the page loads only for a stock that has them (`hasBrokerDaily`).

    A dict without "brokerDaily" (margin_only patching a built file) leaves
    the broker file as it is.
    """
    os.makedirs(OUT_DIR, exist_ok=True)
    code = json.dumps(s["code"])
    body = {}
    for k in _HEADER_ORDER:
        if k in s:
            body[k] = s[k]
    for k, v in s.items():
        if k != "brokerDaily" and k not in body:
            body[k] = v
    if "brokerDaily" in s:
        bp = broker_path(s["code"])
        body["hasBrokerDaily"] = bool(s["brokerDaily"])
        if s["brokerDaily"]:
            os.makedirs(os.path.dirname(bp), exist_ok=True)
            fd.write_atomic(bp, "(window.STOCK_BROKERS=window.STOCK_BROKERS||{})[" + code + "]="
                            + json.dumps(s["brokerDaily"], ensure_ascii=False,
                                         separators=(",", ":")) + ";\n")
        elif os.path.exists(bp):
            os.remove(bp)
    fd.write_atomic(os.path.join(OUT_DIR, f"{s['code']}.js"),
                    "(window.STOCK_DATA=window.STOCK_DATA||{})[" + code + "]="
                    + json.dumps(body, ensure_ascii=False, separators=(",", ":")) + ";\n")


def built_codes():
    """Every code with an output file, sorted."""
    return sorted(f[:-3] for f in os.listdir(OUT_DIR) if f.endswith(".js") and f != "index.js")


END_RE = re.compile(r'"end":"(\d{4}-\d{2}-\d{2})"')


def stock_end(code):
    """
    A built stock's last session, without parsing the whole file: `end` sits
    in the header fields ahead of the daily rows. None when there is no file.
    """
    try:
        with open(os.path.join(OUT_DIR, f"{code}.js"), "r", encoding="utf-8") as f:
            m = END_RE.search(f.read(600))
    except OSError:
        return None
    if m:
        return m.group(1)
    daily = load_previous(code).get("daily") or []
    return daily[-1]["date"] if daily else None


class MarginCallTally:
    """
    Per session: how many built stocks have an estimated maintenance ratio,
    and how many of those are under MARGIN_CALL. Fed one stock at a time, so a
    full build never holds every stock in memory.
    """

    def __init__(self):
        self.days = {}

    def add(self, s):
        for r in s.get("daily") or []:
            v = r.get("marginRatio")
            if v is None:
                continue
            t = self.days.setdefault(r["date"], [0, 0])
            t[1] += 1
            if v < MARGIN_CALL:
                t[0] += 1

    def write(self, path=None):
        """window.MARGIN_CALL = {threshold, days: [[date, below, withRatio], ...]}."""
        path = path or MARGIN_CALL_JS
        out = {"generatedAt": datetime.now().isoformat(timespec="seconds"),
               "threshold": MARGIN_CALL,
               "days": [[d, *self.days[d]] for d in sorted(self.days)]}
        fd.write_atomic(path, "window.MARGIN_CALL=" + json.dumps(
            out, ensure_ascii=False, separators=(",", ":")) + ";\n")
        return out


def margin_call_line(mc):
    if not mc["days"]:
        return f"  {os.path.basename(MARGIN_CALL_JS)}: no session with a ratio yet"
    d, below, n = mc["days"][-1]
    return (f"  {os.path.basename(MARGIN_CALL_JS)}: {d} {below} of {n} stock(s) "
            f"under {MARGIN_CALL}%")


def write_index(watchlist, tracked=None):
    """
    The page's stock picker: every stock with an output file, watchlist first
    (in list order, the first being the page's default), then by code.

    fetch_stocks.py builds every stock that ever traded, so delisted ones stay
    in backtests (no survivorship bias). Those are flagged, so the UI marks
    them as stopped and the backtest settles open positions at their final
    close: by the `delisted` flag build_stock wrote, or, for a file from
    before it did, by the sessions the other files show since it stopped.
    """
    tracked = set(watchlist) if tracked is None else set(tracked)
    built = built_codes()
    order = [c for c in watchlist if c in built] + [c for c in built if c not in watchlist]
    entries = []
    flags, sessions = {}, set()
    for code in order:
        s = load_previous(code)
        if s:
            entries.append({"code": code, "name": s.get("name"), "end": s.get("end"),
                            "tracked": code in tracked,
                            "exchange": s.get("exchange", "TWSE"),
                            "cap": market_cap(s)})
            flags[code] = s.get("delisted")
            sessions.update(r["date"] for r in (s.get("daily") or [])[-DELISTED_AFTER_SESSIONS - 1:])
    calendar = sorted(sessions)
    for e in entries:
        flag = flags[e["code"]]
        if flag if isinstance(flag, bool) else is_delisted(calendar, e["end"]):
            e["delisted"] = True
    fd.write_atomic(os.path.join(OUT_DIR, "index.js"),
                    "window.STOCK_LIST=" + json.dumps(entries, ensure_ascii=False,
                                                      separators=(",", ":")) + ";\n")
    return entries
