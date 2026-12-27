#!/usr/bin/env python3
"""
One row per stock for screener.html: the newest session's chips, plus the
short windows a ranking needs (5 / 20 day sums, buy and sell streaks).

The page cannot load 2,300 per-stock files to rank them, so this boils each
one down to a row. fetch_stocks.py feeds it during a whole-market build and
after --margin-only; run directly, it rebuilds from the stock files on disk:

    python3 pipeline/screener.py     ->  web/data/screener.js  (window.SCREENER)

Only stocks whose series reaches the newest session are listed: a ranking of
"today" must not mix in a halted or delisted stock's last day.

Lots and prices before a split or capital reduction are rescaled to today's
terms, as web/js/backtest.js restore() does, so a window that straddles one
is not a cliff.
"""

import json
import os
import time
from datetime import datetime

import disposal
import exchange_tables as tables
import fetch_data as fd
import stock_files as files

SCREENER_JS = os.path.join(fd.DATA_DIR, "screener.js")

# Row layout. Flows and margin are lots (張); *Pct are percent; *Streak is the
# run of sessions ending today with a net buy (+n) or net sell (-n).
COLS = [
    "code", "name", "otc", "tracked",
    "close", "chgPct", "volume", "avgVol20", "ret5", "ret20", "ma20Pct",
    "f1", "f5", "f20", "fStreak",           # foreign
    "t1", "t5", "t20", "tStreak",           # investment trust
    "d1", "d5",                             # dealers
    "m1", "m5", "mBal", "mChg5Pct", "mRatio",   # margin: change, balance, maintenance ratio
    "mf1", "mf5",                           # main force (tracked stocks only)
    "hDate", "hChgPct", "big400Pct", "big400Chg", "totalLots",   # weekly TDCC shareholders
    "cap",                                  # market cap, 億
    "pe", "pb", "yield",                    # valuation (PE, PB, dividend yield %)
    "notice", "punish", "punishEnd",        # latest-session notice count, active disposition interval & end
    "dp1", "dh1",                           # dealer prop / hedge (lots)
    "sBal", "sQuota", "mQuota",             # short balance, short quota, margin quota (lots)
    "shortMarginRatio", "marginUtilPct",    # 券資比 %, 融資使用率 %
    "sblBal", "sblSell",                    # securities lending short-sale balance & daily sell (lots)
    "dayTradePct", "fHoldPct",              # day-trade %, foreign shareholding %
    "sector", "ampPct", "turnoverRate", "newHigh",  # official sector, amplitude %, turnover %, 250/60/20d high
    "fullDelivery", "warnDispose", "disposeTriggers", "punishDaysLeft", "hasNextPunish",  # disposal forecast & full-delivery
]

PRICE = ("open", "high", "low", "close")
LOT_FIELDS = ("volume", "foreign", "trust", "dealer", "mainForce", "marginBalance", "marginChange")

# Sessions of history a row's windows read back; a stock with fewer still gets a
# row, with the windows it cannot fill left empty. Streaks read all of it.
TAIL = 61
MIN_AVG_VOL_DAYS = 10


def restored_tail(s, n=TAIL):
    """
    The last n daily rows, prices rescaled across splits, capital reductions
    and ex-dividends/ex-rights, and lot fields rescaled across splits and
    capital reductions (dividends do not alter traded lot counts).
    """
    adjs = s.get("adjustments") or []
    divs = s.get("dividends") or []
    out = []
    for r in (s.get("daily") or [])[-n:]:
        fp = 1.0
        fl = 1.0
        for e in adjs:
            if r["date"] < e["date"]:
                fp *= e["ratio"]
                fl *= e.get("sharesRatio", e["ratio"])
        for e in divs:
            if r["date"] < e["date"]:
                fp *= e["ratio"]
        if fp != 1.0 or fl != 1.0:
            r = dict(r)
            if fp != 1.0:
                for k in PRICE:
                    if r.get(k) is not None:
                        r[k] = r[k] / fp
            if fl != 1.0:
                for k in LOT_FIELDS:
                    if r.get(k) is not None:
                        r[k] = r[k] * fl
        out.append(r)
    return out


def _sum(rows, key):
    """Sum of the values present, or None when the window has none (a gap is not 0)."""
    xs = [r[key] for r in rows if r.get(key) is not None]
    return sum(xs) if xs else None


def streak(rows, key):
    """+n for n sessions of net buying up to the last, -n for selling, 0 otherwise."""
    n = 0
    for r in reversed(rows):
        v = r.get(key)
        if not v:
            break
        if n and (v > 0) != (n > 0):
            break
        n += 1 if v > 0 else -1
    return n


def _pct(a, b):
    return round((a / b - 1) * 100, 2) if a is not None and b else None


def _r(v, d=2):
    if v is None:
        return None
    return round(v, d) if d else int(round(v))


def _new_high_window(rows):
    """
    Return 250, 60, 20, or None when the latest restored session clears the
    prior (win - 1) sessions' restored peak (using high if present, else close).
    """
    if not rows:
        return None
    last = rows[-1]
    close = last.get("close")
    if close is None or close <= 0:
        return None
    today_hi = last.get("high") if last.get("high") is not None else close
    for win in (250, 60, 20):
        if len(rows) < win:
            continue
        priors = [
            (r.get("high") if r.get("high") is not None else r.get("close"))
            for r in rows[-win:-1]
        ]
        valid = [p for p in priors if p is not None]
        if len(valid) < max(1, (win - 1) * 4 // 5):
            continue
        if today_hi > max(valid) + 1e-6:
            return win
    return None


def summarize(s, calendar=None, sector_map=None, altered_codes=None):
    """One stock dict (as stock_files writes it) -> {col: value}, or None with no sessions."""
    rows_long = restored_tail(s, 251)
    if not rows_long:
        return None
    rows = rows_long[-TAIL:]
    last = rows[-1]
    close = last.get("close")
    back = lambda n: rows[-1 - n].get("close") if len(rows) > n else None  # noqa: E731

    prior = [r["volume"] for r in rows[-21:-1] if r.get("volume") is not None]
    avg_vol = sum(prior) / len(prior) if len(prior) >= MIN_AVG_VOL_DAYS else None
    closes20 = [r.get("close") for r in rows[-20:]]
    ma20 = sum(closes20) / 20 if len(closes20) == 20 and None not in closes20 else None

    bal = last.get("marginBalance")
    bal5 = rows[-6].get("marginBalance") if len(rows) > 5 else None
    m_quota = last.get("marginQuota")
    s_bal = last.get("shortBalance")
    s_quota = last.get("shortQuota")

    holders = s.get("holders") or []
    h1 = holders[-1] if holders else {}
    h0 = holders[-2] if len(holders) > 1 else {}
    big = h1.get("big400Pct")

    last_date = last.get("date") or ""
    notice_rec = next((n for n in reversed(s.get("notices") or []) if n.get("date") == last_date), None)
    notice_cnt = (notice_rec.get("count") or 1) if notice_rec else None
    punishes = s.get("punishes") or []
    p_st = disposal.punish_status(punishes, last_date)
    # 0 marks an active/announced disposition whose matching interval was not parsed;
    # None means no disposition.
    punish_iv = (p_st["punishInterval"] or 0) if p_st else None
    punish_end = p_st["punishEnd"] if p_st else None
    punish_days_left = p_st["punishDaysLeft"] if (p_st and p_st["active"]) else None

    if calendar is None and last_date == s.get("end") and isinstance(s.get("disposalForecast"), dict):
        fc = s["disposalForecast"]
        triggers = fc.get("triggers") if fc.get("triggers") is not None else fc.get("triggersTomorrow") or []
    else:
        cal = calendar if calendar is not None else [r["date"] for r in (s.get("daily") or []) if r.get("date")]
        fc = disposal.attention_forecast(s.get("notices") or [], punishes, cal, last_date)
        triggers = fc["triggersTomorrow"]
    warn_dispose = 1 if fc.get("warnTomorrow") else 0
    dispose_triggers = ",".join(triggers) if triggers else None
    active_p_rec = p_st["record"] if (p_st and p_st["active"]) else None
    is_fd = bool(
        last.get("fullDelivery")
        or (last_date == s.get("end") and s.get("fullDelivery"))
        or disposal.is_full_delivery(s["code"], active_p_rec, altered_codes if last_date == s.get("end") else None)
    )

    prev_close = back(1)
    high, low = last.get("high"), last.get("low")
    amp_pct = (
        round((high - low) / prev_close * 100, 2)
        if (high is not None and low is not None and prev_close is not None and prev_close > 0)
        else None
    )
    total_lots = files.latest_lots(s)
    vol = last.get("volume")
    turnover_rate = (
        round(vol / total_lots * 100, 2)
        if (vol is not None and total_lots is not None and total_lots > 0)
        else None
    )
    short_margin_ratio = (
        round(s_bal / bal * 100, 2)
        if (bal is not None and bal > 0 and s_bal is not None)
        else None
    )
    margin_util_pct = (
        round(bal / m_quota * 100, 2)
        if (m_quota is not None and m_quota > 0 and bal is not None)
        else None
    )
    sector = s.get("sector") if s.get("sector") is not None else tables.sector_for(s["code"], sector_map)

    return {
        "code": s["code"], "name": s.get("name") or s["code"],
        "otc": 1 if s.get("exchange") == "TPEx" else 0, "tracked": 1 if s.get("tracked") else 0,
        "close": _r(close), "chgPct": _pct(close, prev_close),
        "volume": _r(vol, 0), "avgVol20": _r(avg_vol, 0),
        "ret5": _pct(close, back(5)), "ret20": _pct(close, back(20)),
        "ma20Pct": _pct(close, ma20),
        "f1": _r(last.get("foreign"), 0), "f5": _r(_sum(rows[-5:], "foreign"), 0),
        "f20": _r(_sum(rows[-20:], "foreign"), 0), "fStreak": streak(s["daily"], "foreign"),
        "t1": _r(last.get("trust"), 0), "t5": _r(_sum(rows[-5:], "trust"), 0),
        "t20": _r(_sum(rows[-20:], "trust"), 0), "tStreak": streak(s["daily"], "trust"),
        "d1": _r(last.get("dealer"), 0), "d5": _r(_sum(rows[-5:], "dealer"), 0),
        "m1": _r(last.get("marginChange"), 0), "m5": _r(_sum(rows[-5:], "marginChange"), 0),
        "mBal": _r(bal, 0), "mChg5Pct": _pct(bal, bal5) if bal is not None else None,
        "mRatio": last.get("marginRatio"),
        "mf1": _r(last.get("mainForce"), 0), "mf5": _r(_sum(rows[-5:], "mainForce"), 0),
        "hDate": h1.get("date"),
        "hChgPct": _pct(h1.get("holders"), h0.get("holders")),
        "big400Pct": big,
        "big400Chg": _r(big - h0["big400Pct"]) if big is not None and h0.get("big400Pct") is not None else None,
        "totalLots": _r(total_lots, 0),
        "cap": files.market_cap(s),
        "pe": _r(last.get("pe")),
        "pb": _r(last.get("pb")),
        "yield": _r(last.get("yield")),
        "notice": notice_cnt,
        "punish": punish_iv,
        "punishEnd": punish_end,
        "dp1": _r(last.get("dealerProp"), 0),
        "dh1": _r(last.get("dealerHedge"), 0),
        "sBal": _r(s_bal, 0),
        "sQuota": _r(s_quota, 0),
        "mQuota": _r(m_quota, 0),
        "shortMarginRatio": short_margin_ratio,
        "marginUtilPct": margin_util_pct,
        "sblBal": _r(last.get("sblShortBalance"), 0),
        "sblSell": _r(last.get("sblShortSell"), 0),
        "dayTradePct": _r(last.get("dayTradePct")),
        "fHoldPct": _r(last.get("foreignHoldPct")),
        "sector": sector,
        "ampPct": amp_pct,
        "turnoverRate": turnover_rate,
        "newHigh": _new_high_window(rows_long),
        "fullDelivery": 1 if is_fd else 0,
        "warnDispose": warn_dispose,
        "disposeTriggers": dispose_triggers,
        "punishDaysLeft": punish_days_left,
        "hasNextPunish": 1 if (p_st and p_st.get("hasNextPunish")) else 0,
    }


class Screener:
    """Collects a row per stock, fed one stock at a time, then writes the newest session's."""

    def __init__(self, calendar=None, sector_map=None, altered_codes=None):
        self.rows = []          # (end date, row dict)
        self.calendar = calendar
        self.sector_map = sector_map
        self.altered_codes = altered_codes

    def add(self, s):
        row = summarize(s, calendar=self.calendar, sector_map=self.sector_map,
                        altered_codes=self.altered_codes)
        if row:
            self.rows.append((s["daily"][-1]["date"], row))

    def write(self, path=None):
        """window.SCREENER = {generatedAt, date, cols, rows: [[...], ...]} sorted by code."""
        path = path or SCREENER_JS
        latest = max((d for d, _ in self.rows), default=None)
        rows = sorted((r for d, r in self.rows if d == latest), key=lambda r: r["code"])
        out = {"generatedAt": datetime.now().isoformat(timespec="seconds"), "date": latest,
               "cols": COLS, "rows": [[r[c] for c in COLS] for r in rows]}
        fd.write_atomic(path, "window.SCREENER=" + json.dumps(
            out, ensure_ascii=False, separators=(",", ":")) + ";\n")
        return out


def line(out):
    return (f"  {os.path.basename(SCREENER_JS)}: {len(out['rows'])} stock(s) as of {out['date']}"
            if out["rows"] else f"  {os.path.basename(SCREENER_JS)}: no stocks")


def main():
    if not os.path.isdir(files.OUT_DIR) or not files.built_codes():
        raise SystemExit("ERROR: no built stocks; run pipeline/fetch_stocks.py first.")
    t0 = time.time()
    sector_map = tables.fetch_sector_map(rebuild_only=True)
    altered_codes = tables.fetch_altered_snapshot(rebuild_only=True)
    sc = Screener(sector_map=sector_map, altered_codes=altered_codes)
    for code in files.built_codes():
        s = files.load_previous(code)
        if s.get("daily"):
            sc.add(s)
    print(line(sc.write()) + f" · {time.time() - t0:.0f} s")


if __name__ == "__main__":
    main()
