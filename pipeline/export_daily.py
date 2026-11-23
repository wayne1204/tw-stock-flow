#!/usr/bin/env python3
"""
A JSON summary of the newest trading day, for a daily-briefing app to read.

Reads only what the pipeline has already written (no network):

    web/data/taiex-daily.json    market series (fetch_data.py)
    web/data/screener.js         one row per stock (screener.py)
    web/data/stocks/<code>.js    the watchlist stocks (fetch_stocks.py)

and writes, atomically, into $DAILY_DATA_DIR (a checkout of the private
daily-data repo; scripts/update_data.sh --export commits and pushes it):

    market/<as_of>.json          that session's summary
    market/latest.json           the same, under a fixed name

    python3 pipeline/export_daily.py            # DAILY_DATA_DIR must be set
    python3 pipeline/export_daily.py --out DIR  # or name the directory
    python3 pipeline/export_daily.py --days 7   # backfill the last 7 sessions

Units: TWD for turnover, institutional flows, margin balance and per-stock net
buying (lots x 1000 x that day's close, as screener.html's 金額 unit
estimates it); contracts (口) for futures; lots (張) for per-stock margin
change; days for streaks; percent for *_pct and maintenance_ratio.

--days N rebuilds each of the last N sessions from the stock files cut off at
that date (screener.js only holds the newest one), writes market/<date>.json
for each, and latest.json for the newest.

As on the site, a value that is missing or dirty is null, never 0. Chips come
out hours after the close (institutional ~15:00, margin ~20:45), so a run
before then marks the missing sections null, sets status "partial" and says
why in errors.

Files are rewritten only when something other than generated_at changed, so
re-running on the same data leaves the daily-data repo with nothing to commit.
"""

import argparse
import json
import os
import re
import sys
from datetime import date, datetime, timedelta, timezone

import fetch_data as fd
import fetch_stocks
import screener
import stock_files as files

SCHEMA_VERSION = 1
SOURCE = "tw-stock-flow"
TAIPEI = timezone(timedelta(hours=8))

TAIEX_JSON = os.path.join(fd.DATA_DIR, "taiex-daily.json")
SCREENER_JS = screener.SCREENER_JS
YI = 100_000_000                  # 億 -> TWD

# web/js/detect.js defaults on drawdown.html: 7% threshold, close basis,
# strict recovery (no tolerance).
DD_THRESHOLD = 0.07
DD_MODE = "close"
DD_TOL = 0.0

HIGHLIGHT_N = 5
# screener.html's default filters: stocks only (no 00xx ETFs), 成交值 >= 0.5 億.
MIN_VALUE_YI = 0.5

SCREENER_PREFIX = re.compile(r"^window\.SCREENER=")


# --------------------------------------------------------------------------
# Reading the pipeline's outputs
# --------------------------------------------------------------------------

def load_taiex(path=TAIEX_JSON):
    with open(path, "r", encoding="utf-8") as f:
        rows = json.load(f)
    if not isinstance(rows, list) or not rows:
        raise ValueError(f"{path}: no rows")
    return rows


def load_screener(path=SCREENER_JS):
    """window.SCREENER = {...}; -> the dict with rows as {col: value}, or None."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            text = f.read().strip()
    except OSError:
        return None
    d = json.loads(SCREENER_PREFIX.sub("", text, count=1).rstrip(";"))
    cols = d["cols"]
    d["rows"] = [dict(zip(cols, r)) for r in d["rows"]]
    return d


# --------------------------------------------------------------------------
# Correction detection: a port of web/js/detect.js detectEpisodes()
# --------------------------------------------------------------------------
#
# Only the peak / trough / recovery walk is ported; the per-episode chip
# statistics detect.js also computes are not needed here. Keep the two in
# step: tests/py/export_test.py runs both on the same series and fails on any
# difference.

def detect_episodes(rows, threshold, mode="close", tol=0.0):
    tol = tol if isinstance(tol, (int, float)) and 0 < tol < 0.5 else 0
    hi_key = "high" if mode == "intraday" else "close"
    lo_key = "low" if mode == "intraday" else "close"

    def ep(pi, pv, ti, tv, ri, reason):
        return {"peakDate": rows[pi]["date"], "peakVal": pv, "peakIdx": pi,
                "troughDate": rows[ti]["date"], "troughVal": tv, "troughIdx": ti,
                "recoverIdx": ri, "recoverDate": None if ri is None else rows[ri]["date"],
                "status": "ongoing" if ri is None else "recovered", "endReason": reason}

    out = []
    peak_i, peak_v = -1, float("-inf")
    in_corr, tr_i, tr_v = False, -1, float("inf")
    for i, r in enumerate(rows):
        h, l = r.get(hi_key), r.get(lo_key)
        if h is None or l is None:
            continue
        if peak_i < 0:
            peak_i, peak_v = i, h
        if not in_corr:
            if h >= peak_v:
                peak_v, peak_i = h, i
            if (l - peak_v) / peak_v <= -threshold:
                in_corr, tr_v, tr_i = True, l, i
        else:
            if l < tr_v:
                tr_v, tr_i = l, i
            if h >= peak_v * (1 - tol):
                out.append(ep(peak_i, peak_v, tr_i, tr_v, i, "newhigh" if h >= peak_v else "tolerance"))
                in_corr = False
                peak_v, peak_i = h, i
    if in_corr:
        out.append(ep(peak_i, peak_v, tr_i, tr_v, None, "ongoing"))
    return out


def drawdown(rows):
    """
    Where the index stands against its peak on the newest session.

    In a correction (an episode still ongoing) peak and trough are that
    episode's. Otherwise peak is the running high and trough the lowest
    close since it. days counts sessions from the peak to as_of.
    """
    idx = [i for i, r in enumerate(rows) if r.get("close") is not None]
    if not idx:
        return None
    last = idx[-1]
    eps = detect_episodes(rows, DD_THRESHOLD, DD_MODE, DD_TOL)
    if eps and eps[-1]["status"] == "ongoing":
        e = eps[-1]
        pi, pv, tv = e["peakIdx"], e["peakVal"], e["troughVal"]
        in_corr = True
    else:
        # The running peak detect.js would measure the next decline from:
        # after a strict recovery it is simply the highest close so far.
        start = eps[-1]["recoverIdx"] if eps else idx[0]
        pi = max((i for i in idx if i >= start), key=lambda i: (rows[i]["close"], i))
        pv = rows[pi]["close"]
        tv = min(rows[i]["close"] for i in idx if i >= pi)
        in_corr = False
    close = rows[last]["close"]
    return {"in_correction": in_corr, "peak_date": rows[pi]["date"], "peak": pv, "trough": tv,
            "from_peak_pct": round((close - pv) / pv * 100, 2), "days": last - pi}


# --------------------------------------------------------------------------
# Sections
# --------------------------------------------------------------------------

def _twd(yi):
    return None if yi is None else int(round(yi * YI))


def _amt(lots, close):
    """Lots -> TWD at `close`: screener.html's 金額 estimate."""
    return None if lots is None or close is None else int(round(lots * 1000 * close))


def _diff(a, b):
    return None if a is None or b is None else a - b


def market_sections(rows, errors):
    """taiex, institutional, margin and futures for the newest session."""
    cur = rows[-1]
    prev = rows[-2] if len(rows) > 1 else {}
    as_of = cur["date"]

    close, pclose = cur.get("close"), prev.get("close")
    chg = _diff(close, pclose)
    taiex = {"close": close,
             "change": None if chg is None else round(chg, 2),
             "change_pct": None if chg is None or not pclose else round(chg / pclose * 100, 2),
             "turnover_twd": _twd(cur.get("turnoverYi"))}
    if taiex["turnover_twd"] is None:
        errors.append(f"taiex: turnover not yet published for {as_of}")

    desks = {"foreign": cur.get("foreignNetYi"), "trust": cur.get("trustNetYi"),
             "dealer": cur.get("dealerNetYi")}
    inst = {k: _twd(v) for k, v in desks.items()}
    # A partial sum would read as a real total, so any missing desk voids it.
    inst["total"] = None if None in inst.values() else sum(inst.values())
    if inst["total"] is None:
        errors.append(f"institutional: not yet published for {as_of} (TWSE posts it around 15:00)")

    bal, pbal = _twd(cur.get("marginBalanceYi")), _twd(prev.get("marginBalanceYi"))
    margin = {"balance": bal, "change": _diff(bal, pbal), "maintenance_ratio": cur.get("marginRatio")}
    if bal is None:
        errors.append(f"margin: not yet published for {as_of} (TWSE posts it around 20:45)")
    elif margin["maintenance_ratio"] is None:
        errors.append(f"margin: maintenance ratio missing for {as_of}")

    oi, poi = cur.get("foreignTxNetOI"), prev.get("foreignTxNetOI")
    futures = {"foreign_net_oi": oi, "change": _diff(oi, poi)}
    if oi is None:
        errors.append(f"futures: foreign net open interest missing for {as_of}")

    return {"taiex": taiex, "institutional": inst, "margin": margin, "futures": futures}


def watchlist(codes, as_of, errors, load=files.load_previous):
    """One entry per watchlist code, numbers as screener.py computes them."""
    out, missing = [], {}
    for code in codes:
        s = load(code)
        row = screener.summarize(s) if s.get("daily") else None
        entry = {"symbol": code, "name": s.get("name"), "close": None, "change_pct": None,
                 "foreign_net": None, "trust_net": None, "foreign_streak": None,
                 "margin_change": None}
        if row is None:
            errors.append(f"watchlist {code}: no stock file")
        elif s["daily"][-1]["date"] != as_of:
            errors.append(f"watchlist {code}: no session on {as_of} (last {s['daily'][-1]['date']})")
        else:
            entry.update(close=row["close"], change_pct=row["chgPct"],
                         foreign_net=_amt(row["f1"], row["close"]),
                         trust_net=_amt(row["t1"], row["close"]),
                         margin_change=row["m1"])
            # screener.streak() stops at a missing day and reports 0; here a
            # day without the figure has no streak to report.
            entry["foreign_streak"] = row["fStreak"] if row["f1"] is not None else None
            for k in ("foreign_net", "trust_net", "margin_change"):
                if entry[k] is None:
                    missing.setdefault(k, []).append(code)
        out.append(entry)
    # One note per field, not one per stock: before ~20:45 every stock lacks margin.
    for k, cs in missing.items():
        errors.append(f"watchlist: {k} not yet published for {', '.join(cs)}")
    return out


def _rank(rows, key, tie=None):
    """screener.html's buy presets: positive values, largest first, then tie, then code."""
    keep = [r for r in rows if r.get(key) is not None and r[key] > 0]
    keep.sort(key=lambda r: r["code"])
    keep.sort(key=lambda r: (r[key], (r.get(tie) or 0) if tie else 0), reverse=True)
    return [{"symbol": r["code"], "name": r["name"], "value": r[key]} for r in keep[:HIGHLIGHT_N]]


def screener_highlights(sc, as_of, errors):
    """
    Top 5 by foreign buy streak (days), trust buy streak (days) and 5-day
    主力 net buy (TWD), over screener.html's default universe.
    """
    if sc is None:
        errors.append("screener: web/data/screener.js not found")
        return None
    if sc.get("date") != as_of:
        errors.append(f"screener: built for {sc.get('date')}, not {as_of}")
        return None
    universe = [dict(r, mf5Twd=_amt(r.get("mf5"), r.get("close"))) for r in sc["rows"]
                if not r["code"].startswith("00")
                and r.get("close") is not None and r.get("volume") is not None
                and r["close"] * r["volume"] / 1e5 >= MIN_VALUE_YI]
    out = {}
    # A streak is only today's when today's figure is in.
    for name, key, today, tie in (("foreign_buy_streak", "fStreak", "f1", "f5"),
                                  ("trust_buy_streak", "tStreak", "t1", "t5"),
                                  ("main_force_5d", "mf5Twd", "mf1", None)):
        rows = [r for r in universe if r.get(today) is not None]
        if not rows:
            errors.append(f"screener: {name} not yet published for {as_of}")
            out[name] = None
        else:
            out[name] = _rank(rows, key, tie)
    # daily-data's schema nulls the block, not one list: a missing list is not
    # an empty one, and errors already names which list it was.
    return None if None in out.values() else out


# --------------------------------------------------------------------------
# Envelope and output
# --------------------------------------------------------------------------

# --------------------------------------------------------------------------
# Past sessions (--days)
# --------------------------------------------------------------------------

def cut_at(s, d):
    """Stock dict `s` as it stood after session `d`: later rows and events dropped."""
    if not s:
        return s
    keep = lambda xs: [x for x in xs or [] if x.get("date") and x["date"] <= d]  # noqa: E731
    return dict(s, daily=keep(s.get("daily")), adjustments=keep(s.get("adjustments")),
                holders=keep(s.get("holders")))


def screeners_for(dates, codes=None, load=files.load_previous):
    """{date: screener dict} for each date, rebuilt from the stock files as screener.py would."""
    out = {d: {"date": d, "rows": []} for d in dates}
    for code in (files.built_codes() if codes is None else codes):
        s = load(code)
        for d in dates:
            t = cut_at(s, d)
            if t and t["daily"] and t["daily"][-1]["date"] == d:
                out[d]["rows"].append(screener.summarize(t))
    return out


def build(rows, sc, codes, now=None, load=files.load_previous):
    now = now or datetime.now(TAIPEI)
    as_of = rows[-1]["date"]
    errors = []
    data = market_sections(rows, errors)
    data["drawdown"] = drawdown(rows)
    data["watchlist"] = watchlist(codes, as_of, errors, load=load)
    data["screener_highlights"] = screener_highlights(sc, as_of, errors)
    data["staleness_days"] = (now.date() - date.fromisoformat(as_of)).days
    return {"schema_version": SCHEMA_VERSION, "source": SOURCE,
            "generated_at": now.isoformat(timespec="seconds"), "as_of": as_of,
            "status": "partial" if errors else "ok", "errors": errors, "data": data}


def _same(path, doc):
    """True when `path` already holds `doc` apart from generated_at."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            old = json.load(f)
    except (OSError, ValueError):
        return False
    strip = lambda d: {k: v for k, v in d.items() if k != "generated_at"}  # noqa: E731
    return isinstance(old, dict) and strip(old) == strip(doc)


def write(doc, out_dir, latest=True):
    """market/<as_of>.json (and market/latest.json); returns the paths rewritten."""
    mdir = os.path.join(out_dir, "market")
    os.makedirs(mdir, exist_ok=True)
    text = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
    wrote = []
    for name in [f"{doc['as_of']}.json"] + (["latest.json"] if latest else []):
        p = os.path.join(mdir, name)
        if not _same(p, doc):
            fd.write_atomic(p, text)
            wrote.append(p)
    return wrote


def _report(doc, wrote):
    print(f"  export: {doc['as_of']} {doc['status']}"
          + (f" ({len(doc['errors'])} note(s))" if doc["errors"] else "")
          + (f", wrote {len(wrote)} file(s)" if wrote else ", unchanged"))
    for e in doc["errors"]:
        print(f"    - {e}")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--out", default=os.environ.get("DAILY_DATA_DIR"),
                    help="output directory (default: $DAILY_DATA_DIR)")
    ap.add_argument("--days", type=int, default=0, metavar="N",
                    help="also rebuild the N-1 sessions before the newest (backfill)")
    args = ap.parse_args(argv)
    if not args.out:
        raise SystemExit("ERROR: set DAILY_DATA_DIR (or pass --out)")
    if not os.path.isdir(args.out):
        raise SystemExit(f"ERROR: {args.out} is not a directory")

    rows, codes = load_taiex(), fetch_stocks.read_watchlist()
    if args.days <= 1:
        doc = build(rows, load_screener(), codes)
        _report(doc, write(doc, args.out))
        return 0

    ends = list(range(len(rows)))[-args.days:]
    scs = screeners_for([rows[i]["date"] for i in ends])
    for i in ends:
        d = rows[i]["date"]
        doc = build(rows[:i + 1], scs[d], codes, load=lambda c, d=d: cut_at(files.load_previous(c), d))
        _report(doc, write(doc, args.out, latest=i == len(rows) - 1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
