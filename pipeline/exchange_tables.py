#!/usr/bin/env python3
"""
Whole-market daily tables from the two exchanges, for fetch_stocks.py (and the
market maintenance ratio in fetch_data.py).

                               TWSE (上市)          TPEx (上櫃)
  Daily OHLC + volume          MI_INDEX             afterTrading/otc
  Institutional net            T86                  insti/dailyTrade
  Margin balance               MI_MARGN ALL         margin/balance
  Valuation (PE / PB / yield)  BWIBBU_d             afterTrading/peQryDate
  Notice / disposition alerts  announcement/notice  bulletin/attention
                               announcement/punish  bulletin/disposal
  Splits / capital reductions  TWTB8U, TWTAUU       bulletin/revivt
  Reference price (split days) MI_INDEX, TWT84U     afterTrading/otc
  Ex-rights / ex-dividends     exRight/TWT49U       bulletin/exDailyQ

Each is one request per day for the whole market, cached slimmed down to the
columns read back (fetch_data.fetch), and shaped the same for both exchanges.

Note: Chinese string literals below are matched against response payloads
(column headers). They are data and must not be translated.
"""

import calendar as calendar_mod
from concurrent.futures import ThreadPoolExecutor
import html
import os
import re
import sys
import threading
import time

import requests

import fetch_data as fd

LOTS = 1000  # shares per lot (張)

TPEX_BASE = "https://www.tpex.org.tw/www/zh-tw"


# --------------------------------------------------------------------------
# TWSE: whole-market daily tables, slimmed before caching
# --------------------------------------------------------------------------

def _slim_result(rows, **extra):
    """
    A whole-market table with no rows is "no data", not a final answer: TPEx
    replies stat "ok" with an empty table for a day it has not published yet.
    Marking it _empty lets fetch() cache it as such and ask again (is_stale).
    """
    if not rows:
        return {"stat": "OK", "_empty": True}
    return {"stat": "OK", "rows": rows, **extra}


def _col(fields, test):
    for i, name in enumerate(fields):
        if test(str(name)):
            return i
    return None


def slim_t86(payload):
    """
    T86 -> {"rows": {code: [foreign, trust, dealer]}} in shares.

    Columns are located by header name, not position: TWSE inserted the
    外資自營商 columns in late 2017, shifting everything after them. Foreign
    is 外陸資 + 外資自營商, matching the market-level series in fetch_data.py.
    """
    fields = payload.get("fields") or []
    fgn = _col(fields, lambda f: f.startswith("外陸資買賣超") or f.startswith("外資買賣超"))
    fgn_dealer = _col(fields, lambda f: f.startswith("外資自營商買賣超"))
    trust = _col(fields, lambda f: f.startswith("投信買賣超"))
    dealer = _col(fields, lambda f: f.startswith("自營商買賣超") and "(" not in f)
    rows = {}
    for r in payload.get("data") or []:
        code = str(r[0]).strip()

        def num(i):
            return fd.parse_num(r[i]) if i is not None and i < len(r) else None

        f = num(fgn)
        fdlr = num(fgn_dealer)
        if f is not None and fdlr is not None:
            f += fdlr
        rows[code] = [f, num(trust), num(dealer)]
    return _slim_result(rows)


def slim_margin(payload):
    """MI_MARGN (selectType=ALL) -> {"rows": {code: [prev_balance, balance]}} in lots."""
    rows = {}
    for t in payload.get("tables") or []:
        fields = t.get("fields") or []
        if not fields or str(fields[0]).strip() != "代號":
            continue
        # 融資 comes first: 買進 賣出 現金償還 前日餘額 今日餘額 ...
        prev_i = _col(fields, lambda f: f == "前日餘額")
        bal_i = _col(fields, lambda f: f == "今日餘額")
        for r in t.get("data") or []:
            if prev_i is None or bal_i is None or len(r) <= bal_i:
                continue
            rows[str(r[0]).strip()] = [fd.parse_num(r[prev_i]), fd.parse_num(r[bal_i])]
    return _slim_result(rows)


def fetch_t86_day(ymd, rebuild_only=False):
    p = fd.fetch("T86", "fund/T86",
                 {"date": ymd, "selectType": "ALLBUT0999", "response": "json"},
                 ymd, rebuild_only, slim=slim_t86)
    return (p or {}).get("rows") or {}


def fetch_margin_all_day(ymd, rebuild_only=False, session=None):
    p = fd.fetch("MI_MARGN_ALL", "marginTrading/MI_MARGN",
                 {"date": ymd, "selectType": "ALL", "response": "json"},
                 ymd, rebuild_only, slim=slim_margin, session=session)
    return (p or {}).get("rows") or {}


def slim_quotes(payload):
    """
    MI_INDEX (type=ALLBUT0999) -> {"rows": {code: [open, high, low, close, lots]},
    "names": {code: name}}. The quote table is found by its header, among the
    index and statistics tables that share the payload.
    """
    rows, names = {}, {}
    for t in payload.get("tables") or []:
        fields = [str(f) for f in t.get("fields") or []]
        if "證券代號" not in fields or "收盤價" not in fields:
            continue
        ix = {k: fields.index(k) for k in ("證券代號", "證券名稱", "成交股數",
                                            "開盤價", "最高價", "最低價", "收盤價")
              if k in fields}
        for r in t.get("data") or []:
            code = str(r[ix["證券代號"]]).strip()
            num = lambda k: fd.parse_num(r[ix[k]]) if k in ix else None  # noqa: E731
            shares = num("成交股數")
            rows[code] = [num("開盤價"), num("最高價"), num("最低價"), num("收盤價"),
                          round(shares / LOTS) if shares is not None else None]
            if "證券名稱" in ix:
                names[code] = str(r[ix["證券名稱"]]).strip()
    return _slim_result(rows, names=names)


def fetch_quotes_day(ymd, rebuild_only=False, session=None):
    p = fd.fetch("MI_INDEX", "afterTrading/MI_INDEX",
                 {"date": ymd, "type": "ALLBUT0999", "response": "json"},
                 ymd, rebuild_only, slim=slim_quotes, session=session)
    return (p or {}).get("rows") or {}, (p or {}).get("names") or {}


# --------------------------------------------------------------------------
# Price-scale events: a par-value change (split) or capital reduction halts a
# stock and resumes it at a reference price that is not the last close. The
# page rescales the sessions before each one by close / reference, so the K
# chart has no cliff. TWSE lists both by resumption date; a month per request.
# --------------------------------------------------------------------------

ADJUST_SOURCES = {"TWTB8U": ("change/TWTB8U", "面額變更"),
                  "TWTAUU": ("reducation/TWTAUU", "減資")}

NEW_SHARES_RE = re.compile(r"每壹仟股換發新股票.*?([\d,]+(?:\.\d+)?)")


def _cash_capred_shares_ratio(before, ref):
    """
    Taiwan par value is NT$10, so a cash capital reduction returning 10*(1-s)
    per share sets ref = (before - 10*(1-s)) / s -> s = (before - 10)/(ref - 10).
    """
    if ref == 10:
        return None
    s = (before - 10.0) / (ref - 10.0)
    return round(s, 6) if 0 < s < 1.0 and abs(s - before / ref) > 1e-4 else None


def slim_adjust(payload):
    fields = [str(f).strip() for f in payload.get("fields") or []]
    if not fields:
        fields, data = _tpex_table(payload)
    else:
        data = payload.get("data") or []
    ix = {k: _col(fields, lambda f, k=k: f.startswith(k))
          for k in ("恢復買賣日期", "股票代號")}
    ix["before"] = _col(fields, lambda f: f.startswith("停止買賣前收盤價格")
                        or f.startswith("最後交易日之收盤價格"))
    ix["ref"] = _col(fields, lambda f: f.startswith("恢復買賣參考價")
                     or f.startswith("減資恢復買賣開始日參考價格"))
    reason_i = _col(fields, lambda f: f.startswith("減資原因"))
    detail_i = _col(fields, lambda f: f.startswith("詳細資料"))
    events = []
    if None in ix.values():
        return _slim_result(events)
    for r in data:
        d = fd.parse_twse_date(r[ix["恢復買賣日期"]])
        before, ref = fd.parse_num(r[ix["before"]]), fd.parse_num(r[ix["ref"]])
        if not (d and before and ref and before > 0 and ref > 0):
            continue
        sr = None
        if detail_i is not None and detail_i < len(r):
            m = NEW_SHARES_RE.search(str(r[detail_i]))
            if m:
                v = fd.parse_num(m.group(1))
                if v and v > 0 and abs(v / 1000.0 - before / ref) > 1e-4:
                    sr = round(v / 1000.0, 6)
        if sr is None and reason_i is not None and reason_i < len(r) and "退還股款" in str(r[reason_i]):
            sr = _cash_capred_shares_ratio(before, ref)
        row = [str(r[ix["股票代號"]]).strip(), d, before, ref]
        if sr is not None:
            row.append(sr)
        events.append(row)
    return _slim_result(events)


def fetch_adjustments(months, rebuild_only=False):
    """{code: [{date, kind, before, ref, ratio, sharesRatio?}]} over `months` (YYYYMM)."""
    out = {}
    for src, (path, kind) in ADJUST_SOURCES.items():
        for ym in months:
            y, m = int(ym[:4]), int(ym[4:])
            last = calendar_mod.monthrange(y, m)[1]
            p = fd.fetch(src, path, {"startDate": f"{y:04d}{m:02d}01",
                                     "endDate": f"{y:04d}{m:02d}{last:02d}", "response": "json"},
                         f"{y:04d}{m:02d}", rebuild_only, slim=slim_adjust)
            for row in (p or {}).get("rows") or []:
                code, d, before, ref = row[:4]
                sr = row[4] if len(row) > 4 else None
                out.setdefault(code, []).append(
                    {"date": d, "kind": kind, "before": before, "ref": ref,
                     "ratio": round(before / ref, 6), **({"sharesRatio": sr} if sr else {})})
    cache_only = rebuild_only or _tpex["offline"]
    for ym in months:
        y, m = int(ym[:4]), int(ym[4:])
        last = calendar_mod.monthrange(y, m)[1]
        p = fd.fetch("TPEX_CAPRED", "bulletin/revivt",
                     {"startDate": f"{y:04d}/{m:02d}/01",
                      "endDate": f"{y:04d}/{m:02d}/{last:02d}", "response": "json"},
                     f"{y:04d}{m:02d}", cache_only, slim=slim_adjust,
                     base=TPEX_BASE, headers=TPEX_HEADERS)
        for row in (p or {}).get("rows") or []:
            code, d, before, ref = row[:4]
            sr = row[4] if len(row) > 4 else None
            out.setdefault(code, []).append(
                {"date": d, "kind": "減資", "before": before, "ref": ref,
                 "ratio": round(before / ref, 6), **({"sharesRatio": sr} if sr else {})})
    for ev in out.values():
        ev.sort(key=lambda e: e["date"])
    return out


# --------------------------------------------------------------------------
# Ex-rights and ex-dividends (除權息): total-return price factor before / ref,
# where ref is 減除股利參考價 (excluding pure cash rights issues that leave the
# opening auction reference unchanged), plus sharesRatio where free stock
# dividends change the issued share count.
# --------------------------------------------------------------------------

def _div_kind(raw):
    s = str(raw or "").strip()
    if "權" in s and "息" in s:
        return "除權息"
    return "除權" if "權" in s else "除息"


def slim_twse_dividends(payload):
    fields = [str(f).strip() for f in payload.get("fields") or []]
    date_i = _col(fields, lambda f: f.startswith("資料日期") or f.startswith("除權息日期"))
    code_i = _col(fields, lambda f: f.startswith("股票代號") or f == "代號")
    before_i = _col(fields, lambda f: f.startswith("除權息前收盤價"))
    ex_ref_i = _col(fields, lambda f: f.startswith("除權息參考價"))
    div_ref_i = _col(fields, lambda f: f.startswith("減除股利參考價"))
    kind_i = _col(fields, lambda f: f.startswith("權/息"))
    events = []
    if None in (date_i, code_i, before_i) or (div_ref_i is None and ex_ref_i is None):
        return _slim_result(events)
    for r in payload.get("data") or []:
        d = fd.parse_twse_date(r[date_i])
        before = fd.parse_num(r[before_i])
        div_ref = fd.parse_num(r[div_ref_i]) if div_ref_i is not None and div_ref_i < len(r) else None
        ex_ref = fd.parse_num(r[ex_ref_i]) if ex_ref_i is not None and ex_ref_i < len(r) else None
        ref = div_ref if div_ref and div_ref > 0 else ex_ref
        if not (d and before and ref and before > 0 and ref > 0):
            continue
        kind = _div_kind(r[kind_i] if kind_i is not None and kind_i < len(r) else "")
        sr = round(before / ref, 6) if kind == "除權" and abs(before - ref) > 1e-6 else None
        if abs(before - ref) <= 1e-6 and not sr:
            continue
        row = [str(r[code_i]).strip(), d, kind, before, ref]
        if sr is not None:
            row.append(sr)
        events.append(row)
    return _slim_result(events)


def slim_tpex_dividends(payload):
    fields, data = _tpex_table(payload)
    date_i = _col(fields, lambda f: f.startswith("除權息日期") or f.startswith("資料日期"))
    code_i = _col(fields, lambda f: f == "代號" or f.startswith("股票代號"))
    before_i = _col(fields, lambda f: f.startswith("除權息前收盤價"))
    ex_ref_i = _col(fields, lambda f: f.startswith("除權息參考價"))
    div_ref_i = _col(fields, lambda f: f.startswith("減除股利參考價"))
    kind_i = _col(fields, lambda f: f.startswith("權/息"))
    free_i = _col(fields, lambda f: f.startswith("每仟股無償配股"))
    events = []
    if None in (date_i, code_i, before_i) or (div_ref_i is None and ex_ref_i is None):
        return _slim_result(events)
    for r in data:
        d = fd.parse_twse_date(r[date_i])
        before = fd.parse_num(r[before_i])
        div_ref = fd.parse_num(r[div_ref_i]) if div_ref_i is not None and div_ref_i < len(r) else None
        ex_ref = fd.parse_num(r[ex_ref_i]) if ex_ref_i is not None and ex_ref_i < len(r) else None
        ref = div_ref if div_ref and div_ref > 0 else ex_ref
        if not (d and before and ref and before > 0 and ref > 0):
            continue
        free = fd.parse_num(r[free_i]) if free_i is not None and free_i < len(r) else None
        sr = round(1.0 + free / 1000.0, 6) if free and free > 0 else None
        kind = _div_kind(r[kind_i] if kind_i is not None and kind_i < len(r) else "")
        if sr is None and kind == "除權" and abs(before - ref) > 1e-6:
            sr = round(before / ref, 6)
        if abs(before - ref) <= 1e-6 and not sr:
            continue
        row = [str(r[code_i]).strip(), d, kind, before, ref]
        if sr is not None:
            row.append(sr)
        events.append(row)
    return _slim_result(events)


FREE_SHARES_RE = re.compile(r"([\d,]+(?:\.\d+)?)")


def slim_twse_div_detail(payload):
    """TWT49UDetail -> {"stat": "OK", "free": free shares per 1,000} for 除權息."""
    fields = [str(f).strip() for f in payload.get("fields") or []]
    free_i = _col(fields, lambda f: "無償配股" in f)
    rows = payload.get("data") or []
    if free_i is None or not rows or free_i >= len(rows[0]):
        return _slim_result({})
    m = FREE_SHARES_RE.search(str(rows[0][free_i]))
    free = fd.parse_num(m.group(1)) if m else None
    if free is None:
        return _slim_result({})
    return {"stat": "OK", "free": free}


def fetch_twse_div_detail(code, d, rebuild_only=False):
    """
    Free stock dividend per 1,000 shares for a TWSE 除權息 event, fetched from
    exRight/TWT49UDetail and cached permanently per (code, date) once an OK
    response is received (`_empty` entries from transient errors are retried).
    The initial 10-year backfill issues ~700 paced requests once (~10 min);
    subsequent daily runs are incremental (~0.2/day).
    """
    ymd = d.replace("-", "")
    p = fd.fetch("TWT49U_DETAIL", "exRight/TWT49UDetail",
                 {"STK_NO": code, "T1": ymd, "response": "json"},
                 f"{code}_{ymd}", rebuild_only, slim=slim_twse_div_detail)
    return (p or {}).get("free")


def fetch_dividends(months, rebuild_only=False):
    """{code: [{date, kind, before, ref, ratio, sharesRatio?}]} over `months` (YYYYMM)."""
    out = {}
    cache_only_tpex = rebuild_only or _tpex["offline"]
    for ym in months:
        y, m = int(ym[:4]), int(ym[4:])
        last = calendar_mod.monthrange(y, m)[1]
        p_tw = fd.fetch("TWT49U_EX", "exRight/TWT49U",
                        {"startDate": f"{y:04d}{m:02d}01",
                         "endDate": f"{y:04d}{m:02d}{last:02d}", "response": "json"},
                        f"{y:04d}{m:02d}", rebuild_only, slim=slim_twse_dividends)
        p_tp = fd.fetch("TPEX_EXRIGHT", "bulletin/exDailyQ",
                        {"startDate": f"{y:04d}/{m:02d}/01",
                         "endDate": f"{y:04d}/{m:02d}/{last:02d}", "response": "json"},
                        f"{y:04d}{m:02d}", cache_only_tpex, slim=slim_tpex_dividends,
                        base=TPEX_BASE, headers=TPEX_HEADERS)
        for is_twse, p in ((True, p_tw), (False, p_tp)):
            for row in (p or {}).get("rows") or []:
                code, d, kind, before, ref = row[:5]
                sr = row[5] if len(row) > 5 else None
                if is_twse and sr is None and kind == "除權息":
                    free = fetch_twse_div_detail(code, d, rebuild_only)
                    if free and free > 0:
                        sr = round(1.0 + free / 1000.0, 6)
                out.setdefault(code, []).append(
                    {"date": d, "kind": kind, "before": before, "ref": ref,
                     "ratio": round(before / ref, 6), **({"sharesRatio": sr} if sr else {})})
    for ev in out.values():
        ev.sort(key=lambda e: e["date"])
    return out


def slim_reference(payload):
    """MI_INDEX -> {"rows": {code: reference price}}: close minus the signed 漲跌價差."""
    refs = {}
    for t in payload.get("tables") or []:
        fields = [str(f) for f in t.get("fields") or []]
        if not {"證券代號", "收盤價", "漲跌(+/-)", "漲跌價差"} <= set(fields):
            continue
        ix = {k: fields.index(k) for k in ("證券代號", "收盤價", "漲跌(+/-)", "漲跌價差")}
        for r in t.get("data") or []:
            close, diff = fd.parse_num(r[ix["收盤價"]]), fd.parse_num(r[ix["漲跌價差"]])
            sign = str(r[ix["漲跌(+/-)"]])
            # X: no comparison (a split or ex-rights day); the 0.00 diff is not "unchanged"
            if "X" in sign:
                continue
            sign = -1 if "-" in sign else 1 if "+" in sign else 0 if diff == 0 else None
            if close is not None and diff is not None and sign is not None:
                refs[str(r[ix["證券代號"]]).strip()] = round(close - sign * diff, 4)
    return _slim_result(refs)


def slim_limits(payload):
    """
    TWT84U (the day's price limits) -> {"rows": {code: opening auction basis}}.
    The header 開盤競價基準 comes twice: today's between the two limits, then
    the previous session's.
    """
    fields = [str(f).strip() for f in payload.get("fields") or []]
    code_i = _col(fields, lambda f: f == "證券代號")
    basis_i = _col(fields, lambda f: f == "開盤競價基準")
    refs = {}
    if None not in (code_i, basis_i):
        for r in payload.get("data") or []:
            ref = fd.parse_num(r[basis_i])
            if ref and ref > 0:
                refs[str(r[code_i]).strip()] = ref
    return _slim_result(refs)


def slim_tpex_reference(payload):
    """afterTrading/otc -> {"rows": {code: reference price}}: close minus the signed 漲跌."""
    fields, data = _tpex_table(payload)
    ix = {k: _col(fields, lambda f, k=k: f.startswith(k)) for k in ("代號", "收盤", "漲跌")}
    refs = {}
    if None not in ix.values():
        for r in data:
            close, diff = fd.parse_num(r[ix["收盤"]]), fd.parse_num(r[ix["漲跌"]])
            if close is not None and diff is not None:
                refs[str(r[ix["代號"]]).strip()] = round(close - diff, 4)
    return _slim_result(refs)


def fetch_reference(ymd, code, exchange="TWSE", rebuild_only=False):
    """
    `code`'s reference price on one session, as its exchange published it, or
    None. Asked only on days a split is suspected; a request covers every
    stock. TWSE's quote table carries no comparison (X) on some resumption
    days, 8101's on 2024-11-19 for one; its table of price limits then does.
    """
    if exchange == "TPEx":
        p = fd.fetch("TPEX_QUOTES_REF", "afterTrading/otc",
                     {"type": "EW", "date": _tpex_date(ymd), "response": "json"},
                     ymd, rebuild_only or _tpex_offline(), slim=slim_tpex_reference,
                     base=TPEX_BASE, headers=TPEX_HEADERS)
        return ((p or {}).get("rows") or {}).get(code)
    p = fd.fetch("MI_INDEX_REF", "afterTrading/MI_INDEX",
                 {"date": ymd, "type": "ALLBUT0999", "response": "json"},
                 ymd, rebuild_only, slim=slim_reference)
    ref = ((p or {}).get("rows") or {}).get(code)
    if ref is None:
        p = fd.fetch("TWT84U", "variation/TWT84U",
                     {"date": ymd, "selectType": "ALLBUT0999", "response": "json"},
                     ymd, rebuild_only, slim=slim_limits)
        ref = ((p or {}).get("rows") or {}).get(code)
    return ref


# A session cannot move a stock 10% from its reference price, so an opening
# this far from the last close (either way) means the reference itself moved,
# or a security without price limits. The same cut-off tells the two apart.
SPLIT_GAP = 1.25


# (below this price, tick): stocks on both exchanges, as web/js/backtest.js TICKS
PRICE_TICKS = ((10, 0.01), (50, 0.05), (100, 0.1), (500, 0.5), (1000, 1), (float("inf"), 5))


def _gap(a, b):
    return max(a / b, b / a)


def infer_splits(daily, calendar, known=(), reference=None):
    """
    Splits the tables above miss (ETFs; par-value changes on TPEx; a split that
    resumes the next session, as 6669 did on 2026-09-02): the stock opens
    SPLIT_GAP or more from its last close. A halt usually comes first but is
    not required, and sessions without a price in between are skipped over.

    `reference(date)` is that day's published reference price. It settles the
    matter: a whole or half ratio from the last close it is a split (_ratio).
    Any other distance is a price that moved without trades, as the reference
    follows the quotes (5205, 13.95 to 10.25 in five sessions). Close to it
    nothing happened but a wild opening print (00863B
    on 2020-03-09) or a day without limits.

    Without one the ratio is an estimate, marked so and replaced once the
    reference can be fetched: the whole number the gap rounds to, when both
    the opening and the close are within a ±10% session of it.

    `known`: dates of events already listed. One dated after the last close
    and up to this session (a closure day included) explains the gap.
    """
    out, a = [], None
    for b in daily:
        first = b["open"] or b["close"]
        if a and first and _gap(a["close"], first) >= SPLIT_GAP \
                and not any(a["date"] < d <= b["date"] for d in known):
            ref, estimate = reference(b["date"]) if reference else None, {}
            if not ref:
                ref, estimate = _estimated_reference(a["close"], first, b["close"]), {"estimated": True}
            ratio = _ratio(a["close"], ref) if ref and _gap(a["close"], ref) >= SPLIT_GAP else None
            if ratio:
                out.append({"date": b["date"], "kind": "分割" if a["close"] > ref else "反分割",
                            "before": a["close"], "ref": ref, "ratio": round(ratio, 6),
                            "inferred": True, **estimate})
        if b["close"]:
            a = b
    return out


def _ratio(before, ref):
    """
    The split from `before` to `ref`: a whole or half number (2, 2.5, 1:4) whose
    own reference price is the published one, give or take the rounding to a
    cent and then to a tick (6548's 36.24 was published as 36.25). None if no
    such number is.
    """
    q = before / ref
    n = round(q * 2) / 2 if q > 1 else 2 / round(2 / q)
    tick = next(t for top, t in PRICE_TICKS if ref < top)
    slack = 0.005 + (tick / 2 if tick > 0.01 else 0)
    return n if abs(before / n - ref) <= slack + 1e-9 else None


def _estimated_reference(before, opened, closed):
    r = before / opened
    n = round(r) if r > 1 else round(1 / r)
    ref = before / n if r > 1 else before * n
    within = lambda px: 0.895 <= px / ref <= 1.105    # noqa: E731 - ±10%, and the tick
    return round(ref, 2) if n >= 2 and within(opened) and within(closed or opened) else None


# --------------------------------------------------------------------------
# TPEx (上櫃): the same three whole-market tables, slimmed to the same shapes
# --------------------------------------------------------------------------

def _tpex_date(ymd):
    return f"{ymd[:4]}/{ymd[4:6]}/{ymd[6:]}"


def _tpex_table(payload):
    for t in payload.get("tables") or []:
        if t.get("data"):
            return [str(f).strip() for f in t.get("fields") or []], t["data"]
    return [], []


def slim_tpex_quotes(payload):
    """afterTrading/otc (regular session, fixed-price trades excluded, like MI_INDEX)."""
    fields, data = _tpex_table(payload)
    ix = {k: _col(fields, lambda f, k=k: f.startswith(k))
          for k in ("代號", "名稱", "開盤", "最高", "最低", "收盤", "成交股數")}
    rows, names = {}, {}
    if None in ix.values():
        return _slim_result(rows)
    for r in data:
        code = str(r[ix["代號"]]).strip()
        shares = fd.parse_num(r[ix["成交股數"]])
        rows[code] = [fd.parse_num(r[ix[k]]) for k in ("開盤", "最高", "最低", "收盤")] + [
            round(shares / LOTS) if shares is not None else None]
        names[code] = str(r[ix["名稱"]]).strip()
    return _slim_result(rows, names=names)


# insti/dailyTrade repeats 買進/賣出/買賣超股數 under group headers the JSON
# does not carry, so its net columns are taken by position. Two layouts, told
# apart by width and last header:
#   24 columns (2018-01-15 on, when 外資自營商 was split out):
#     2-4 外資及陸資(不含外資自營商)  5-7 外資自營商  8-10 外資及陸資合計
#     11-13 投信  14-16 自營商(自行買賣)  17-19 自營商(避險)  20-22 自營商合計
#     23 三大法人買賣超股數合計
#   16 columns (2014-12-01, the first day TPEx serves, to 2018-01-12):
#     2-4 外資及陸資  5-7 投信  8 自營淨買  9-11 自營商(自行買賣)
#     12-14 自營商(避險)  15 三大法人買賣超股數
# Each is checked by arithmetic on every row: the three nets must add up to
# the total, or the row is skipped.
TPEX_INST_LAYOUTS = (
    (24, {"foreign": 10, "trust": 13, "dealer": 22, "total": 23}),
    (16, {"foreign": 4, "trust": 7, "dealer": 8, "total": 15}),
)


def slim_tpex_inst(payload):
    fields, data = _tpex_table(payload)
    rows = {}
    cols = next((c for n, c in TPEX_INST_LAYOUTS
                 if len(fields) == n and fields[-1].startswith("三大法人")), None)
    if cols is None:
        return _slim_result(rows)
    for r in data:
        v = {k: fd.parse_num(r[i]) for k, i in cols.items()}
        parts = [v["foreign"], v["trust"], v["dealer"]]
        if None not in parts and v["total"] is not None and abs(sum(parts) - v["total"]) > 1:
            continue
        rows[str(r[0]).strip()] = parts
    return _slim_result(rows)


def slim_tpex_margin(payload):
    """margin/balance -> {code: [prev_balance, balance]} in lots, like slim_margin."""
    fields, data = _tpex_table(payload)
    prev_i = _col(fields, lambda f: f.startswith("前資餘額"))
    bal_i = _col(fields, lambda f: f == "資餘額")
    rows = {}
    if prev_i is not None and bal_i is not None:
        for r in data:
            rows[str(r[0]).strip()] = [fd.parse_num(r[prev_i]), fd.parse_num(r[bal_i])]
    return _slim_result(rows)


# TPEx drops connections from some networks outright. Each endpoint family
# tracks its own consecutive network failures so an outage on one endpoint
# (e.g. peQryDate) does not silence unrelated endpoints (quotes / alerts), and
# cache hits never reset or increment the counter.
TPEX_GIVE_UP_DAYS = 3
TPEX_HEADERS = {"Referer": "https://www.tpex.org.tw/zh-tw/index.html"}
_tpex = {"failed_days": 0, "offline": False}
_tpex_families = {}
_tpex_lock = threading.Lock()


def _new_session():
    s = requests.Session()
    s.headers.update(fd.HEADERS)
    return s


def _tpex_offline(family="quotes"):
    with _tpex_lock:
        if family == "quotes":
            return _tpex["offline"]
        return _tpex_families.get(family, {}).get("offline", False)


def _record_tpex(status, family="quotes"):
    """Update per-family circuit breaker from a fetch status ('cache' | 'ok' | 'fail')."""
    if status == "cache":
        return
    with _tpex_lock:
        st = _tpex if family == "quotes" else _tpex_families.setdefault(
            family, {"failed_days": 0, "offline": False})
        st["failed_days"] = st["failed_days"] + 1 if status == "fail" else 0
        if st["failed_days"] >= TPEX_GIVE_UP_DAYS and not st["offline"]:
            st["offline"] = True
            print(f"  !! TPEx ({family}) unreachable for {TPEX_GIVE_UP_DAYS} requests in a row; "
                  "using cached TPEx data only for the rest of this run", file=sys.stderr)


# --------------------------------------------------------------------------
# Valuation (PE / PB / dividend yield): daily whole-market tables, fetched
# across TWSE and TPEx on two threads so each exchange runs at its own rate
# limit independently (~1.5 h for a 10-year backfill instead of ~3 h).
# --------------------------------------------------------------------------

def _slim_valuation_rows(fields, data):
    """Map TWSE BWIBBU_d or TPEx peQryDate table -> {code: (pe, pb, yield)}."""
    code_i = _col(fields, lambda f: f.startswith("證券代號") or f.startswith("股票代號") or f == "代號")
    pe_i = _col(fields, lambda f: f.startswith("本益比"))
    pb_i = _col(fields, lambda f: f.startswith("股價淨值比"))
    yld_i = _col(fields, lambda f: f.startswith("殖利率"))
    if code_i is None or (pe_i is None and pb_i is None and yld_i is None):
        if data:
            raise ValueError(f"unrecognized valuation headers: {fields[:8]}")
        return _slim_result({})
    rows = {}
    for r in data:
        if code_i >= len(r):
            continue
        code = str(r[code_i]).strip()
        if not code:
            continue
        pe = fd.parse_num(r[pe_i]) if pe_i is not None and pe_i < len(r) else None
        pb = fd.parse_num(r[pb_i]) if pb_i is not None and pb_i < len(r) else None
        yld = fd.parse_num(r[yld_i]) if yld_i is not None and yld_i < len(r) else None
        # Non-positive PE/PB (loss-making or negative equity) and negative yield are gaps.
        if pe is not None and pe <= 0:
            pe = None
        if pb is not None and pb <= 0:
            pb = None
        if yld is not None and yld < 0:
            yld = None
        if pe is None and pb is None and yld is None:
            continue
        rows[code] = [pe, pb, yld]
    return _slim_result(rows)


def slim_twse_valuation(payload):
    """BWIBBU_d -> {code: [pe, pb, yield]}. Columns resolved by header (layout changed after 2017)."""
    fields = [str(f).strip() for f in payload.get("fields") or []]
    return _slim_valuation_rows(fields, payload.get("data") or [])


def slim_tpex_valuation(payload):
    """afterTrading/peQryDate -> {code: [pe, pb, yield]}."""
    fields, data = _tpex_table(payload)
    return _slim_valuation_rows(fields, data)


def fetch_twse_valuation_day(ymd, rebuild_only=False, session=None):
    p = fd.fetch("BWIBBU_d", "afterTrading/BWIBBU_d",
                 {"date": ymd, "selectType": "ALL", "response": "json"},
                 ymd, rebuild_only, slim=slim_twse_valuation, session=session)
    return (p or {}).get("rows") or {}


def fetch_tpex_valuation_day(ymd, rebuild_only=False, session=None):
    cache_only = rebuild_only or _tpex_offline("pe")
    out = {}
    p = fd.fetch("TPEX_PE", "afterTrading/peQryDate",
                 {"date": _tpex_date(ymd), "id": "", "response": "json"},
                 ymd, cache_only, slim=slim_tpex_valuation,
                 base=TPEX_BASE, headers=TPEX_HEADERS, session=session, outcome=out)
    if not cache_only:
        _record_tpex(out.get("status", "fail" if p is None else "ok"), family="pe")
    return (p or {}).get("rows") or {}


def fetch_valuations(calendar, rebuild_only=False):
    """
    {iso_date: {code: (pe, pb, yield)}} across TWSE and TPEx.
    Runs TWSE and TPEx on 2 parallel worker threads when fetching live, so
    each exchange respects its own rate limit concurrently. Interns codes and
    stores compact 3-tuples merged in place to keep peak memory low.
    """
    if not calendar:
        return {}
    t0 = time.time()
    stop = threading.Event()

    def run_exchange(label, fn):
        sess = None if rebuild_only else _new_session()
        out = {}
        fcache = {}
        intern_f = lambda v: None if v is None else fcache.setdefault(v, v)  # noqa: E731
        try:
            for i, d in enumerate(calendar, 1):
                if stop.is_set():
                    break
                out[d] = {
                    sys.intern(c): (intern_f(v[0]), intern_f(v[1]), intern_f(v[2]))
                    for c, v in fn(d.replace("-", ""), rebuild_only, session=sess).items()
                }
                if not rebuild_only and (i % 100 == 0 or i == len(calendar)):
                    print(f"  [PE/{label}] {d}  {i}/{len(calendar)}  "
                          f"{(time.time() - t0) / 60:.1f} min", flush=True)
        finally:
            fcache.clear()
            if sess is not None:
                sess.close()
        return out

    if rebuild_only:
        merged = run_exchange("TWSE", fetch_twse_valuation_day)
        tp = run_exchange("TPEx", fetch_tpex_valuation_day)
    else:
        ex = ThreadPoolExecutor(max_workers=2)
        try:
            f_tw = ex.submit(run_exchange, "TWSE", fetch_twse_valuation_day)
            f_tp = ex.submit(run_exchange, "TPEx", fetch_tpex_valuation_day)
            merged, tp = f_tw.result(), f_tp.result()
        except KeyboardInterrupt:
            stop.set()
            raise
        finally:
            ex.shutdown(wait=True)

    while tp:
        d, rows = tp.popitem()
        if rows:
            merged.setdefault(d, {}).update(rows)
    return merged


# --------------------------------------------------------------------------
# Notice (注意股) and disposition / punish (處置股) alerts: range-queried by
# month across TWSE and TPEx on two parallel threads.
# --------------------------------------------------------------------------

TAG_RE = re.compile(r"<[^>]+>")
INTERVAL_RE = re.compile(
    r"(?:每隔|每|約)\s*([0-9０-９]{1,2}|[一二兩三四五六七八九]?十[一二三四五六七八九]?|[一二兩三四五六七八九])\s*分鐘"
)
CN_DIGITS = {"一": 1, "二": 2, "兩": 2, "三": 3, "四": 4, "五": 5,
             "六": 6, "七": 7, "八": 8, "九": 9}
FW_TRANS = str.maketrans("０１２３４５６７８９", "0123456789")


def _strip_tags(raw):
    if raw is None:
        return ""
    return re.sub(r"\s+", " ", html.unescape(TAG_RE.sub(" ", str(raw)))).strip()


def _parse_cn_int(tok):
    """Parse Chinese numerals 1..99 (e.g. 二, 五, 十, 十五, 二十五, 四十五, 九十)."""
    if tok in CN_DIGITS:
        return CN_DIGITS[tok]
    if "十" in tok:
        tens, ones = tok.split("十", 1)
        return (CN_DIGITS[tens] if tens else 1) * 10 + (CN_DIGITS[ones] if ones else 0)
    return None


def _parse_punish_interval(text):
    """Extract the primary matching interval in minutes (e.g. 2, 5, 20, 25, 45), or None."""
    m = INTERVAL_RE.search(str(text or ""))
    if not m:
        return None
    tok = m.group(1)
    cn = _parse_cn_int(tok)
    if cn is not None:
        return cn if cn > 0 else None
    v = int(tok.translate(FW_TRANS))
    return v if v > 0 else None


def _parse_date_range(raw):
    """'115/11/25～115/12/01' or '115/12/22~115/12/29' -> (start_iso, end_iso)."""
    parts = re.split(r"[～~]", str(raw or "").strip())
    if len(parts) != 2:
        return None, None
    return fd.parse_twse_date(parts[0].strip()), fd.parse_twse_date(parts[1].strip())


def _slim_notice_rows(fields, data):
    """TWSE announcement/notice or TPEx bulletin/attention -> [[code, date, count, reason]]."""
    code_i = _col(fields, lambda f: f.startswith("證券代號") or f.startswith("股票代號") or f == "代號")
    date_i = _col(fields, lambda f: f == "日期" or f.startswith("公告日期") or f.startswith("公布日期"))
    cnt_i = _col(fields, lambda f: f.startswith("累計"))
    rsn_i = _col(fields, lambda f: "注意交易資訊" in f or "原因" in f)
    if code_i is None or date_i is None:
        if data:
            raise ValueError(f"unrecognized notice headers: {fields[:8]}")
        return _slim_result([])
    rows = []
    for r in data:
        if code_i >= len(r) or date_i >= len(r):
            continue
        code = str(r[code_i]).strip()
        d = fd.parse_twse_date(r[date_i])
        if not code or not d:
            continue
        cnt_v = fd.parse_num(r[cnt_i]) if cnt_i is not None and cnt_i < len(r) else None
        cnt = int(cnt_v) if cnt_v is not None else None
        reason = _strip_tags(r[rsn_i]) if rsn_i is not None and rsn_i < len(r) else ""
        rows.append([code, d, cnt, reason])
    return _slim_result(rows)


def slim_twse_notice(payload):
    fields = [str(f).strip() for f in payload.get("fields") or []]
    return _slim_notice_rows(fields, payload.get("data") or [])


def slim_tpex_notice(payload):
    fields, data = _tpex_table(payload)
    return _slim_notice_rows(fields, data)


def _slim_punish_rows(fields, data):
    """
    TWSE announcement/punish or TPEx bulletin/disposal ->
    [[code, announced, start, end, measure, condition, interval_min]].
    """
    code_i = _col(fields, lambda f: f.startswith("證券代號") or f.startswith("股票代號") or f == "代號")
    ann_i = _col(fields, lambda f: f.startswith("公布日期") or f.startswith("公告日期"))
    span_i = _col(fields, lambda f: "起迄" in f or "起訖" in f)
    meas_i = _col(fields, lambda f: f.startswith("處置措施"))
    cond_i = _col(fields, lambda f: f.startswith("處置條件") or f.startswith("處置原因"))
    body_i = _col(fields, lambda f: f.startswith("處置內容"))
    if code_i is None or span_i is None:
        if data:
            raise ValueError(f"unrecognized punish headers: {fields[:8]}")
        return _slim_result([])
    rows = []
    for r in data:
        if code_i >= len(r) or span_i >= len(r):
            continue
        code = str(r[code_i]).strip()
        if not code:
            continue
        start, end = _parse_date_range(r[span_i])
        if not start or not end:
            print(f"  !! punish {code}: unparseable date range {r[span_i]!r}", file=sys.stderr)
            continue
        ann = fd.parse_twse_date(r[ann_i]) if ann_i is not None and ann_i < len(r) else None
        measure = _strip_tags(r[meas_i]) if meas_i is not None and meas_i < len(r) else ""
        cond = _strip_tags(r[cond_i]) if cond_i is not None and cond_i < len(r) else ""
        body = _strip_tags(r[body_i]) if body_i is not None and body_i < len(r) else ""
        interval = _parse_punish_interval(body) or _parse_punish_interval(measure)
        rows.append([code, ann or start, start, end, measure, cond, interval])
    return _slim_result(rows)


def slim_twse_punish(payload):
    fields = [str(f).strip() for f in payload.get("fields") or []]
    return _slim_punish_rows(fields, payload.get("data") or [])


def slim_tpex_punish(payload):
    fields, data = _tpex_table(payload)
    return _slim_punish_rows(fields, data)


def fetch_alerts(months, rebuild_only=False):
    """
    (notices_by_code, punishes_by_code) over `months` (YYYYMM), fetched across
    TWSE and TPEx on 2 parallel threads:
      notices[code]  = [{date, count, reason}]
      punishes[code] = [{announced, start, end, measure, condition, interval}]
    """
    if not months:
        return {}, {}
    stop = threading.Event()

    def fetch_twse():
        sess = None if rebuild_only else _new_session()
        n_rows, p_rows = [], []
        try:
            for ym in months:
                if stop.is_set():
                    break
                y, m = int(ym[:4]), int(ym[4:])
                last = calendar_mod.monthrange(y, m)[1]
                params = {"startDate": f"{y:04d}{m:02d}01",
                          "endDate": f"{y:04d}{m:02d}{last:02d}", "response": "json"}
                pn = fd.fetch("TWSE_NOTICE", "announcement/notice", params,
                              ym, rebuild_only, slim=slim_twse_notice, session=sess)
                pp = fd.fetch("TWSE_PUNISH", "announcement/punish", params,
                              ym, rebuild_only, slim=slim_twse_punish, session=sess)
                n_rows.extend((pn or {}).get("rows") or [])
                p_rows.extend((pp or {}).get("rows") or [])
        finally:
            if sess is not None:
                sess.close()
        return n_rows, p_rows

    def fetch_tpex():
        sess = None if rebuild_only else _new_session()
        n_rows, p_rows = [], []
        try:
            for ym in months:
                if stop.is_set():
                    break
                cache_n = rebuild_only or _tpex_offline("alerts_notice")
                cache_p = rebuild_only or _tpex_offline("alerts_punish")
                y, m = int(ym[:4]), int(ym[4:])
                last = calendar_mod.monthrange(y, m)[1]
                params = {"startDate": f"{y:04d}/{m:02d}/01",
                          "endDate": f"{y:04d}/{m:02d}/{last:02d}", "response": "json"}
                out_n, out_p = {}, {}
                pn = fd.fetch("TPEX_NOTICE", "bulletin/attention", params,
                              ym, cache_n, slim=slim_tpex_notice,
                              base=TPEX_BASE, headers=TPEX_HEADERS, session=sess, outcome=out_n)
                pp = fd.fetch("TPEX_PUNISH", "bulletin/disposal", params,
                              ym, cache_p, slim=slim_tpex_punish,
                              base=TPEX_BASE, headers=TPEX_HEADERS, session=sess, outcome=out_p)
                if not cache_n:
                    _record_tpex(out_n.get("status", "fail" if pn is None else "ok"), family="alerts_notice")
                if not cache_p:
                    _record_tpex(out_p.get("status", "fail" if pp is None else "ok"), family="alerts_punish")
                n_rows.extend((pn or {}).get("rows") or [])
                p_rows.extend((pp or {}).get("rows") or [])
        finally:
            if sess is not None:
                sess.close()
        return n_rows, p_rows

    if rebuild_only:
        tw_n, tw_p = fetch_twse()
        tp_n, tp_p = fetch_tpex()
    else:
        ex = ThreadPoolExecutor(max_workers=2)
        try:
            f_tw = ex.submit(fetch_twse)
            f_tp = ex.submit(fetch_tpex)
            tw_n, tw_p = f_tw.result()
            tp_n, tp_p = f_tp.result()
        except KeyboardInterrupt:
            stop.set()
            raise
        finally:
            ex.shutdown(wait=True)

    # Merge same-day notices (keep max count and join distinct reasons) and
    # re-announced punishes (keep the record with the latest announced date).
    notices_map, punishes_map = {}, {}
    for code, d, cnt, reason in tw_n + tp_n:
        key = (code, d)
        cur = notices_map.get(key)
        if cur is None:
            notices_map[key] = {"date": d, "count": cnt, "reasons": [reason] if reason else []}
        else:
            if cnt is not None and (cur["count"] is None or cnt > cur["count"]):
                cur["count"] = cnt
            if reason and reason not in cur["reasons"]:
                cur["reasons"].append(reason)
    for code, ann, start, end, measure, cond, interval in tw_p + tp_p:
        key = (code, start, end)
        rec = {
            "announced": ann, "start": start, "end": end,
            "measure": measure, "condition": cond, "interval": interval,
        }
        cur = punishes_map.get(key)
        if cur is None or (ann or "") > (cur["announced"] or "") or (
            (ann or "") == (cur["announced"] or "")
            and (cur["interval"] is None and interval is not None)
        ):
            punishes_map[key] = rec

    notices, punishes = {}, {}
    for (code, _), rec in notices_map.items():
        notices.setdefault(code, []).append({
            "date": rec["date"], "count": rec["count"],
            "reason": "；".join(rec["reasons"]),
        })
    for (code, _, _), rec in punishes_map.items():
        punishes.setdefault(code, []).append(rec)
    for rows in notices.values():
        rows.sort(key=lambda r: r["date"])
    for rows in punishes.values():
        rows.sort(key=lambda r: (r["start"], r["end"]))
    return notices, punishes


def fetch_tpex_margin_warmup_day(ymd, rebuild_only=False, session=None):
    """Quotes (close only) + margin for a pre-start MarginBook warmup day."""
    d = _tpex_date(ymd)
    cache_only = rebuild_only or _tpex_offline("quotes")
    outs = [{}, {}]
    get = lambda name, path, params, slim, o: fd.fetch(  # noqa: E731
        name, path, {**params, "date": d, "response": "json"}, ymd, cache_only,
        slim=slim, base=TPEX_BASE, headers=TPEX_HEADERS, session=session, outcome=o)
    q = get("TPEX_QUOTES", "afterTrading/otc", {"type": "EW"}, slim_tpex_quotes, outs[0])
    m = get("TPEX_MARGIN", "margin/balance", {}, slim_tpex_margin, outs[1])
    if not cache_only:
        statuses = [o.get("status", "fail" if r is None else "ok") for o, r in zip(outs, (q, m))]
        if all(s == "fail" for s in statuses):
            _record_tpex("fail", family="quotes")
        elif any(s == "ok" for s in statuses):
            _record_tpex("ok", family="quotes")
    q_rows = (q or {}).get("rows") or {}
    return {c: v[3] for c, v in q_rows.items() if v[3] is not None}, (m or {}).get("rows") or {}


def fetch_margin_warmup(days, rebuild_only=False):
    """
    {iso_date: ({code: close}, {code: [prev_bal, bal]})} for pre-start sessions
    that prime MarginBook so `marginRatio` is available from the first session
    of the main window. Runs TWSE and TPEx in parallel across 2 threads.
    """
    if not days:
        return {}
    stop = threading.Event()

    def run_twse():
        sess = None if rebuild_only else _new_session()
        out = {}
        try:
            for d in days:
                if stop.is_set():
                    break
                ymd = d.replace("-", "")
                q, _ = fetch_quotes_day(ymd, rebuild_only, session=sess)
                m = fetch_margin_all_day(ymd, rebuild_only, session=sess)
                out[d] = ({c: v[3] for c, v in q.items() if v[3] is not None}, m)
        finally:
            if sess is not None:
                sess.close()
        return out

    def run_tpex():
        sess = None if rebuild_only else _new_session()
        out = {}
        try:
            for d in days:
                if stop.is_set():
                    break
                out[d] = fetch_tpex_margin_warmup_day(d.replace("-", ""), rebuild_only, session=sess)
        finally:
            if sess is not None:
                sess.close()
        return out

    if rebuild_only:
        tw, tp = run_twse(), run_tpex()
    else:
        ex = ThreadPoolExecutor(max_workers=2)
        try:
            f_tw = ex.submit(run_twse)
            f_tp = ex.submit(run_tpex)
            tw, tp = f_tw.result(), f_tp.result()
        except KeyboardInterrupt:
            stop.set()
            raise
        finally:
            ex.shutdown(wait=True)

    merged = {}
    for d in days:
        q1, m1 = tw.get(d, ({}, {}))
        q2, m2 = tp.get(d, ({}, {}))
        merged[d] = ({**q1, **q2}, {**m1, **m2})
    return merged


def fetch_tpex_day(ymd, rebuild_only=False):
    """-> (quotes, names, inst, margin) for one session, shaped like the TWSE ones."""
    d = _tpex_date(ymd)
    cache_only = rebuild_only or _tpex_offline("quotes")
    outs = [{}, {}, {}]
    get = lambda name, path, params, slim, o: fd.fetch(  # noqa: E731
        name, path, {**params, "date": d, "response": "json"}, ymd, cache_only,
        slim=slim, base=TPEX_BASE, headers=TPEX_HEADERS, outcome=o)
    q = get("TPEX_QUOTES", "afterTrading/otc", {"type": "EW"}, slim_tpex_quotes, outs[0])
    i = get("TPEX_INST", "insti/dailyTrade", {"type": "Daily", "sect": "AL"}, slim_tpex_inst, outs[1])
    m = get("TPEX_MARGIN", "margin/balance", {}, slim_tpex_margin, outs[2])
    if not cache_only:
        statuses = [o.get("status", "fail" if r is None else "ok") for o, r in zip(outs, (q, i, m))]
        if all(s == "fail" for s in statuses):
            _record_tpex("fail", family="quotes")
        elif any(s == "ok" for s in statuses):
            _record_tpex("ok", family="quotes")
    q, i, m = q or {}, i or {}, m or {}
    return q.get("rows") or {}, q.get("names") or {}, i.get("rows") or {}, m.get("rows") or {}


# The quote table of each exchange, by cache endpoint. fetch_stocks.py takes its
# universe from the latest session's quotes, so an exchange whose table is
# missing there has none of its stocks rebuilt (and its tracked ones lack the
# day) until a later run fetches it. A failed fetch caches nothing, so the
# next run asks again.
QUOTE_ENDPOINTS = {"TWSE": "MI_INDEX", "TPEx": "TPEX_QUOTES"}


def missing_quotes(ymd):
    """
    Exchanges with no quotes cached for session `ymd` (YYYYMMDD): never
    fetched, every attempt failed, or not published yet. Reads the cache only.
    """
    out = []
    for exchange, endpoint in QUOTE_ENDPOINTS.items():
        p = fd.read_cache(os.path.join(fd.RAW_DIR, endpoint, f"{ymd}.json"))
        if not (p or {}).get("rows"):
            out.append(exchange)
    return out
