#!/usr/bin/env python3
"""
Market pulse summary for market.html: writes web/data/market-pulse.js
(window.MARKET_PULSE) from the built stock files.

Called by fetch_stocks.py after full runs and --margin-only, or run directly:

    python3 pipeline/market_pulse.py     ->  web/data/market-pulse.js

Only stocks whose series reaches the newest session are included.
"""

from datetime import datetime
import json
import os
import re
import statistics
import time

import disposal
import exchange_tables as tables
import fetch_data as fd
import screener
import stock_files as files

_DEFAULT_DATA_DIR = fd.DATA_DIR
_DEFAULT_OUT_DIR = files.OUT_DIR
MARKET_PULSE_JS = os.path.join(fd.DATA_DIR, "market-pulse.js")
_DEFAULT_PULSE_JS = MARKET_PULSE_JS


def _default_output_path():
    if MARKET_PULSE_JS != _DEFAULT_PULSE_JS:
        return MARKET_PULSE_JS
    if fd.DATA_DIR != _DEFAULT_DATA_DIR:
        return os.path.join(fd.DATA_DIR, "market-pulse.js")
    if files.OUT_DIR != _DEFAULT_OUT_DIR:
        return os.path.join(os.path.dirname(files.OUT_DIR), "market-pulse.js")
    return MARKET_PULSE_JS
ORDINARY_RE = re.compile(r"[1-9]\d{3}")
MOVER_LIMIT = 25

BREADTH_BINS = (
    "跌停", "<-6%", "-6~-3%", "-3~0%", "0%",
    "0~3%", "3~6%", ">6%", "漲停",
)


def _bin_label(close, prev_close, chg_pct, limit_up=False, limit_down=False):
    if limit_down:
        return "跌停"
    if limit_up:
        return "漲停"
    if close == prev_close:
        return "0%"
    if chg_pct < -6.0:
        return "<-6%"
    if chg_pct < -3.0:
        return "-6~-3%"
    if chg_pct < 0.0:
        return "-3~0%"
    if chg_pct <= 3.0:
        return "0~3%"
    if chg_pct <= 6.0:
        return "3~6%"
    return ">6%"


def _breadth_summary(entries):
    """Aggregate {total, up, down, flat, limitUp, limitDown, medianPct}."""
    if not entries:
        return {
            "total": 0, "up": 0, "down": 0, "flat": 0,
            "limitUp": 0, "limitDown": 0, "medianPct": None,
        }
    chgs = [e["chgPctRaw"] for e in entries]
    return {
        "total": len(entries),
        "up": sum(1 for e in entries if e["dir"] > 0),
        "down": sum(1 for e in entries if e["dir"] < 0),
        "flat": sum(1 for e in entries if e["dir"] == 0),
        "limitUp": sum(1 for e in entries if e["limitUp"]),
        "limitDown": sum(1 for e in entries if e["limitDown"]),
        "medianPct": round(statistics.median(chgs), 2),
    }


def _extract_stock(s, calendar=None, sector_map=None, altered_codes=None, qfii_map=None):
    """Extract compact latest-session record for MarketPulse from one stock dict."""
    rows_long = screener.restored_tail(s, 251)
    if not rows_long:
        return None
    last = rows_long[-1]
    d = last.get("date")
    if not d:
        return None
    code = s["code"]
    name = s.get("name") or code
    otc = 1 if s.get("exchange") == "TPEx" else 0
    close = last.get("close")
    high = last.get("high")
    low = last.get("low")
    vol = last.get("volume")
    prev_close = rows_long[-2].get("close") if len(rows_long) > 1 else None
    chg_pct_raw = (
        (close / prev_close - 1.0) * 100.0
        if close is not None and close > 0 and prev_close is not None and prev_close > 0
        else None
    )
    chg_pct = round(chg_pct_raw, 2) if chg_pct_raw is not None else None

    turnover_yi = (
        round(close * vol / 1e5, 2)
        if close is not None and vol is not None
        else None
    )
    amp_pct = (
        round((high - low) / prev_close * 100.0, 2)
        if high is not None and low is not None and prev_close is not None and prev_close > 0
        else None
    )
    total_lots = files.latest_lots(s)
    turnover_rate = (
        round(vol / total_lots * 100.0, 2)
        if vol is not None and total_lots is not None and total_lots > 0
        else None
    )
    cap = round(close * total_lots * 1000 / 1e8, 2) if close and total_lots else None
    new_high = screener._new_high_window(rows_long)

    # Limit up / limit down check on restored prev_close (equals raw prev_close on normal days)
    lim_up = lim_dn = False
    if close is not None and close > 0 and prev_close is not None and prev_close > 0:
        ref = round(prev_close, 2)
        if ref > 0:
            if high is not None and abs(close - high) <= 1e-6 and abs(close - fd.limit_up_price(ref)) <= 1e-4:
                lim_up = True
            if low is not None and abs(close - low) <= 1e-6 and abs(close - fd.limit_down_price(ref)) <= 1e-4:
                lim_dn = True

    sector = s.get("sector") if s.get("sector") is not None else tables.sector_for(code, sector_map)

    # Credit & QFII
    m_bal = last.get("marginBalance")
    m_quota = last.get("marginQuota")
    s_bal = last.get("shortBalance")
    sbl_bal = last.get("sblShortBalance")
    dt_pct = last.get("dayTradePct")
    sm_ratio = round(s_bal / m_bal * 100.0, 2) if m_bal is not None and m_bal > 0 and s_bal is not None else None
    m_util = round(m_bal / m_quota * 100.0, 2) if m_quota is not None and m_quota > 0 and m_bal is not None else None

    hold_pct = last.get("foreignHoldPct")
    q_rec = (qfii_map or {}).get(code)
    if hold_pct is None and q_rec:
        hold_pct = q_rec[0]
    limit_pct = q_rec[1] if q_rec and len(q_rec) > 1 else None

    # Disposal / altered trading
    notices = s.get("notices") or []
    punishes = s.get("punishes") or []
    cal = calendar if calendar is not None else [r["date"] for r in (s.get("daily") or []) if r.get("date")]
    p_st = disposal.punish_status(punishes, d)
    active_p_rec = p_st["record"] if (p_st and p_st["active"]) else None
    is_fd = bool(
        last.get("fullDelivery")
        or (d == s.get("end") and s.get("fullDelivery"))
        or disposal.is_full_delivery(code, active_p_rec, altered_codes if d == s.get("end") else None)
    )
    if calendar is None and d == s.get("end") and isinstance(s.get("disposalForecast"), dict):
        fc_cached = s["disposalForecast"]
        triggers = fc_cached.get("triggers") if fc_cached.get("triggers") is not None else fc_cached.get("triggersTomorrow") or []
        fc = {
            "warnTomorrow": bool(fc_cached.get("warnTomorrow")),
            "consec": fc_cached.get("consec") or 0,
            "n10": fc_cached.get("n10") or 0,
            "n30": fc_cached.get("n30") or 0,
            "triggersTomorrow": list(triggers),
            "nearThresholds": list(fc_cached.get("nearThresholds") or []),
        }
    else:
        fc = disposal.attention_forecast(notices, punishes, cal, d)

    def flow_yi(lots_val):
        if lots_val is None or close is None:
            return None
        return lots_val * close / 1e5

    def ret_n(days):
        if close is None or close <= 0 or len(rows_long) <= days:
            return None
        prev_c = rows_long[-1 - days].get("close")
        if prev_c is None or prev_c <= 0:
            return None
        return (close / prev_c - 1.0) * 100.0

    def flow_sum_yi(field, days):
        if close is None:
            return None
        vals = [row.get(field) for row in rows_long[-days:] if row.get(field) is not None]
        if not vals:
            return None
        return sum(vals) * close / 1e5

    return {
        "date": d,
        "code": code,
        "name": name,
        "otc": otc,
        "ordinary": bool(ORDINARY_RE.fullmatch(code)),
        "sector": sector,
        "close": round(close, 2) if close is not None else None,
        "prevClose": prev_close,
        "chgPct": chg_pct,
        "chgPctRaw": chg_pct_raw,
        "ret5Raw": ret_n(5),
        "ret20Raw": ret_n(20),
        "dir": (1 if close > prev_close else -1 if close < prev_close else 0)
        if close is not None and prev_close is not None and close > 0 and prev_close > 0
        else None,
        "limitUp": lim_up,
        "limitDown": lim_dn,
        "volume": int(round(vol)) if vol is not None else None,
        "turnoverYi": turnover_yi,
        "turnoverRate": turnover_rate,
        "ampPct": amp_pct,
        "newHigh": new_high,
        "cap": cap,
        "foreign": int(round(last["foreign"])) if last.get("foreign") is not None else None,
        "foreignYi": flow_yi(last.get("foreign")),
        "foreign5Yi": flow_sum_yi("foreign", 5),
        "foreign20Yi": flow_sum_yi("foreign", 20),
        "trustYi": flow_yi(last.get("trust")),
        "trust5Yi": flow_sum_yi("trust", 5),
        "trust20Yi": flow_sum_yi("trust", 20),
        "dealerYi": flow_yi(last.get("dealer")),
        "dealer5Yi": flow_sum_yi("dealer", 5),
        "dealer20Yi": flow_sum_yi("dealer", 20),
        "shortMarginRatio": sm_ratio,
        "marginUtilPct": m_util,
        "marginBalance": round(m_bal, 0) if m_bal is not None else None,
        "shortBalance": round(s_bal, 0) if s_bal is not None else None,
        "sblBal": round(sbl_bal, 0) if sbl_bal is not None else None,
        "dayTradePct": round(dt_pct, 2) if dt_pct is not None else None,
        "holdPct": round(hold_pct, 2) if hold_pct is not None else None,
        "limitPct": round(limit_pct, 2) if limit_pct is not None else None,
        "fullDelivery": is_fd,
        "punish": p_st,
        "forecast": fc,
    }


class MarketPulse:
    """Streaming collector fed one stock at a time; writes web/data/market-pulse.js."""

    def __init__(self, calendar=None, sector_map=None, altered_codes=None, qfii_map=None):
        self.calendar = calendar
        self.sector_map = sector_map
        self.altered_codes = altered_codes
        self.qfii_map = qfii_map
        self.items = []

    def add(self, s):
        rec = _extract_stock(
            s,
            calendar=self.calendar,
            sector_map=self.sector_map,
            altered_codes=self.altered_codes,
            qfii_map=self.qfii_map,
        )
        if rec:
            self.items.append(rec)

    def build(self):
        latest = max((r["date"] for r in self.items), default=None)
        active = [r for r in self.items if r["date"] == latest] if latest else []
        ordinary = [r for r in active if r["ordinary"]]

        # 1. Disposal & full delivery (all securities on latest session)
        warn_tomorrow = []
        active_punish = []
        upcoming_punish = []
        full_delivery = []

        for r in active:
            fc = r["forecast"]
            if fc["warnTomorrow"]:
                warn_tomorrow.append({
                    "code": r["code"],
                    "name": r["name"],
                    "otc": r["otc"],
                    "close": r["close"],
                    "chgPct": r["chgPct"],
                    "consec": fc["consec"],
                    "n10": fc["n10"],
                    "n30": fc["n30"],
                    "triggers": fc["triggersTomorrow"],
                    "near": fc["nearThresholds"],
                })
            p = r["punish"]
            if p:
                entry = {
                    "code": r["code"],
                    "name": r["name"],
                    "otc": r["otc"],
                    "interval": p["punishInterval"] or 0,
                    "start": p["punishStart"],
                    "end": p["punishEnd"],
                    "preCollect": p["preCollect"],
                    "fullDelivery": (p["fullDelivery"] or r["fullDelivery"]) if p["active"] else p["fullDelivery"],
                    "measure": p["measure"],
                }
                if p["active"]:
                    entry["daysLeft"] = p["punishDaysLeft"]
                    entry["hasNextPunish"] = p.get("hasNextPunish", False)
                    entry["exitSoon"] = p.get("exitSoon", False)
                    active_punish.append(entry)
                else:
                    entry["startsIn"] = p["punishStartsIn"]
                    entry["daysLeft"] = None
                    upcoming_punish.append(entry)
            if r["fullDelivery"]:
                full_delivery.append({
                    "code": r["code"],
                    "name": r["name"],
                    "otc": r["otc"],
                    "close": r["close"],
                    "chgPct": r["chgPct"],
                    "interval": (p["punishInterval"] or 0) if (p and p["active"]) else 0,
                })

        warn_tomorrow.sort(key=lambda x: (-x["consec"], -x["n10"], -x["n30"], x["code"]))
        active_punish.sort(key=lambda x: (x["daysLeft"], x["code"]))
        upcoming_punish.sort(key=lambda x: (x["startsIn"] if x["startsIn"] is not None else 999, x["code"]))
        full_delivery.sort(key=lambda x: x["code"])

        # 2. Market breadth (active ordinary stocks with valid close & prevClose)
        breadth_entries = [r for r in ordinary if r["chgPctRaw"] is not None and r["dir"] is not None]
        bin_counts = {lbl: 0 for lbl in BREADTH_BINS}
        for r in breadth_entries:
            lbl = _bin_label(r["close"], r["prevClose"], r["chgPctRaw"],
                             limit_up=r["limitUp"], limit_down=r["limitDown"])
            bin_counts[lbl] += 1

        twse_b = [r for r in breadth_entries if not r["otc"]]
        tpex_b = [r for r in breadth_entries if r["otc"]]
        breadth = {
            **_breadth_summary(breadth_entries),
            "bins": [{"label": lbl, "count": bin_counts[lbl]} for lbl in BREADTH_BINS],
            "twse": _breadth_summary(twse_b),
            "tpex": _breadth_summary(tpex_b),
        }

        # 3. Official sector performance & institutional flows
        by_sector = {}
        for r in ordinary:
            sec = r["sector"]
            if not sec:
                continue
            by_sector.setdefault(sec, []).append(r)

        sectors = []
        for sec, group in by_sector.items():
            def _agg_period(ret_key, f_key, t_key, d_key):
                rets = [r[ret_key] for r in group if r.get(ret_key) is not None]
                cp = [(r["cap"], r[ret_key]) for r in group if r["cap"] and r.get(ret_key) is not None]
                cs = sum(c for c, _ in cp)
                fs = [r[f_key] for r in group if r.get(f_key) is not None]
                ts = [r[t_key] for r in group if r.get(t_key) is not None]
                ds = [r[d_key] for r in group if r.get(d_key) is not None]
                return {
                    "avg": round(sum(rets) / len(rets), 2) if rets else None,
                    "cap": round(sum(c * p for c, p in cp) / cs, 2) if cs > 0 else None,
                    "f": round(sum(fs), 2) if fs else None,
                    "t": round(sum(ts), 2) if ts else None,
                    "d": round(sum(ds), 2) if ds else None,
                    "up": sum(1 for v in rets if v > 0) if rets else None,
                    "dn": sum(1 for v in rets if v < 0) if rets else None,
                }

            p1 = _agg_period("chgPctRaw", "foreignYi", "trustYi", "dealerYi")
            p5 = _agg_period("ret5Raw", "foreign5Yi", "trust5Yi", "dealer5Yi")
            p20 = _agg_period("ret20Raw", "foreign20Yi", "trust20Yi", "dealer20Yi")
            turns = [r["turnoverYi"] for r in group if r["turnoverYi"] is not None]
            sectors.append({
                "sector": sec,
                "count": len(group),
                "avgChgPct": p1["avg"],
                "capWeightedChgPct": p1["cap"],
                "turnoverYi": round(sum(turns), 2) if turns else None,
                "foreignNetYi": p1["f"],
                "trustNetYi": p1["t"],
                "dealerNetYi": p1["d"],
                "upCount": sum(1 for r in group if r["dir"] == 1),
                "downCount": sum(1 for r in group if r["dir"] == -1),
                "avgChgPct5": p5["avg"],
                "capWeightedChgPct5": p5["cap"],
                "foreignNet5Yi": p5["f"],
                "trustNet5Yi": p5["t"],
                "dealerNet5Yi": p5["d"],
                "upCount5": p5["up"],
                "downCount5": p5["dn"],
                "avgChgPct20": p20["avg"],
                "capWeightedChgPct20": p20["cap"],
                "foreignNet20Yi": p20["f"],
                "trustNet20Yi": p20["t"],
                "dealerNet20Yi": p20["d"],
                "upCount20": p20["up"],
                "downCount20": p20["dn"],
                "codes": sorted(r["code"] for r in group),
            })
        sectors.sort(key=lambda x: (x["turnoverYi"] is None, -(x["turnoverYi"] or 0), x["sector"]))

        # 4. Strong movers (top 25 per exchange, merged & sorted)
        def mover_row(r):
            return {
                "code": r["code"],
                "name": r["name"],
                "otc": r["otc"],
                "sector": r["sector"],
                "close": r["close"],
                "chgPct": r["chgPct"],
                "volume": r["volume"],
                "turnoverYi": r["turnoverYi"],
                "turnoverRate": r["turnoverRate"],
                "ampPct": r["ampPct"],
                "newHigh": r["newHigh"],
            }

        def top_per_market(items, key):
            tw = sorted((x for x in items if not x["otc"]), key=key)[:MOVER_LIMIT]
            tp = sorted((x for x in items if x["otc"]), key=key)[:MOVER_LIMIT]
            return [mover_row(x) for x in sorted(tw + tp, key=key)]

        nh_key = lambda x: (-(x["chgPct"] if x["chgPct"] is not None else -999), -(x["turnoverYi"] or 0), x["code"])  # noqa: E731
        movers = {
            "gainers": top_per_market(
                [x for x in ordinary if x["chgPct"] is not None and x["chgPct"] > 0],
                key=lambda x: (-x["chgPct"], -(x["turnoverYi"] or 0), x["code"]),
            ),
            "losers": top_per_market(
                [x for x in ordinary if x["chgPct"] is not None and x["chgPct"] < 0],
                key=lambda x: (x["chgPct"], -(x["turnoverYi"] or 0), x["code"]),
            ),
            "turnoverRate": top_per_market(
                [x for x in ordinary if x["turnoverRate"] is not None and x["turnoverRate"] > 0],
                key=lambda x: (-x["turnoverRate"], -(x["turnoverYi"] or 0), x["code"]),
            ),
            "amplitude": top_per_market(
                [x for x in ordinary if x["ampPct"] is not None and x["ampPct"] > 0],
                key=lambda x: (-x["ampPct"], -(x["turnoverYi"] or 0), x["code"]),
            ),
            "newHigh250": top_per_market(
                [x for x in ordinary if x["newHigh"] == 250],
                key=nh_key,
            ),
            "newHigh60": top_per_market(
                [x for x in ordinary if x["newHigh"] is not None and x["newHigh"] >= 60],
                key=nh_key,
            ),
            "newHigh20": top_per_market(
                [x for x in ordinary if x["newHigh"] is not None and x["newHigh"] >= 20],
                key=nh_key,
            ),
        }

        # 5. Per-stock credit / SBL / day-trade table
        credit_rows = [
            {
                "code": r["code"],
                "name": r["name"],
                "otc": r["otc"],
                "close": r["close"],
                "chgPct": r["chgPct"],
                "shortMarginRatio": r["shortMarginRatio"],
                "marginUtilPct": r["marginUtilPct"],
                "marginBalance": r["marginBalance"],
                "shortBalance": r["shortBalance"],
                "sblBal": r["sblBal"],
                "dayTradePct": r["dayTradePct"],
            }
            for r in active
            if any(r[k] is not None for k in (
                "shortMarginRatio", "marginUtilPct", "marginBalance",
                "shortBalance", "sblBal", "dayTradePct",
            ))
        ]
        credit_rows.sort(key=lambda x: (
            x["shortMarginRatio"] is None,
            -(x["shortMarginRatio"] or 0),
            -(x["marginUtilPct"] or 0),
            -(x["dayTradePct"] or 0),
            x["code"],
        ))

        # 6. Per-stock foreign shareholding %
        qfii_rows = [
            {
                "code": r["code"],
                "name": r["name"],
                "otc": r["otc"],
                "sector": r["sector"],
                "close": r["close"],
                "chgPct": r["chgPct"],
                "holdPct": r["holdPct"],
                "limitPct": r["limitPct"],
                "foreign": r["foreign"],
            }
            for r in active
            if r["holdPct"] is not None
        ]
        qfii_rows.sort(key=lambda x: (-x["holdPct"], x["code"]))

        return {
            "generatedAt": datetime.now().isoformat(timespec="seconds"),
            "date": latest,
            "disposal": {
                "warnTomorrow": warn_tomorrow,
                "activePunish": active_punish,
                "upcomingPunish": upcoming_punish,
                "fullDelivery": full_delivery,
            },
            "breadth": breadth,
            "sectors": sectors,
            "movers": movers,
            "credit": credit_rows,
            "qfii": qfii_rows,
        }

    def write(self, path=None):
        path = path or _default_output_path()
        out = self.build()
        fd.write_atomic(
            path,
            "window.MARKET_PULSE=" + json.dumps(out, ensure_ascii=False, separators=(",", ":")) + ";\n",
        )
        return out


def build(stocks=None, calendar=None, sector_map=None, altered_codes=None, qfii_map=None,
          path=None, write_file=True, mp=None):
    """Build (and optionally write) window.MARKET_PULSE from `stocks` (or disk files if None)."""
    if mp is not None:
        return mp.write(path) if write_file else mp.build()
    if sector_map is None:
        sector_map = tables.fetch_sector_map(rebuild_only=True)
    if altered_codes is None:
        altered_codes = tables.fetch_altered_snapshot(rebuild_only=True)
    if stocks is None:
        stocks = (
            s for code in files.built_codes()
            for s in [files.load_previous(code)] if s.get("daily")
        )
    stocks_list = list(stocks)
    if qfii_map is None and stocks_list:
        latest = max((s["daily"][-1]["date"] for s in stocks_list if s.get("daily")), default=None)
        if latest:
            qfii_map = tables.fetch_qfii_day(latest.replace("-", ""), rebuild_only=True)

    mp = MarketPulse(
        calendar=calendar,
        sector_map=sector_map,
        altered_codes=altered_codes,
        qfii_map=qfii_map,
    )
    for s in stocks_list:
        if s.get("daily"):
            mp.add(s)
    return mp.write(path) if write_file else mp.build()


def line(out):
    if not out.get("date"):
        return f"  {os.path.basename(MARKET_PULSE_JS)}: no stocks"
    d = out["disposal"]
    b = out["breadth"]
    return (
        f"  {os.path.basename(MARKET_PULSE_JS)}: {out['date']} · "
        f"breadth {b['up']}/{b['down']}/{b['flat']} · "
        f"sectors {len(out['sectors'])} · "
        f"warn {len(d['warnTomorrow'])} / punish {len(d['activePunish'])} / fd {len(d['fullDelivery'])}"
    )


def main():
    if not os.path.isdir(files.OUT_DIR) or not files.built_codes():
        raise SystemExit("ERROR: no built stocks; run pipeline/fetch_stocks.py first.")
    t0 = time.time()
    out = build()
    print(line(out) + f" · {time.time() - t0:.0f} s")


if __name__ == "__main__":
    main()
