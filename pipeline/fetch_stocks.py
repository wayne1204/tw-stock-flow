#!/usr/bin/env python3
"""
Single-stock monitor - data fetcher

Builds a daily series for EVERY listed (TWSE) and OTC (TPEx) stock and ETF
(about 2,200), plus richer broker data for the stocks on the watchlist
(stocks.txt):

  Every stock                  TWSE (上市)          TPEx (上櫃)       per
  1. Daily OHLC + volume       MI_INDEX             afterTrading/otc  day, whole market
  2. Institutional net         T86                  insti/dailyTrade  day, whole market
  3. Margin balance / change   MI_MARGN ALL         margin/balance    day, whole market
     (+ estimated maintenance ratio, fetch_data.MarginBook)
  4. Valuation (PE/PB/yield)   BWIBBU_d             peQryDate         day, 2-thread TWSE+TPEx
  5. Notice / disposition      announcement/notice  bulletin/attention month, 2-thread TWSE+TPEx
                               announcement/punish  bulletin/disposal
  6. Shareholder distribution  TDCC Open Data CSV (both markets)      week, whole market

  Tracked stocks only (one request per stock per session - too many for all)
  7. Main-force net + brokers  fubon-ebrokerdj (DJ)     (daily tables, 5/20-day windows)

Tracked = config/stocks.txt (the watchlist) + config/top450.txt (the top 450 stocks by
trading value, written by --refresh-top) + --stocks. Day tables are fetched for
the last --broker-months (default 12); older days are served from the cache only.

The whole-market queries cost six requests a day (three per exchange) however
many stocks are built; they are cached slimmed down to the columns read back. The trading
calendar comes from the TAIEX months fetch_data.py already caches. Shareholder
distribution comes from TDCC's official weekly Open Data CSV (one whole-market
download per week, cached incrementally under raw/TDCC/), so a normal nightly
run is six exchange requests plus the watchlist's broker pages, and Saturday's
weekly shareholder refresh adds just one CSV download.

Outputs:
  web/data/stocks/<code>.js  one stock, as window.STOCK_DATA[code] (works over file://)
  web/data/stocks/brokers/<code>.js  a tracked stock's per-day broker tables
                             (window.STOCK_BROKERS[code]), loaded on demand
  web/data/stocks/index.js   window.STOCK_LIST: every built stock, watchlist first

Usage:
  python3 pipeline/fetch_stocks.py                     # whole market + watchlist extras
  python3 pipeline/fetch_stocks.py --watchlist-only    # just config/stocks.txt (fast)
  python3 pipeline/fetch_stocks.py --stocks 2327,2330  # just these, with broker data
  python3 pipeline/fetch_stocks.py --start 2024-01     # narrower history (default 2017-01)
  python3 pipeline/fetch_stocks.py --refresh-top       # re-rank config/top450.txt, then fetch
  python3 pipeline/fetch_stocks.py --rebuild           # no requests; cache only
  python3 pipeline/fetch_stocks.py --margin-only       # newest session's margin only (~1 min)

This file is the build and the command line. The pieces it drives:
  exchange_tables.py  the whole-market TWSE / TPEx tables and split events
  stock_pages.py      TDCC Open Data shareholder CSV and DJ broker pages
  stock_files.py      the output files (write, read back, index, margin-call tally)
  screener.py         one row per stock for screener.html (web/data/screener.js)
  fetch_data.py       the shared cached fetch, parsers and MarginBook
"""

import argparse
import os
import re
import sys
import time
from datetime import date, datetime

import disposal
import exchange_tables as tables
import fetch_data as fd
import market_pulse
import screener
import stock_files as files
import stock_pages as pages

ROOT = fd.ROOT
WATCHLIST = os.path.join(ROOT, "config", "stocks.txt")
TOPLIST = os.path.join(ROOT, "config", "top450.txt")
# Fixed anchor, not a rolling window: the history grows rather than dropping
# the 2018, 2020 and 2022 drawdowns, which the backtests lean on.
DEFAULT_START = "2017-01"
DEFAULT_BROKER_MONTHS = 12
TOP_N, TOP_SESSIONS = 450, 60
LOCK = os.path.join(fd.DATA_DIR, ".fetch_stocks.lock")

# Ordinary stocks (4 digits) and ETFs (00xx, 00xxx, 00xxxR ...). Excludes
# preferred shares (2881A), TDRs (91xxxx), ETNs (020xxx) and REIT certificates
# (01xxxT), which have no shareholder or institutional coverage worth a page.
UNIVERSE_RE = re.compile(r"\d{4}|00\d{2,4}[A-Z]?")


# --------------------------------------------------------------------------
# Watchlist
# --------------------------------------------------------------------------

def read_watchlist(path=WATCHLIST):
    """Stock codes from stocks.txt: one per line, `#` starts a comment."""
    if not os.path.exists(path):
        return []
    codes = []
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            code = line.split("#", 1)[0].strip()
            if code and code not in codes:
                codes.append(code)
    return codes


def rank_top(market, calendar, names, n=TOP_N, sessions=TOP_SESSIONS):
    """
    The n most-traded stocks (ETFs and other 00xx funds excluded), by average
    daily trading value (close x volume) over the last `sessions` sessions.
    """
    recent = [d for d in calendar if market[d][0]][-sessions:]
    total, seen = {}, {}
    for d in recent:
        for code, q in market[d][0].items():
            if not re.fullmatch(r"[1-9]\d{3}", code):
                continue
            close, lots = q[3], q[4]
            if close is None or lots is None:
                continue
            total[code] = total.get(code, 0) + close * lots * tables.LOTS
            seen[code] = seen.get(code, 0) + 1
    # A code must trade on at least half the sessions: one huge day is not "most traded".
    avg = {c: total[c] / seen[c] for c in total if seen[c] * 2 >= len(recent)}
    return [(c, names.get(c), avg[c]) for c in sorted(avg, key=avg.get, reverse=True)[:n]]


def write_toplist(top, asof, path=TOPLIST):
    lines = [f"# Top {len(top)} stocks by average daily trading value, last "
             f"{TOP_SESSIONS} sessions to {asof}.\n",
             "# Written by `fetch_stocks.py --refresh-top`; these get broker data too.\n"]
    lines += [f"{code}  # {(name or '').strip()} {v / 1e8:,.0f} 億/日\n" for code, name, v in top]
    fd.write_atomic(path, "".join(lines))


# --------------------------------------------------------------------------
# Build one stock
# --------------------------------------------------------------------------

is_delisted = files.is_delisted


def exchange_on(exchange, day):
    """
    The exchange a stock was listed on that day. `exchange` is its name, or
    [(from date, name), ...] for one that moved (TPEx to TWSE, as a rule).
    """
    if isinstance(exchange, str):
        return exchange
    return next((ex for since, ex in reversed(exchange) if since <= day), exchange[0][1])


# Extra trading days fetched before --start (quotes + margin only) to prime
# MarginBook so per-stock marginRatio is already warmed up on day 1 of --start.
# A year of them: after 60 sessions most stocks' loans are still mostly the
# opening guess, and MarginBook withholds those; after 240 about one in ten is.
MARGIN_WARMUP_DAYS = 240


def note_exchanges(listed, day, twse, tpex):
    """Record in `listed` ({code: [(since, exchange), ...]}) whose quote table each code is in that day."""
    for code in {**twse, **tpex}:
        exchange = "TPEx" if code in tpex else "TWSE"
        seen = listed.setdefault(code, [])
        if not seen or seen[-1][1] != exchange:
            seen.append((day, exchange))


def warmup_months(start_ym, count=13):
    """The `count` YYYYMM months immediately before `start_ym` (YYYY-MM)."""
    y, m = int(start_ym[:4]), int(start_ym[5:7])
    out = []
    for _ in range(count):
        m -= 1
        if m < 1:
            y, m = y - 1, 12
        out.append(f"{y:04d}{m:02d}")
    out.reverse()
    return out


def build_stock(code, name, days, market, tracked, rebuild_only=False, exchange="TWSE",
                broker_from=None, adjustments=None, dividends=None, reference=None,
                valuations=None, notices=None, punishes=None, margin_warmup=None,
                dealer_splits=None, credits=None, sbl=None, daytrades=None,
                qfii=None, altered_codes=None, sector_map=None, tdcc_holders=None,
                dj_rebuild_only=None):
    """
    market: {date: (quotes, t86_rows, margin_rows)} shared across stocks.
    `tracked` adds the per-stock broker data (main force, broker tables).
    `broker_from` (ISO date): day tables before it come from the cache only.
    `adjustments`: this code's split / capital-reduction events (tables.fetch_adjustments).
    `dividends`: this code's ex-rights / ex-dividend events (tables.fetch_dividends).
    `reference(date, code, exchange)`: that day's reference price, or None (tables.infer_splits).
    `exchange`: "TWSE" or "TPEx", or its history for a stock that moved (exchange_on).
    `valuations`: {date: {code: [pe, pb, yield]}} from tables.fetch_valuations.
    `notices`, `punishes`: this code's notice / disposition lists from tables.fetch_alerts.
    `tdcc_holders`: this code's weekly TDCC rows from pages.fetch_tdcc_holders(),
        merged incrementally with prev.get("holders") so prior history is never lost.
    Returns None for a code with no quotes in range.
    """
    calendar, days = days, [d for d in days if code in market[d][0]]
    if not days:
        return None
    prev = files.load_previous(code)
    lots = lambda v: round(v / tables.LOTS) if v is not None else None  # noqa: E731

    main, broker_daily, brokers = {}, {}, {}
    dj_cache_only = rebuild_only if dj_rebuild_only is None else dj_rebuild_only
    if tracked:
        try:
            main = {r["date"]: r.get("mainForce") for r in prev.get("daily") or []
                    if r.get("mainForce") is not None}
            # Per-day broker tables, newest first so an interrupted backfill still
            # leaves the most recent sessions. The first run walks the broker window
            # (one request a day); after that only new days are asked. Days before
            # the window are used if cached and never fetched.
            for i, d in enumerate(reversed(days), 1):
                b = pages.fetch_broker_day(code, d, dj_cache_only or (broker_from is not None
                                                                      and d < broker_from))
                if b is not None:
                    broker_daily[d] = pages.compact_brokers(b)
                    if b["totalBuy"] is not None and b["totalSell"] is not None:
                        main[d] = b["totalBuy"] - b["totalSell"]
                if i % 50 == 0:
                    print(f"    {code} broker tables {i}/{len(days)}", flush=True)
        finally:
            pages.release_broker_store(code)
        for label, suffix in pages.DJ_BROKER_PERIODS.items():
            b = pages.parse_brokers(pages.fetch_page("DJ_ZCO", f"{code}{suffix or '_1'}",
                                         pages.DJ_BROKER_URL.format(code=code, suffix=suffix),
                                         "cp950", dj_cache_only))
            if b is None:
                b = (prev.get("brokers") or {}).get(label)
            if b is not None:
                brokers[label] = b

    # Per-stock maintenance ratio: the loan is estimated (see fd.MarginBook).
    # Prime the book on the pre-start warmup sessions when supplied, so stocks
    # that already carried margin before `days[0]` have a valid ratio on day 1.
    rate = lambda d: fd.FINANCING_RATE[exchange_on(exchange, d)]  # noqa: E731
    book = fd.MarginBook(rate(days[0]))
    if margin_warmup:
        w_days, w_market = margin_warmup
        for d in w_days:
            wq, wmg = w_market[d]
            if code not in wq and code not in wmg:
                continue
            prev_bal, bal = wmg.get(code) or [None, None]
            book.step(code, prev_bal, bal, wq.get(code))
    latest_cal = calendar[-1]
    daily = []
    for d in days:
        quotes, inst, mg = market[d]
        o, h, lo, c, vol = quotes[code]
        f, t, dl = inst.get(code) or [None, None, None]
        dp, dh = (dealer_splits.get(d) or {}).get(code) or [None, None] if dealer_splits else [None, None]
        prev_bal, bal = mg.get(code) or [None, None]
        m_quota, s_prev, s_bal, s_quota, _note = (
            (credits.get(d) or {}).get(code) or [None, None, None, None, None]
            if credits else [None, None, None, None, None]
        )
        sbl_sell, sbl_bal, _sbl_quota = (
            (sbl.get(d) or {}).get(code) or [None, None, None]
            if sbl else [None, None, None]
        )
        dt_lots = (daytrades.get(d) or {}).get(code) if daytrades else None
        dt_pct = (
            round(dt_lots / vol * 100, 2)
            if (dt_lots is not None and vol is not None and vol > 0)
            else None
        )
        hold_pct, _limit_pct = (
            (qfii.get(d) or {}).get(code) or [None, None]
            if qfii else [None, None]
        )
        p_day = disposal.punish_status(punishes, d)
        active_p_rec = p_day["record"] if (p_day and p_day["active"]) else None
        is_fd_day = disposal.is_full_delivery(code, active_p_rec, altered_codes if d == latest_cal else None)
        full_deliv_val = True if is_fd_day else (False if (d == latest_cal and altered_codes is not None) else None)
        pe, pb, div_yield = (valuations.get(d) or {}).get(code) or [None, None, None] if valuations else [None, None, None]
        if d == days[-1]:
            margin_before = book.state(code)
        book.step(code, prev_bal, bal, c, rate(d))
        daily.append({
            "date": d, "open": o, "high": h, "low": lo, "close": c, "volume": vol,
            "foreign": lots(f), "trust": lots(t), "dealer": lots(dl),
            "dealerProp": lots(dp), "dealerHedge": lots(dh),
            "marginBalance": bal,
            "marginChange": bal - prev_bal if bal is not None and prev_bal is not None else None,
            "marginRatio": book.ratio(code),
            "marginQuota": m_quota,
            "shortBalance": s_bal,
            "shortChange": s_bal - s_prev if s_bal is not None and s_prev is not None else None,
            "shortQuota": s_quota,
            "sblShortBalance": sbl_bal,
            "sblShortSell": sbl_sell,
            "dayTradeLots": dt_lots,
            "dayTradePct": dt_pct,
            "foreignHoldPct": hold_pct,
            "fullDelivery": full_deliv_val,
            "mainForce": main.get(d),
            "pe": pe, "pb": pb, "yield": div_yield,
        })

    delisted = is_delisted(calendar, days[-1])
    holders = pages.merge_holders(prev.get("holders"), tdcc_holders)

    divs = dividend_events(daily, dividends)
    # A dividend scheduled on a typhoon/closure day takes effect on the next
    # traded session; map each date forward so infer_splits does not double-count it.
    traded_dates = [r["date"] for r in daily]
    div_sessions = set()
    for e in divs:
        div_sessions.add(e["date"])
        nxt = next((d for d in traded_dates if d >= e["date"]), None)
        if nxt:
            div_sessions.add(nxt)
    adjs = adjust_events(daily, calendar, adjustments,
                         reference and (lambda d: reference(d, code, exchange_on(exchange, d))),
                         known=div_sessions)
    adj_dates = {e["date"] for e in adjs}
    divs = [e for e in divs if e["date"] not in adj_dates]

    stock_notices = notice_events(daily, notices)
    stock_punishes = punish_events(daily, punishes)
    fc = disposal.attention_forecast(stock_notices, stock_punishes, calendar, days[-1])
    latest_p_st = disposal.punish_status(stock_punishes, days[-1])
    latest_active_rec = latest_p_st["record"] if (latest_p_st and latest_p_st["active"]) else None
    full_deliv_top = bool(
        disposal.is_full_delivery(code, latest_active_rec, altered_codes if days[-1] == latest_cal else None)
    )
    disposal_forecast = {
        "warnTomorrow": fc["warnTomorrow"],
        "consec": fc["consec"],
        "n10": fc["n10"],
        "n30": fc["n30"],
        "triggers": fc["triggersTomorrow"],
        "nearThresholds": fc["nearThresholds"],
        "punishDaysLeft": latest_p_st["punishDaysLeft"] if (latest_p_st and latest_p_st["active"]) else None,
        "hasNextPunish": latest_p_st["hasNextPunish"] if (latest_p_st and latest_p_st["active"]) else False,
        "exitSoon": latest_p_st["exitSoon"] if latest_p_st else False,
    }

    return {
        "code": code, "name": name or prev.get("name") or code, "tracked": tracked,
        "exchange": exchange_on(exchange, days[-1]), "delisted": delisted,
        "generatedAt": datetime.now().isoformat(timespec="seconds"),
        "start": days[0], "end": days[-1],
        "marginBefore": margin_before,      # fd.MarginBook before the last session, for patch_margin
        "sector": tables.sector_for(code, sector_map),
        "fullDelivery": full_deliv_top,
        "disposalForecast": disposal_forecast,
        "daily": daily, "holders": holders, "brokers": brokers,
        "brokerDaily": broker_daily,
        "adjustments": adjs,
        "dividends": divs,
        "notices": stock_notices,
        "punishes": stock_punishes,
    }


def adjust_events(daily, calendar, listed, reference=None, known=()):
    """Listed events with sessions on both sides, plus inferred splits."""
    first, last = daily[0]["date"], daily[-1]["date"]
    ev = [e for e in listed or [] if first < e["date"] <= last]
    ev += tables.infer_splits(daily, calendar, {e["date"] for e in ev} | set(known), reference)
    return sorted(ev, key=lambda e: e["date"])


def dividend_events(daily, listed):
    """Ex-rights and ex-dividend events inside the stock's traded span."""
    first, last = daily[0]["date"], daily[-1]["date"]
    return sorted((e for e in listed or [] if first < e["date"] <= last), key=lambda e: e["date"])


def notice_events(daily, listed):
    """Notice alerts inside the stock's traded span (inclusive of latest session)."""
    first, last = daily[0]["date"], daily[-1]["date"]
    return sorted((e for e in listed or [] if first <= e["date"] <= last), key=lambda e: e["date"])


def punish_events(daily, listed):
    """Disposition intervals overlapping the traded span or announced on/before latest session."""
    first, last = daily[0]["date"], daily[-1]["date"]
    return sorted(
        (e for e in listed or []
         if e["end"] >= first and (e["start"] <= last or (e.get("announced") or e["start"]) <= last)),
        key=lambda e: (e["start"], e["end"]),
    )


def patch_margin(s, rows, credit=None, sbl=None, qfii=None, daytrades=None):
    """
    Put the last session's margin (`rows`: {code: [prev_balance, balance]})
    and optional `credit`, `sbl`, `qfii`, `daytrades` into an already-built
    stock `s`, in place.
    Normalizes uniform DAILY_KEYS across ALL rows of `s["daily"]` so
    TWPack.packRows never sees mismatched keys.
    Returns True if the last row changed.
    """
    code, daily = s["code"], s.get("daily") or []
    if not daily:
        return False
    daily[:] = files.normalize_daily_rows(daily)
    last = daily[-1]
    before = (
        last.get("marginBalance"), last.get("marginChange"), last.get("marginRatio"),
        last.get("marginQuota"), last.get("shortBalance"),
        last.get("shortChange"), last.get("shortQuota"),
        last.get("sblShortBalance"), last.get("sblShortSell"),
        last.get("dayTradeLots"), last.get("dayTradePct"),
        last.get("foreignHoldPct"),
    )
    prev_bal, bal = rows.get(code) or [None, None]
    last["marginBalance"] = bal
    last["marginChange"] = bal - prev_bal if bal is not None and prev_bal is not None else None
    if credit is not None:
        m_quota, s_prev, s_bal, s_quota, _note = credit.get(code) or [None, None, None, None, None]
        last["marginQuota"] = m_quota
        last["shortBalance"] = s_bal
        last["shortChange"] = s_bal - s_prev if s_bal is not None and s_prev is not None else None
        last["shortQuota"] = s_quota
    if sbl is not None and code in sbl:
        sbl_sell, sbl_bal, _sbl_quota = sbl[code]
        if sbl_sell is not None:
            last["sblShortSell"] = sbl_sell
        if sbl_bal is not None:
            last["sblShortBalance"] = sbl_bal
    if daytrades is not None and code in daytrades:
        dt_lots = daytrades[code]
        if dt_lots is not None:
            last["dayTradeLots"] = dt_lots
            vol = last.get("volume")
            last["dayTradePct"] = round(dt_lots / vol * 100, 2) if (vol is not None and vol > 0) else None
    if qfii is not None and code in qfii:
        hold_pct, _limit_pct = qfii[code]
        if hold_pct is not None:
            last["foreignHoldPct"] = hold_pct
    book = fd.MarginBook(fd.FINANCING_RATE[s.get("exchange", "TWSE")])
    state = s.get("marginBefore")
    if state is not None:
        book.resume(code, state)
    for r in daily if state is None else daily[-1:]:
        b, chg = r.get("marginBalance"), r.get("marginChange")
        book.step(code, b - chg if b is not None and chg is not None else None, b, r["close"])
    last["marginRatio"] = book.ratio(code)
    after = (
        last["marginBalance"], last["marginChange"], last["marginRatio"],
        last["marginQuota"], last["shortBalance"],
        last["shortChange"], last["shortQuota"],
        last["sblShortBalance"], last["sblShortSell"],
        last["dayTradeLots"], last["dayTradePct"],
        last["foreignHoldPct"],
    )
    return after != before


def margin_only():
    """
    Patch the newest session's margin into every built stock file, without
    rebuilding anything else. TWSE and TPEx publish margin around 20:45, after
    the nightly run, so this fills it in for two requests and a rewrite.
    """
    t0 = time.time()
    ends = [e for e in map(files.stock_end, files.built_codes() if os.path.isdir(files.OUT_DIR) else []) if e]
    if not ends:
        raise SystemExit("ERROR: no built stocks; run fetch_stocks.py without --margin-only first.")
    d = max(ends)
    ymd = d.replace("-", "")
    rows = {
        "TWSE": tables.fetch_margin_all_day(ymd, min_version=2),
        "TPEx": tables.fetch_tpex_day(ymd, min_version=2)[3],
    }
    print(f"[MARGIN] {d}: TWSE {len(rows['TWSE'])} / TPEx {len(rows['TPEx'])} margin rows")
    # Read v2 credit details from the margin payloads fetched above, and refresh
    # SBL (TWT93U, ~20:30), day-trading (TWTB4U / TPEx intraday/stat, ~20:00+),
    # and QFII (MI_QFIIS, ~20:30-21:30) if not yet cached.
    _, tw_credit = tables.fetch_margin_all_detail_day(ymd, rebuild_only=True)
    tp_credit = tables.fetch_tpex_detail_day(ymd, rebuild_only=True).get("credit") or {}
    credit = {**tw_credit, **tp_credit}
    sbl_rows = tables.fetch_sbl_day(ymd)
    dt_rows, _, _ = tables.fetch_daytrade_day(ymd)
    qfii_map = tables.fetch_qfii_day(ymd)
    # Merged as build_stock merges them: a code is on one exchange at a time
    mg = {**rows["TWSE"], **rows["TPEx"]}
    unpublished = [ex for ex, r in rows.items() if not r]

    sector_map = tables.fetch_sector_map(rebuild_only=True)
    altered_codes = tables.fetch_altered_snapshot(ymd, rebuild_only=True)

    # One stock in memory at a time: the built files add up to a few hundred MB.
    patched = total = 0
    tally = files.MarginCallTally()
    ranks = screener.Screener(sector_map=sector_map, altered_codes=altered_codes)
    pulse = market_pulse.MarketPulse(
        sector_map=sector_map, altered_codes=altered_codes, qfii_map=qfii_map)
    for code in files.built_codes():
        s = files.load_previous(code)
        if not s.get("daily"):
            continue
        total += 1
        # A code missing while an exchange has not published yet may just be
        # unpublished: leave its margin alone rather than blank it.
        if (s["daily"][-1]["date"] == d and not (s["code"] not in mg and unpublished)
                and patch_margin(s, mg, credit=credit or None,
                                 sbl=sbl_rows or None, qfii=qfii_map or None,
                                 daytrades=dt_rows or None)):
            s["generatedAt"] = datetime.now().isoformat(timespec="seconds")
            files.write_stock(s)
            patched += 1
        tally.add(s)
        ranks.add(s)
        pulse.add(s)
    mc = tally.write()
    print(screener.line(ranks.write()))
    if total:
        print(market_pulse.line(market_pulse.build(mp=pulse)))
    print(f"  patched {patched} of {total} stock(s)"
          + (f" · not published yet: {', '.join(unpublished)}" if unpublished else "")
          + f" · {time.time() - t0:.0f} s")
    print(files.margin_call_line(mc))


def _month(v):
    if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", v):
        raise argparse.ArgumentTypeError(f"{v!r} is not YYYY-MM")
    return v


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description="Fetch single-stock data for stock.html")
    ap.add_argument("--stocks", help="comma-separated codes to build (with broker data)")
    ap.add_argument("--watchlist-only", action="store_true",
                    help="build only the stocks in stocks.txt")
    ap.add_argument("--start", type=_month, default=DEFAULT_START,
                    help=f"first month of history YYYY-MM (default {DEFAULT_START})")
    ap.add_argument("--end", type=_month, default=None,
                    help="last month of history YYYY-MM (requires --fetch-only)")
    ap.add_argument("--fetch-only", action="store_true",
                    help="populate/upgrade raw daily caches only without writing web/data/stocks/*.js")
    ap.add_argument("--rebuild", action="store_true",
                    help="issue no requests; rebuild outputs from the cache only")
    ap.add_argument("--upgrade-cache", action="store_true",
                    help="upgrade cached v1 payloads to v2 schemas when not in --rebuild")
    ap.add_argument("--backfill-days", type=int, default=fd.DEFAULT_BACKFILL_DAYS,
                    help=f"sessions from latest to fetch new daily endpoints (default {fd.DEFAULT_BACKFILL_DAYS})")
    ap.add_argument("--broker-months", type=int, default=DEFAULT_BROKER_MONTHS,
                    help=f"months of broker day tables to fetch (default {DEFAULT_BROKER_MONTHS})")
    ap.add_argument("--refresh-top", action="store_true",
                    help=f"re-rank {os.path.basename(TOPLIST)} from the market data first")
    ap.add_argument("--margin-only", action="store_true",
                    help="only patch the newest session's margin into the built files")
    ap.add_argument("--compact-dj", action="store_true",
                    help="migrate legacy raw/DJ_ZCO_DAY files into compact raw/DJ_ZCO_DAYS stores")
    ap.add_argument("--prune-legacy", action="store_true",
                    help="with --compact-dj, delete migrated raw/DJ_ZCO_DAY files")
    return ap.parse_args(argv)


def main():
    args = parse_args()

    # One fetcher at a time: a long backfill and the nightly cron must not walk
    # the same cache and outputs together. A run that finds the lock taken skips.
    import fcntl
    os.makedirs(fd.DATA_DIR, exist_ok=True)
    lock = open(LOCK, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        print("another fetch_stocks.py run holds the lock; skipping")
        return
    if args.compact_dj:
        t0 = time.time()
        stocks_n, days_n, skipped = pages.compact_legacy_broker_days(prune=args.prune_legacy)
        print(f"[COMPACT] {stocks_n} stock store(s) updated, {days_n} day(s) compacted, "
              f"{skipped} skipped · {time.time() - t0:.1f} s")
        return
    if args.margin_only:
        margin_only()
        return

    watchlist = read_watchlist()
    explicit = [c.strip() for c in args.stocks.split(",") if c.strip()] if args.stocks else []
    for c in watchlist + explicit:
        if not re.fullmatch(r"[0-9A-Z]{4,6}", c):
            raise SystemExit(f"ERROR: {c!r} is not a stock code")

    if args.end and not args.fetch_only:
        raise SystemExit("ERROR: --end requires --fetch-only (to avoid truncating web/data/stocks/*.js)")

    today = date.today()
    end = args.end or f"{today.year:04d}-{today.month:02d}"
    months = fd.month_range(args.start, end)
    t0 = time.time()
    mode = "REBUILD" if args.rebuild else ("FETCH-ONLY" if args.fetch_only else "FETCH")
    print(f"[{mode}] {months[0]} -> {months[-1]}")

    # The TAIEX months (shared with fetch_data.py's cache) define the calendar.
    calendar = set()
    for ym in months:
        calendar.update(fd.fetch_index_month(ym, args.rebuild))
    calendar = sorted(calendar)
    if not calendar:
        raise SystemExit("ERROR: no trading days retrieved; aborting.")
    print(f"  {len(calendar)} trading days; quotes + institutional + margin from "
          "TWSE and TPEx, six whole-market queries per day")

    backfill_n = max(0, args.backfill_days)
    backfill_cutoff = (
        calendar[-backfill_n] if backfill_n and len(calendar) > backfill_n
        else (calendar[0] if backfill_n else "9999-99-99")
    )

    if args.fetch_only:
        from concurrent.futures import ThreadPoolExecutor
        import threading

        stop = threading.Event()

        def run_twse():
            sess = None if args.rebuild else tables._new_session()
            try:
                for i, d in enumerate(calendar, 1):
                    if stop.is_set():
                        break
                    ymd = d.replace("-", "")
                    in_bf = d >= backfill_cutoff
                    ro_new = args.rebuild or (not in_bf)
                    mv = 2 if ((not args.rebuild) and (args.upgrade_cache or in_bf)) else None
                    tables.fetch_quotes_day(ymd, args.rebuild, session=sess, min_version=mv)
                    tables.fetch_t86_detail_day(ymd, args.rebuild, session=sess, min_version=mv)
                    tables.fetch_margin_all_detail_day(ymd, args.rebuild, session=sess, min_version=mv)
                    tables.fetch_twse_sbl_day(ymd, rebuild_only=ro_new, session=sess)
                    tables.fetch_twse_daytrade_day(ymd, rebuild_only=ro_new, session=sess)
                    tables.fetch_twse_qfii_day(ymd, rebuild_only=ro_new, session=sess)
                    if i % 25 == 0 or i == len(calendar):
                        print(f"  [TWSE] {d}  {i}/{len(calendar)}  {(time.time() - t0) / 60:.1f} min",
                              flush=True)
            finally:
                if sess is not None:
                    sess.close()

        def run_tpex():
            sess = None if args.rebuild else tables._new_session()
            try:
                for i, d in enumerate(calendar, 1):
                    if stop.is_set():
                        break
                    ymd = d.replace("-", "")
                    in_bf = d >= backfill_cutoff
                    ro_new = args.rebuild or (not in_bf)
                    mv = 2 if ((not args.rebuild) and (args.upgrade_cache or in_bf)) else None
                    tables.fetch_tpex_detail_day(ymd, args.rebuild, session=sess, min_version=mv)
                    tables.fetch_tpex_sbl_day(ymd, rebuild_only=ro_new, session=sess)
                    tables.fetch_tpex_daytrade_day(ymd, rebuild_only=ro_new, session=sess)
                    tables.fetch_tpex_qfii_day(ymd, rebuild_only=ro_new, session=sess)
                    if i % 25 == 0 or i == len(calendar):
                        print(f"  [TPEx] {d}  {i}/{len(calendar)}  {(time.time() - t0) / 60:.1f} min",
                              flush=True)
            finally:
                if sess is not None:
                    sess.close()

        if args.rebuild:
            run_twse()
            run_tpex()
        else:
            ex = ThreadPoolExecutor(max_workers=2)
            try:
                f_tw = ex.submit(run_twse)
                f_tp = ex.submit(run_tpex)
                f_tw.result()
                f_tp.result()
            except KeyboardInterrupt:
                stop.set()
                raise
            finally:
                ex.shutdown(wait=True)

        st = fd._stats
        print(f"  [FETCH-ONLY] {months[0]} -> {months[-1]} done · "
              f"{st['requests']} requests / {st['cache_hits']} cache hits / "
              f"{st['refreshed']} refreshed / {st['retries']} retries · "
              f"{(time.time() - t0) / 60:.1f} min")
        return

    # Both exchanges share the trading calendar, and a code is listed on only
    # one of them at a time, so their tables merge into one dict per day.
    # `listed`: each code's exchange and since when, one entry unless it moved.
    market, names, listed = {}, {}, {}
    dealer_splits, credits, sbl, daytrades, qfii = {}, {}, {}, {}, {}
    # Avoid double-fetching by calling *_detail_day once when plain helpers
    # are unpatched; honor patched plain helpers in unit/property tests.
    use_tpex_detail = getattr(tables.fetch_tpex_day, "__name__", "") == "fetch_tpex_day"
    use_t86_detail = getattr(tables.fetch_t86_day, "__name__", "") == "fetch_t86_day"
    use_mg_detail = getattr(tables.fetch_margin_all_day, "__name__", "") == "fetch_margin_all_day"

    for i, d in enumerate(calendar, 1):
        ymd = d.replace("-", "")
        in_backfill = d >= backfill_cutoff
        ro_new = args.rebuild or (not in_backfill)
        upgrade_v2 = (not args.rebuild) and (args.upgrade_cache or in_backfill)
        mv = 2 if upgrade_v2 else None

        quotes, nm = tables.fetch_quotes_day(ymd, args.rebuild, min_version=mv)
        if use_tpex_detail:
            tp_det = tables.fetch_tpex_detail_day(ymd, args.rebuild, min_version=mv)
            tq, tnm, tinst, tmg = tp_det["quotes"], tp_det["names"], tp_det["inst"], tp_det["margin"]
        else:
            tq, tnm, tinst, tmg = tables.fetch_tpex_day(ymd, args.rebuild)
            tp_det = tables.fetch_tpex_detail_day(ymd, args.rebuild, min_version=mv)

        if use_t86_detail:
            tw_inst, tw_split = tables.fetch_t86_detail_day(ymd, args.rebuild, min_version=mv)
        else:
            tw_inst = tables.fetch_t86_day(ymd, args.rebuild)
            _, tw_split = tables.fetch_t86_detail_day(ymd, args.rebuild, min_version=mv)

        if use_mg_detail:
            tw_mg, tw_credit = tables.fetch_margin_all_detail_day(ymd, args.rebuild, min_version=mv)
        else:
            tw_mg = tables.fetch_margin_all_day(ymd, args.rebuild)
            _, tw_credit = tables.fetch_margin_all_detail_day(ymd, args.rebuild, min_version=mv)

        names.update(nm)                     # later days win: current names
        names.update(tnm)
        note_exchanges(listed, d, quotes, tq)
        market[d] = ({**quotes, **tq},
                     {**tw_inst, **tinst},
                     {**tw_mg, **tmg})

        ds = {**tw_split, **(tp_det.get("dealerSplit") or {})}
        if ds:
            dealer_splits[d] = ds
        cr = {**tw_credit, **(tp_det.get("credit") or {})}
        if cr:
            credits[d] = cr
        sbl_d = tables.fetch_sbl_day(ymd, rebuild_only=ro_new)
        if sbl_d:
            sbl[d] = sbl_d
        dt_d, _, _ = tables.fetch_daytrade_day(ymd, rebuild_only=ro_new)
        if dt_d:
            daytrades[d] = dt_d
        qf_d = tables.fetch_qfii_day(ymd, rebuild_only=ro_new)
        if qf_d:
            qfii[d] = qf_d

        if i % 25 == 0 or i == len(calendar):
            print(f"  {d}  {i}/{len(calendar)}  {(time.time() - t0) / 60:.1f} min", flush=True)

    altered_codes = tables.fetch_altered_snapshot(today.strftime("%Y%m%d"), rebuild_only=args.rebuild)
    sector_map = tables.fetch_sector_map(rebuild_only=args.rebuild, today=today)

    # Pre-start quotes + margin to warm up MarginBook so marginRatio starts on
    # calendar[0] (e.g. 2017-01-03) instead of leaving the first 60 days blank.
    w_cal = set()
    for ym in warmup_months(args.start):
        w_cal.update(fd.fetch_index_month(ym, args.rebuild))
    warmup_cal = sorted(d for d in w_cal if d < calendar[0])[-MARGIN_WARMUP_DAYS:]
    warmup_market = tables.fetch_margin_warmup(warmup_cal, args.rebuild)
    if warmup_cal:
        print(f"  margin warmup: {len(warmup_cal)} sessions ({warmup_cal[0]} -> {warmup_cal[-1]})")

    valuations = tables.fetch_valuations(calendar, args.rebuild)
    adjustments = tables.fetch_adjustments(months, args.rebuild)
    dividends = tables.fetch_dividends(months, args.rebuild)
    notices, punishes = tables.fetch_alerts(months, args.rebuild)
    print(f"  {sum(map(len, adjustments.values()))} split / capital-reduction event(s), "
          f"{sum(map(len, dividends.values()))} ex-rights / dividend event(s), "
          f"{sum(map(len, notices.values()))} notice(s), "
          f"{sum(map(len, punishes.values()))} disposition(s); "
          "other splits are inferred from the price gap")

    if args.refresh_top:
        top = rank_top(market, calendar, names)
        write_toplist(top, calendar[-1])
        print(f"  wrote {os.path.basename(TOPLIST)}: {len(top)} stocks, "
              f"{top[-1][2] / 1e8:,.1f} 億/日 and up")
    toplist = read_watchlist(TOPLIST)
    tracked = set(watchlist) | set(toplist) | set(explicit)
    # Same day of month, broker_months back; compared as a string, so a day
    # that month lacks (e.g. 02-31) still sorts correctly.
    y2, m2 = today.year, today.month - args.broker_months
    while m2 < 1:
        y2, m2 = y2 - 1, m2 + 12
    broker_from = f"{y2:04d}-{m2:02d}-{today.day:02d}"

    # Every ordinary stock or ETF that traded anywhere in the window is built
    # (not only today's listing), so delisted stocks stay in the backtest pool
    # rather than introducing survivorship bias.
    ever_listed = {c for d in calendar for c in market[d][0] if UNIVERSE_RE.fullmatch(c)}
    if explicit:
        codes = explicit
    elif args.watchlist_only:
        codes = watchlist
    else:
        codes = list(dict.fromkeys(
            watchlist + toplist + sorted(ever_listed)))
    if not codes:
        raise SystemExit("ERROR: no stocks to build. Add codes to stocks.txt.")
    print(f"  building {len(codes)} stock(s), {len(tracked & set(codes))} with broker data "
          f"(day tables fetched from {broker_from})")

    dj_prefetched = False
    if not args.rebuild and tracked:
        pages.prefetch_brokers([c for c in codes if c in tracked],
                               calendar, market, broker_from)
        dj_prefetched = True
    tdcc_holders = pages.fetch_tdcc_holders(rebuild_only=args.rebuild)

    def reference(d, code, exchange):
        return tables.fetch_reference(d.replace("-", ""), code, exchange, args.rebuild)

    # Only a whole-market build can count the market; a partial one leaves the
    # last tally alone.
    tally = None if explicit or args.watchlist_only else files.MarginCallTally()
    ranks = screener.Screener(
        calendar=calendar, sector_map=sector_map, altered_codes=altered_codes) if tally else None
    pulse = market_pulse.MarketPulse(
        calendar=calendar, sector_map=sector_map, altered_codes=altered_codes,
        qfii_map=qfii.get(calendar[-1])) if tally else None
    built = failed = 0
    for i, code in enumerate(codes, 1):
        try:
            s = build_stock(code, names.get(code), calendar, market, code in tracked,
                            args.rebuild, exchange=listed.get(code, "TWSE"),
                            broker_from=broker_from, adjustments=adjustments.get(code),
                            dividends=dividends.get(code), reference=reference,
                            valuations=valuations, notices=notices.get(code),
                            punishes=punishes.get(code),
                            margin_warmup=(warmup_cal, warmup_market),
                            dealer_splits=dealer_splits, credits=credits,
                            sbl=sbl, daytrades=daytrades, qfii=qfii,
                            altered_codes=altered_codes, sector_map=sector_map,
                            tdcc_holders=tdcc_holders.get(code),
                            dj_rebuild_only=args.rebuild or dj_prefetched)
        except Exception as e:  # noqa: BLE001 - one bad page must not sink the run
            failed += 1
            print(f"  !! {code} failed: {e}", file=sys.stderr)
            continue
        if s is None:
            if code in tracked:
                print(f"  !! {code}: no TWSE or TPEx quotes in range", file=sys.stderr)
            continue
        files.write_stock(s)
        built += 1
        if tally:
            tally.add(s)
            ranks.add(s)
            pulse.add(s)
        if s["tracked"]:
            d = s["daily"]
            cov = lambda k: sum(1 for r in d if r[k] is not None)  # noqa: E731
            print(f"  {code} {s['name']}: {len(d)} days ({s['start']} -> {s['end']}) · "
                  f"法人 {cov('foreign')} · 融資 {cov('marginBalance')} · "
                  f"主力 {cov('mainForce')} · 股東週 {len(s['holders'])} · "
                  f"分點 {','.join(s['brokers']) or '-'} · 分點日 {len(s['brokerDaily'])}")
        if i % 100 == 0:
            print(f"  {i}/{len(codes)} stocks  {(time.time() - t0) / 60:.1f} min", flush=True)

    entries = files.write_index(watchlist, tracked)
    if tally:
        print(files.margin_call_line(tally.write()))
        print(screener.line(ranks.write()))
        if built:
            print(market_pulse.line(market_pulse.build(mp=pulse)))
    st = fd._stats
    print(f"  built {built}, failed {failed} · index: {len(entries)} stock(s) · "
          f"{st['requests']} requests / {st['cache_hits']} cache hits / "
          f"{st['retries']} retries · {(time.time() - t0) / 60:.1f} min")
    if failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
