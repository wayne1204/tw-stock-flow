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
from datetime import date
import html
import json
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
    T86 -> {"rows": {code: [foreign, trust, dealer]}, "_v": 2,
    "dealerSplit": {code: [dealer_prop, dealer_hedge]}} in shares.

    Columns are located by header name, not position: TWSE inserted the
    外資自營商 columns in late 2017, shifting everything after them. Foreign
    is 外陸資 + 外資自營商, matching the market-level series in fetch_data.py.
    """
    fields = payload.get("fields") or []
    fgn = _col(fields, lambda f: f.startswith("外陸資買賣超") or f.startswith("外資買賣超"))
    fgn_dealer = _col(fields, lambda f: f.startswith("外資自營商買賣超"))
    trust = _col(fields, lambda f: f.startswith("投信買賣超"))
    dealer = _col(fields, lambda f: f.startswith("自營商買賣超") and "(" not in f)
    dealer_prop = _col(fields, lambda f: f.startswith("自營商買賣超") and "自行買賣" in f)
    dealer_hedge = _col(fields, lambda f: f.startswith("自營商買賣超") and "避險" in f)
    rows, dealer_split = {}, {}
    for r in payload.get("data") or []:
        code = str(r[0]).strip()

        def num(i):
            return fd.parse_num(r[i]) if i is not None and i < len(r) else None

        f = num(fgn)
        fdlr = num(fgn_dealer)
        if f is not None and fdlr is not None:
            f += fdlr
        rows[code] = [f, num(trust), num(dealer)]
        dp, dh = num(dealer_prop), num(dealer_hedge)
        if dp is not None or dh is not None:
            dealer_split[code] = [dp, dh]
    return _slim_result(rows, _v=2, dealerSplit=dealer_split)


def slim_margin(payload):
    """
    MI_MARGN (selectType=ALL) -> {
        "rows": {code: [prev_balance, balance]},
        "_v": 2,
        "credit": {code: [margin_quota, short_prev, short_bal, short_quota, note]},
    } in lots.
    """
    rows, credit = {}, {}
    for t in payload.get("tables") or []:
        fields = [str(f).strip() for f in t.get("fields") or []]
        if not fields or fields[0] != "代號":
            continue
        # 融資 comes first: 買進 賣出 現金償還 前日餘額 今日餘額 次一營業日限額; 融券 follows.
        prev_cols = [i for i, f in enumerate(fields) if f == "前日餘額"]
        bal_cols = [i for i, f in enumerate(fields) if f == "今日餘額"]
        quota_cols = [i for i, f in enumerate(fields) if f == "次一營業日限額"]
        note_i = _col(fields, lambda f: f in ("註記", "備註"))
        prev_i = prev_cols[0] if prev_cols else None
        bal_i = bal_cols[0] if bal_cols else None
        m_quota_i = quota_cols[0] if quota_cols else None
        s_prev_i = prev_cols[1] if len(prev_cols) > 1 else None
        s_bal_i = bal_cols[1] if len(bal_cols) > 1 else None
        s_quota_i = quota_cols[1] if len(quota_cols) > 1 else None
        for r in t.get("data") or []:
            if prev_i is None or bal_i is None or len(r) <= bal_i:
                continue
            code = str(r[0]).strip()
            rows[code] = [fd.parse_num(r[prev_i]), fd.parse_num(r[bal_i])]
            num = lambda idx: fd.parse_num(r[idx]) if idx is not None and idx < len(r) else None  # noqa: E731
            note = str(r[note_i]).strip() if note_i is not None and note_i < len(r) else ""
            credit[code] = [
                num(m_quota_i), num(s_prev_i), num(s_bal_i), num(s_quota_i),
                note or None,
            ]
    return _slim_result(rows, _v=2, credit=credit)


def fetch_t86_day(ymd, rebuild_only=False, min_version=None):
    p = fd.fetch("T86", "fund/T86",
                 {"date": ymd, "selectType": "ALLBUT0999", "response": "json"},
                 ymd, rebuild_only, slim=slim_t86, min_version=min_version)
    return (p or {}).get("rows") or {}


def fetch_t86_detail_day(ymd, rebuild_only=False, session=None, min_version=None):
    p = fd.fetch("T86", "fund/T86",
                 {"date": ymd, "selectType": "ALLBUT0999", "response": "json"},
                 ymd, rebuild_only, slim=slim_t86, session=session,
                 min_version=min_version)
    p = p or {}
    return p.get("rows") or {}, p.get("dealerSplit") or {}


def fetch_margin_all_day(ymd, rebuild_only=False, session=None, min_version=None):
    p = fd.fetch("MI_MARGN_ALL", "marginTrading/MI_MARGN",
                 {"date": ymd, "selectType": "ALL", "response": "json"},
                 ymd, rebuild_only, slim=slim_margin, session=session,
                 min_version=min_version)
    return (p or {}).get("rows") or {}


def fetch_margin_all_detail_day(ymd, rebuild_only=False, session=None, min_version=None):
    p = fd.fetch("MI_MARGN_ALL", "marginTrading/MI_MARGN",
                 {"date": ymd, "selectType": "ALL", "response": "json"},
                 ymd, rebuild_only, slim=slim_margin, session=session,
                 min_version=min_version)
    p = p or {}
    return p.get("rows") or {}, p.get("credit") or {}


def slim_quotes(payload):
    """
    MI_INDEX (type=ALLBUT0999) -> {"rows": {code: [open, high, low, close, lots]},
    "names": {code: name}, "refs": {code: prev_ref}, "_v": 2}.
    The quote table is found by its header, among the index and statistics
    tables that share the payload.
    """
    rows, names, refs, x_codes = {}, {}, {}, []
    for t in payload.get("tables") or []:
        fields = [str(f) for f in t.get("fields") or []]
        if "證券代號" not in fields or "收盤價" not in fields:
            continue
        ix = {k: fields.index(k) for k in ("證券代號", "證券名稱", "成交股數",
                                            "開盤價", "最高價", "最低價", "收盤價",
                                            "漲跌(+/-)", "漲跌價差")
              if k in fields}
        for r in t.get("data") or []:
            code = str(r[ix["證券代號"]]).strip()
            num = lambda k: fd.parse_num(r[ix[k]]) if k in ix and ix[k] < len(r) else None  # noqa: E731
            shares = num("成交股數")
            close = num("收盤價")
            rows[code] = [num("開盤價"), num("最高價"), num("最低價"), close,
                          round(shares / LOTS) if shares is not None else None]
            if "證券名稱" in ix and ix["證券名稱"] < len(r):
                names[code] = str(r[ix["證券名稱"]]).strip()
            if close is not None and "漲跌(+/-)" in ix and "漲跌價差" in ix:
                sign_str = str(r[ix["漲跌(+/-)"]]) if ix["漲跌(+/-)"] < len(r) else ""
                if "X" in sign_str:
                    x_codes.append(code)
                else:
                    diff = num("漲跌價差")
                    sign = -1 if "-" in sign_str else 1 if "+" in sign_str else 0 if diff == 0 else None
                    if diff is not None and sign is not None:
                        ref = round(close - sign * diff, 4)
                        if ref > 0:
                            refs[code] = ref
    extra = {"_v": 2, "names": names}
    if refs:
        extra["refs"] = refs
    if x_codes:
        extra["xCodes"] = x_codes
    return _slim_result(rows, **extra)


def fetch_quotes_day(ymd, rebuild_only=False, session=None, min_version=None):
    p = fd.fetch("MI_INDEX", "afterTrading/MI_INDEX",
                 {"date": ymd, "type": "ALLBUT0999", "response": "json"},
                 ymd, rebuild_only, slim=slim_quotes, session=session,
                 min_version=min_version)
    return (p or {}).get("rows") or {}, (p or {}).get("names") or {}


def fetch_quotes_detail_day(ymd, rebuild_only=False, session=None, min_version=None):
    p = fd.fetch("MI_INDEX", "afterTrading/MI_INDEX",
                 {"date": ymd, "type": "ALLBUT0999", "response": "json"},
                 ymd, rebuild_only, slim=slim_quotes, session=session,
                 min_version=min_version)
    p = p or {}
    return p.get("rows") or {}, p.get("names") or {}, p.get("refs") or {}, set(p.get("xCodes") or ())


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
    diff_i = _col(fields, lambda f: f.startswith("漲跌"))
    rows, names, refs = {}, {}, {}
    if None in ix.values():
        if data:
            raise ValueError(f"unrecognized TPEx quote headers: {fields[:8]}")
        return _slim_result(rows)
    for r in data:
        code = str(r[ix["代號"]]).strip()
        shares = fd.parse_num(r[ix["成交股數"]])
        close = fd.parse_num(r[ix["收盤"]])
        rows[code] = [fd.parse_num(r[ix[k]]) for k in ("開盤", "最高", "最低")] + [
            close, round(shares / LOTS) if shares is not None else None]
        names[code] = str(r[ix["名稱"]]).strip()
        if close is not None and diff_i is not None and diff_i < len(r):
            diff = fd.parse_num(r[diff_i])
            if diff is not None:
                ref = round(close - diff, 4)
                if ref > 0:
                    refs[code] = ref
    extra = {"_v": 2, "names": names}
    if refs:
        extra["refs"] = refs
    return _slim_result(rows, **extra)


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
    (24, {"foreign": 10, "trust": 13, "dealer": 22, "total": 23, "prop": 16, "hedge": 19}),
    (16, {"foreign": 4, "trust": 7, "dealer": 8, "total": 15, "prop": 11, "hedge": 14}),
)


def slim_tpex_inst(payload):
    fields, data = _tpex_table(payload)
    rows, dealer_split = {}, {}
    cols = next((c for n, c in TPEX_INST_LAYOUTS
                 if len(fields) == n and fields[-1].startswith("三大法人")), None)
    if cols is None:
        return _slim_result(rows)
    for r in data:
        v = {k: fd.parse_num(r[i]) for k, i in cols.items() if i < len(r)}
        parts = [v.get("foreign"), v.get("trust"), v.get("dealer")]
        if None not in parts and v.get("total") is not None and abs(sum(parts) - v["total"]) > 1:
            continue
        code = str(r[0]).strip()
        rows[code] = parts
        prop, hedge, dlr = v.get("prop"), v.get("hedge"), v.get("dealer")
        if (prop is not None and hedge is not None
                and (dlr is None or abs((prop + hedge) - dlr) <= 1)):
            dealer_split[code] = [prop, hedge]
    return _slim_result(rows, _v=2, dealerSplit=dealer_split)


def slim_tpex_margin(payload):
    """
    margin/balance -> {
        "rows": {code: [prev_balance, balance]},
        "_v": 2,
        "credit": {code: [margin_quota, short_prev, short_bal, short_quota, note]},
        "marketMarginYi": float | None,
    } in lots, like slim_margin.
    """
    fields, data = _tpex_table(payload)
    prev_i = _col(fields, lambda f: f.startswith("前資餘額"))
    bal_i = _col(fields, lambda f: f == "資餘額")
    m_quota_i = _col(fields, lambda f: f.startswith("資限額"))
    s_prev_i = _col(fields, lambda f: f.startswith("前券餘額"))
    s_bal_i = _col(fields, lambda f: f == "券餘額" or (f.startswith("券餘額") and not f.startswith("前券")))
    s_quota_i = _col(fields, lambda f: f.startswith("券限額"))
    note_i = _col(fields, lambda f: f.startswith("備註") or f.startswith("註記"))
    rows, credit = {}, {}
    if prev_i is not None and bal_i is not None:
        for r in data:
            if len(r) <= bal_i:
                continue
            code = str(r[0]).strip()
            rows[code] = [fd.parse_num(r[prev_i]), fd.parse_num(r[bal_i])]
            num = lambda idx: fd.parse_num(r[idx]) if idx is not None and idx < len(r) else None  # noqa: E731
            note = str(r[note_i]).strip() if note_i is not None and note_i < len(r) else ""
            credit[code] = [
                num(m_quota_i), num(s_prev_i), num(s_bal_i), num(s_quota_i),
                note or None,
            ]
    market_margin_yi = None
    for t in payload.get("tables") or []:
        for srow in t.get("summary") or []:
            if not isinstance(srow, list):
                continue
            lbl_i = next((i for i in range(min(2, len(srow))) if "融資金" in str(srow[i])), None)
            if lbl_i is not None and len(srow) > lbl_i + 5:
                val = fd.parse_num(srow[lbl_i + 5])
                if val is not None:
                    market_margin_yi = round(val / 1e5, 2)
                    break
        if market_margin_yi is not None:
            break
    extra = {"_v": 2, "credit": credit}
    if market_margin_yi is not None:
        extra["marketMarginYi"] = market_margin_yi
    return _slim_result(rows, **extra)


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


def fetch_tpex_detail_day(ymd, rebuild_only=False, session=None, min_version=None):
    """Fetch TPEx quotes, inst (incl. dealerSplit), and margin (incl. credit + marketMarginYi)."""
    d = _tpex_date(ymd)
    cache_only = rebuild_only or _tpex_offline("quotes")
    outs = [{}, {}, {}]
    get = lambda name, path, params, slim, o, mv=None: fd.fetch(  # noqa: E731
        name, path, {**params, "date": d, "response": "json"}, ymd, cache_only,
        slim=slim, base=TPEX_BASE, headers=TPEX_HEADERS, session=session,
        outcome=o, min_version=mv)
    q = get("TPEX_QUOTES", "afterTrading/otc", {"type": "EW"}, slim_tpex_quotes, outs[0], min_version)
    i = get("TPEX_INST", "insti/dailyTrade", {"type": "Daily", "sect": "AL"},
            slim_tpex_inst, outs[1], min_version)
    m = get("TPEX_MARGIN", "margin/balance", {}, slim_tpex_margin, outs[2], min_version)
    if not cache_only:
        statuses = [o.get("status", "fail" if r is None else "ok") for o, r in zip(outs, (q, i, m))]
        if all(s == "fail" for s in statuses):
            _record_tpex("fail", family="quotes")
        elif any(s == "ok" for s in statuses):
            _record_tpex("ok", family="quotes")
    q, i, m = q or {}, i or {}, m or {}
    return {
        "quotes": q.get("rows") or {},
        "names": q.get("names") or {},
        "refs": q.get("refs") or {},
        "inst": i.get("rows") or {},
        "dealerSplit": i.get("dealerSplit") or {},
        "margin": m.get("rows") or {},
        "credit": m.get("credit") or {},
        "marketMarginYi": m.get("marketMarginYi"),
    }


def fetch_tpex_day(ymd, rebuild_only=False, min_version=None):
    """-> (quotes, names, inst, margin) for one session, shaped like the TWSE ones."""
    res = fetch_tpex_detail_day(ymd, rebuild_only=rebuild_only, min_version=min_version)
    return res["quotes"], res["names"], res["inst"], res["margin"]


# --------------------------------------------------------------------------
# Securities Lending Short-Sale (借券賣出): TWT93U (TWSE) & margin/sbl (TPEx)
# --------------------------------------------------------------------------

def _unit_divisor(fields, col_i):
    """Return 1 when headers specify lots (張), else LOTS (1000) for shares (股)."""
    if col_i is not None and col_i < len(fields):
        h = fields[col_i]
        if "張" in h and "股" not in h:
            return 1
        if "股" in h:
            return LOTS
    if any("張" in f and "股" not in f for f in fields):
        return 1
    return LOTS


def _slim_sbl_rows(fields, data):
    """
    Parse TWSE TWT93U or TPEx margin/sbl -> {"rows": {code: [sell_lots, bal_lots, quota_lots]}}.
    Dynamically checks `股` vs `張` in headers and converts to lots (張).
    """
    code_i = _col(fields, lambda f: f == "代號" or f.startswith("證券代號") or f.startswith("股票代號"))
    sell_i = _col(fields, lambda f: "當日賣出" in f)
    # Two balance groups exist: 1st is 融券, 2nd is 借券賣出. Prefer the one after 當日賣出.
    bal_i = None
    for idx, f in enumerate(fields):
        if "當日餘額" in f or "餘額" in f:
            if sell_i is None or idx > sell_i:
                bal_i = idx
                if "當日餘額" in f:
                    break
    if bal_i is None:
        bal_cols = [i for i, f in enumerate(fields) if "當日餘額" in f]
        bal_i = bal_cols[-1] if bal_cols else None
    quota_i = _col(fields, lambda f: "次一營業日可" in f and "限額" in f)
    if quota_i is None:
        quota_cols = [i for i, f in enumerate(fields) if "限額" in f]
        quota_i = quota_cols[-1] if quota_cols else None
    if code_i is None or (sell_i is None and bal_i is None):
        if data:
            raise ValueError(f"unrecognized SBL headers: {fields[:8]}")
        return _slim_result({})

    div_sell = _unit_divisor(fields, sell_i)
    div_bal = _unit_divisor(fields, bal_i)
    div_quota = _unit_divisor(fields, quota_i)
    rows = {}
    for r in data:
        if code_i >= len(r):
            continue
        code = str(r[code_i]).strip()
        if not code:
            continue

        def to_lots(idx, div):
            if idx is None or idx >= len(r):
                return None
            v = fd.parse_num(r[idx])
            return round(v / div) if v is not None else None

        entry = [to_lots(sell_i, div_sell), to_lots(bal_i, div_bal), to_lots(quota_i, div_quota)]
        if any(x is not None for x in entry):
            rows[code] = entry
    return _slim_result(rows, _v=2)


def slim_twse_sbl(payload):
    fields = [str(f).strip() for f in payload.get("fields") or []]
    return _slim_sbl_rows(fields, payload.get("data") or [])


def slim_tpex_sbl(payload):
    fields, data = _tpex_table(payload)
    return _slim_sbl_rows(fields, data)


def fetch_twse_sbl_day(ymd, rebuild_only=False, session=None):
    p = fd.fetch("TWT93U", "marginTrading/TWT93U",
                 {"date": ymd, "response": "json"},
                 ymd, rebuild_only, slim=slim_twse_sbl, session=session)
    return (p or {}).get("rows") or {}


def fetch_tpex_sbl_day(ymd, rebuild_only=False, session=None):
    cache_only = rebuild_only or _tpex_offline("sbl")
    out = {}
    p = fd.fetch("TPEX_SBL", "margin/sbl",
                 {"date": _tpex_date(ymd), "response": "json"},
                 ymd, cache_only, slim=slim_tpex_sbl,
                 base=TPEX_BASE, headers=TPEX_HEADERS, session=session, outcome=out)
    if not cache_only:
        _record_tpex(out.get("status", "fail" if p is None else "ok"), family="sbl")
    return (p or {}).get("rows") or {}


def fetch_sbl_day(ymd, rebuild_only=False):
    return {**fetch_twse_sbl_day(ymd, rebuild_only), **fetch_tpex_sbl_day(ymd, rebuild_only)}


# --------------------------------------------------------------------------
# Day-Trading (當日沖銷): TWTB4U (TWSE) & intraday/stat (TPEx)
# --------------------------------------------------------------------------

def _slim_daytrade(payload):
    """
    Parse TWSE dayTrading/TWTB4U or TPEx intraday/stat ->
    {"rows": {code: dt_lots}, "marketPct": float|None, "_v": 2}.
    """
    market_pct = None
    rows = {}
    for t in payload.get("tables") or []:
        fields = [str(f).strip() for f in t.get("fields") or []]
        data = t.get("data") or []
        if not fields or not data:
            continue
        pct_i = _col(fields, lambda f: "成交股數占市場比重" in f or "成交股數佔市場比重" in f)
        if pct_i is None:
            pct_i = _col(fields, lambda f: "占市場比重" in f or "佔市場比重" in f)
        if pct_i is not None and _col(fields, lambda f: "代號" in f) is None:
            raw_pct = str(data[0][pct_i]).strip().rstrip("%") if pct_i < len(data[0]) else ""
            market_pct = fd.parse_num(raw_pct)
            continue
        code_i = _col(fields, lambda f: f.startswith("證券代號") or f.startswith("股票代號") or f == "代號")
        vol_i = _col(fields, lambda f: "當日沖銷" in f and ("股數" in f or "張數" in f))
        if vol_i is None:
            vol_i = _col(fields, lambda f: "成交" in f and ("股數" in f or "張數" in f))
        if code_i is not None and vol_i is not None:
            div = _unit_divisor(fields, vol_i)
            for r in data:
                if code_i >= len(r) or vol_i >= len(r):
                    continue
                code = str(r[code_i]).strip()
                v = fd.parse_num(r[vol_i])
                if code and v is not None:
                    rows[code] = round(v / div)
        else:
            raise ValueError(f"unrecognized daytrade headers: {fields[:8]}")
    extra = {"_v": 2}
    if market_pct is not None:
        extra["marketPct"] = market_pct
    return _slim_result(rows, **extra)


slim_twse_daytrade = _slim_daytrade
slim_tpex_daytrade = _slim_daytrade


def fetch_twse_daytrade_day(ymd, rebuild_only=False, session=None):
    p = fd.fetch("TWTB4U", "dayTrading/TWTB4U",
                 {"date": ymd, "selectType": "All", "response": "json"},
                 ymd, rebuild_only, slim=slim_twse_daytrade, session=session)
    p = p or {}
    return p.get("rows") or {}, p.get("marketPct")


def fetch_tpex_daytrade_day(ymd, rebuild_only=False, session=None):
    cache_only = rebuild_only or _tpex_offline("daytrade")
    out = {}
    p = fd.fetch("TPEX_DAYTRADE", "intraday/stat",
                 {"type": "Daily", "date": _tpex_date(ymd), "response": "json"},
                 ymd, cache_only, slim=slim_tpex_daytrade,
                 base=TPEX_BASE, headers=TPEX_HEADERS, session=session, outcome=out)
    if not cache_only:
        _record_tpex(out.get("status", "fail" if p is None else "ok"), family="daytrade")
    p = p or {}
    return p.get("rows") or {}, p.get("marketPct")


def fetch_daytrade_day(ymd, rebuild_only=False):
    tw_rows, tw_pct = fetch_twse_daytrade_day(ymd, rebuild_only)
    tp_rows, tp_pct = fetch_tpex_daytrade_day(ymd, rebuild_only)
    return {**tw_rows, **tp_rows}, tw_pct, tp_pct


# --------------------------------------------------------------------------
# Foreign Shareholding % (外資持股比率): MI_QFIIS (TWSE) & insti/qfii (TPEx)
# --------------------------------------------------------------------------

def _slim_qfii_rows(fields, data):
    code_i = _col(fields, lambda f: f.startswith("證券代號") or f.startswith("股票代號") or f == "代號")
    hold_i = _col(fields, lambda f: "全體外資及陸資持股比率" in f or "僑外資及陸資持股比率" in f
                  or "目前持股比率" in f or "持股比率" in f)
    limit_i = _col(fields, lambda f: "共用法令投資上限比率" in f or "法令投資上限比率" in f
                   or "投資上限比率" in f)
    if code_i is None or hold_i is None:
        if data:
            raise ValueError(f"unrecognized QFII headers: {fields[:8]}")
        return _slim_result({})
    rows = {}
    for r in data:
        if code_i >= len(r):
            continue
        code = str(r[code_i]).strip()
        if not code:
            continue

        def pct(idx):
            if idx is None or idx >= len(r) or r[idx] is None:
                return None
            return fd.parse_num(str(r[idx]).strip().rstrip("%"))

        hold, lim = pct(hold_i), pct(limit_i)
        if hold is not None or lim is not None:
            rows[code] = [hold, lim]
    return _slim_result(rows, _v=2)


def slim_twse_qfii(payload):
    fields = [str(f).strip() for f in payload.get("fields") or []]
    return _slim_qfii_rows(fields, payload.get("data") or [])


def slim_tpex_qfii(payload):
    fields, data = _tpex_table(payload)
    return _slim_qfii_rows(fields, data)


def fetch_twse_qfii_day(ymd, rebuild_only=False, session=None):
    p = fd.fetch("MI_QFIIS", "fund/MI_QFIIS",
                 {"date": ymd, "selectType": "ALLBUT0999", "response": "json"},
                 ymd, rebuild_only, slim=slim_twse_qfii, session=session)
    return (p or {}).get("rows") or {}


def fetch_tpex_qfii_day(ymd, rebuild_only=False, session=None):
    cache_only = rebuild_only or _tpex_offline("qfii")
    out = {}
    p = fd.fetch("TPEX_QFII", "insti/qfii",
                 {"date": _tpex_date(ymd), "response": "json"},
                 ymd, cache_only, slim=slim_tpex_qfii,
                 base=TPEX_BASE, headers=TPEX_HEADERS, session=session, outcome=out)
    if not cache_only:
        _record_tpex(out.get("status", "fail" if p is None else "ok"), family="qfii")
    return (p or {}).get("rows") or {}


def fetch_qfii_day(ymd, rebuild_only=False):
    return {**fetch_twse_qfii_day(ymd, rebuild_only), **fetch_tpex_qfii_day(ymd, rebuild_only)}


# --------------------------------------------------------------------------
# OpenAPI snapshots: Altered Trading (全額交割), TPEx Index OHLC, Sector Map
# --------------------------------------------------------------------------

TWSE_OPENAPI = "https://openapi.twse.com.tw/v1"
TPEX_OPENAPI = "https://www.tpex.org.tw/openapi/v1"


def _fetch_openapi_list(url, headers=None):
    """Fetch a JSON array from TWSE/TPEx OpenAPI with retry/backoff."""
    delay = 2.0
    last_err = None
    for attempt in range(fd.MAX_RETRIES):
        try:
            fd._stat_inc("requests")
            r = fd.SESSION.get(url, timeout=30, headers=headers)
            if r.status_code == 429 or r.status_code >= 500:
                raise requests.HTTPError(f"HTTP {r.status_code}")
            r.raise_for_status()
            body = r.text.lstrip()
            if body.startswith("<"):
                raise ValueError("got HTML instead of JSON")
            data = json.loads(body)
            if not isinstance(data, list):
                raise ValueError(f"expected JSON list, got {type(data).__name__}")
            time.sleep(fd.SLEEP_BASE)
            return data, "ok"
        except Exception as err:  # noqa: BLE001
            last_err = err
            fd._stat_inc("retries")
            if attempt < fd.MAX_RETRIES - 1:
                time.sleep(delay)
                delay *= 2
    print(f"  !! OpenAPI {url} failed after {fd.MAX_RETRIES} attempts: {last_err}",
          file=sys.stderr)
    return None, "fail"


def _latest_cached_file(endpoint):
    d = os.path.join(fd.RAW_DIR, endpoint)
    if not os.path.isdir(d):
        return None
    files = sorted((f for f in os.listdir(d) if f.endswith(".json")), reverse=True)
    for name in files:
        p = fd.read_cache(os.path.join(d, name))
        if p is not None:
            return p
    return None


def fetch_altered_snapshot(today_ymd=None, rebuild_only=False):
    """
    Current altered-trading / full-delivery stock codes from:
      - TWSE openapi/v1/exchangeReport/TWT85U
      - TPEx openapi/v1/tpex_cmode (AlteredTrading == 'Ｙ'/'Y')
    Cached once per day under TWSE_ALTERED/<YYYYMMDD>.json & TPEX_ALTERED/<YYYYMMDD>.json.
    Returns None when neither exchange has live data or cached snapshot.
    """
    today_ymd = today_ymd or date.today().strftime("%Y%m%d")
    today_iso = fd.parse_twse_date(today_ymd) or date.today().isoformat()
    codes = set()
    got_any = False

    for endpoint, url, is_tpex in (
        ("TWSE_ALTERED", f"{TWSE_OPENAPI}/exchangeReport/TWT85U", False),
        ("TPEX_ALTERED", f"{TPEX_OPENAPI}/tpex_cmode", True),
    ):
        cp = fd._cache_path(endpoint, today_ymd)
        cached = fd.read_cache(cp)
        if cached is not None and (rebuild_only or cached.get("_fetchedOn") == today_iso):
            fd._stat_inc("cache_hits")
            codes.update(cached.get("codes") or ())
            got_any = True
            continue
        if rebuild_only or (is_tpex and _tpex_offline("altered")):
            fallback = cached or _latest_cached_file(endpoint)
            if fallback is not None:
                codes.update(fallback.get("codes") or ())
                got_any = True
            continue

        data, status = _fetch_openapi_list(url, headers=TPEX_HEADERS if is_tpex else None)
        if is_tpex:
            _record_tpex(status, family="altered")
        if data is not None:
            found = set()
            for r in data:
                if not isinstance(r, dict):
                    continue
                if is_tpex:
                    if str(r.get("AlteredTrading", "")).strip() not in ("Y", "Ｙ"):
                        continue
                    code = str(r.get("SecuritiesCompanyCode") or r.get("Code") or "").strip()
                else:
                    code = str(r.get("Code") or r.get("SecuritiesCompanyCode") or "").strip()
                if code:
                    found.add(code)
            fd.write_atomic(cp, json.dumps(
                {"_fetchedOn": today_iso, "codes": sorted(found)}, ensure_ascii=False))
            codes.update(found)
            got_any = True
        else:
            fallback = cached or _latest_cached_file(endpoint)
            if fallback is not None:
                codes.update(fallback.get("codes") or ())
                got_any = True
    return codes if got_any else None


# --------------------------------------------------------------------------
# TPEx Index (afterTrading/tradingIndex monthly + openapi/v1/tpex_index OHLC)
# --------------------------------------------------------------------------

def slim_tpex_index(payload):
    """afterTrading/tradingIndex -> {"rows": {iso_date: [close, turnover_yi]}, "_v": 2}."""
    fields, data = _tpex_table(payload)
    date_i = _col(fields, lambda f: f == "日期")
    val_i = _col(fields, lambda f: f.startswith("金額") or f.startswith("成交金額"))
    close_i = _col(fields, lambda f: f.startswith("櫃買指數"))
    rows = {}
    if date_i is None or close_i is None:
        if data:
            raise ValueError(f"unrecognized TPEx index headers: {fields[:8]}")
        return _slim_result(rows)
    val_div = 1e8 if (val_i is not None and "元" in fields[val_i] and "仟" not in fields[val_i]) else 1e5
    for r in data:
        if date_i >= len(r) or close_i >= len(r):
            continue
        d = fd.parse_twse_date(r[date_i])
        close = fd.parse_num(r[close_i])
        if not d or close is None:
            continue
        amt = fd.parse_num(r[val_i]) if val_i is not None and val_i < len(r) else None
        rows[d] = [close, round(amt / val_div, 2) if amt is not None else None]
    return _slim_result(rows, _v=2)


def fetch_tpex_index_month(ym, rebuild_only=False):
    """{iso_date: {"tpexClose": float, "tpexTurnoverYi": float|None}} for one YYYYMM."""
    cache_only = rebuild_only or _tpex_offline("tpex_index_m")
    out = {}
    p = fd.fetch("TPEX_INDEX", "afterTrading/tradingIndex",
                 {"date": _tpex_date(ym + "01"), "response": "json"},
                 ym, cache_only, slim=slim_tpex_index,
                 base=TPEX_BASE, headers=TPEX_HEADERS, outcome=out)
    if not cache_only:
        _record_tpex(out.get("status", "fail" if p is None else "ok"), family="tpex_index_m")
    rows = (p or {}).get("rows") or {}
    return {d: {"tpexClose": v[0], "tpexTurnoverYi": v[1]} for d, v in rows.items()}


def slim_tpex_index_ohlc(payload):
    """indexInfo/inx (monthly) -> {"rows": {iso_date: [open, high, low, close]}, "_v": 2}."""
    fields, data = _tpex_table(payload)
    date_i = _col(fields, lambda f: f == "日期")
    open_i = _col(fields, lambda f: f.startswith("開市") or f.startswith("開盤"))
    high_i = _col(fields, lambda f: f.startswith("最高"))
    low_i = _col(fields, lambda f: f.startswith("最低"))
    close_i = _col(fields, lambda f: f.startswith("收市") or f.startswith("收盤"))
    rows = {}
    if None in (date_i, open_i, high_i, low_i, close_i):
        if data:
            raise ValueError(f"unrecognized TPEx index OHLC headers: {fields[:8]}")
        return _slim_result(rows)
    for r in data:
        if max(date_i, open_i, high_i, low_i, close_i) >= len(r):
            continue
        d = fd.parse_twse_date(r[date_i])
        if not d:
            continue
        o, h, lo, c = (fd.parse_num(r[i]) for i in (open_i, high_i, low_i, close_i))
        if c is not None or o is not None:
            rows[d] = [o, h, lo, c]
    return _slim_result(rows, _v=2)


def fetch_tpex_index_ohlc_month(ym, rebuild_only=False):
    """{iso_date: {"tpexOpen": o, "tpexHigh": h, "tpexLow": l, "tpexClose": c}} for one YYYYMM."""
    cache_only = rebuild_only or _tpex_offline("tpex_index_ohlc_m")
    out = {}
    p = fd.fetch("TPEX_INDEX_OHLC_M", "indexInfo/inx",
                 {"date": _tpex_date(ym + "01"), "response": "json"},
                 ym, cache_only, slim=slim_tpex_index_ohlc,
                 base=TPEX_BASE, headers=TPEX_HEADERS, outcome=out)
    if not cache_only:
        _record_tpex(out.get("status", "fail" if p is None else "ok"), family="tpex_index_ohlc_m")
    rows = (p or {}).get("rows") or {}
    return {
        d: {"tpexOpen": v[0], "tpexHigh": v[1], "tpexLow": v[2], "tpexClose": v[3]}
        for d, v in rows.items()
    }


def fetch_tpex_index_ohlc(rebuild_only=False, today=None):
    """
    Recent TPEx index OHLC snapshot from openapi/v1/tpex_index.
    Returns {iso_date: {"tpexOpen": o, "tpexHigh": h, "tpexLow": l, "tpexClose": c}}.
    """
    today = today or date.today()
    today_iso = today.isoformat()
    cp = fd._cache_path("TPEX_INDEX_OHLC", "latest")
    cached = fd.read_cache(cp)
    cached_rows = (cached or {}).get("rows") or {}
    fresh_today = (
        cached is not None
        and cached.get("_fetchedOn") == today_iso
        and (today_iso in cached_rows or today.weekday() >= 5)
    )
    if cached is not None and (rebuild_only or fresh_today):
        fd._stat_inc("cache_hits")
        raw = cached_rows
    elif rebuild_only or _tpex_offline("tpex_index"):
        raw = cached_rows
    else:
        data, status = _fetch_openapi_list(f"{TPEX_OPENAPI}/tpex_index", headers=TPEX_HEADERS)
        _record_tpex(status, family="tpex_index")
        if data is not None:
            raw = dict((cached or {}).get("rows") or {})
            for r in data:
                if not isinstance(r, dict):
                    continue
                d = fd.parse_twse_date(r.get("Date"))
                if not d:
                    continue
                o, h, lo, c = (fd.parse_num(r.get(k)) for k in ("Open", "High", "Low", "Close"))
                if c is not None or o is not None:
                    raw[d] = [o, h, lo, c]
            fd.write_atomic(cp, json.dumps({"_fetchedOn": today_iso, "rows": raw}, ensure_ascii=False))
        else:
            raw = (cached or {}).get("rows") or {}
    return {
        d: {"tpexOpen": v[0], "tpexHigh": v[1], "tpexLow": v[2], "tpexClose": v[3]}
        for d, v in raw.items()
    }


# --------------------------------------------------------------------------
# Official Sector Indices (BFIAMU) & Company-to-Sector Map (MOPS t187ap03)
# --------------------------------------------------------------------------

def slim_bfiamu(payload):
    """afterTrading/BFIAMU -> {"rows": {index_name: [turnover_yi, chg_pts]}, "_v": 2}."""
    fields = [str(f).strip() for f in payload.get("fields") or []]
    data = payload.get("data") or []
    if not fields:
        fields, data = _tpex_table(payload)
    name_i = _col(fields, lambda f: "分類指數名稱" in f or "指數名稱" in f)
    amt_i = _col(fields, lambda f: "成交金額" in f)
    chg_i = _col(fields, lambda f: "漲跌指數" in f or "漲跌點數" in f)
    rows = {}
    if name_i is None or (amt_i is None and chg_i is None):
        if data:
            raise ValueError(f"unrecognized BFIAMU headers: {fields[:8]}")
        return _slim_result(rows)
    for r in data:
        if name_i >= len(r):
            continue
        name = str(r[name_i]).strip()
        if not name:
            continue
        amt = fd.parse_num(r[amt_i]) if amt_i is not None and amt_i < len(r) else None
        chg = fd.parse_num(r[chg_i]) if chg_i is not None and chg_i < len(r) else None
        rows[name] = [round(amt / 1e8, 2) if amt is not None else None, chg]
    return _slim_result(rows, _v=2)


def fetch_bfiamu_day(ymd, rebuild_only=False):
    p = fd.fetch("BFIAMU", "afterTrading/BFIAMU",
                 {"date": ymd, "response": "json"},
                 ymd, rebuild_only, slim=slim_bfiamu)
    rows = (p or {}).get("rows") or {}
    return {k: {"turnoverYi": v[0], "chgPts": v[1]} for k, v in rows.items()}


INDUSTRY_CODES = {
    "01": "水泥工業", "02": "食品工業", "03": "塑膠工業", "04": "紡織纖維",
    "05": "電機機械", "06": "電器電纜", "07": "化學生技醫療", "08": "玻璃陶瓷",
    "09": "造紙工業", "10": "鋼鐵工業", "11": "橡膠工業", "12": "汽車工業",
    "13": "電子工業", "14": "建材營造", "15": "航運業", "16": "觀光餐旅",
    "17": "金融保險業", "18": "貿易百貨", "19": "綜合", "20": "其他",
    "21": "化學工業", "22": "生技醫療業", "23": "油電燃氣業", "24": "半導體業",
    "25": "電腦及週邊設備業", "26": "光電業", "27": "通信網路業", "28": "電子零組件業",
    "29": "電子通路業", "30": "資訊服務業", "31": "其他電子業", "32": "文化創意業",
    "33": "農業科技業", "34": "電子商務", "35": "綠能環保", "36": "數位雲端",
    "37": "運動休閒", "38": "居家生活", "80": "管理股票", "91": "存託憑證",
}


def _normalize_sector(raw):
    if raw is None:
        return None
    s = str(raw).strip()
    if not s:
        return None
    if s.isdigit():
        return INDUSTRY_CODES.get(s.zfill(2))
    return s


def fetch_sector_map(rebuild_only=False, today=None):
    """
    Official company-to-sector mapping from TWSE t187ap03_L & TPEx mopsfin_t187ap03_O,
    cached daily in MOPS_CORP/sectors.json. Returns {stock_code: sector_name}.
    """
    today = today or date.today()
    today_iso = today.isoformat()
    cp = fd._cache_path("MOPS_CORP", "sectors")
    cached = fd.read_cache(cp)
    if cached is not None and (rebuild_only or cached.get("_fetchedOn") == today_iso):
        fd._stat_inc("cache_hits")
        return cached.get("sectors") or {}
    if rebuild_only:
        return (cached or {}).get("sectors") or {}

    sectors = {}
    tw_on = (cached or {}).get("_twseOn")
    tp_on = (cached or {}).get("_tpexOn")
    got_any = False

    if tw_on != today_iso:
        tw_data, _ = _fetch_openapi_list(f"{TWSE_OPENAPI}/opendata/t187ap03_L")
        if tw_data is not None:
            got_any = True
            tw_on = today_iso
            for raw in tw_data:
                if not isinstance(raw, dict):
                    continue
                r = {str(k).strip(): v for k, v in raw.items()}
                code = str(r.get("公司代號") or r.get("SecuritiesCompanyCode") or "").strip()
                sec = _normalize_sector(r.get("產業別") or r.get("SecuritiesIndustryCode"))
                if code and sec:
                    sectors[code] = sec

    if tp_on != today_iso and not _tpex_offline("mops_corp"):
        tp_data, status = _fetch_openapi_list(
            f"{TPEX_OPENAPI}/mopsfin_t187ap03_O", headers=TPEX_HEADERS)
        _record_tpex(status, family="mops_corp")
        if tp_data is not None:
            got_any = True
            tp_on = today_iso
            for raw in tp_data:
                if not isinstance(raw, dict):
                    continue
                r = {str(k).strip(): v for k, v in raw.items()}
                code = str(r.get("SecuritiesCompanyCode") or r.get("公司代號") or "").strip()
                sec = _normalize_sector(r.get("SecuritiesIndustryCode") or r.get("產業別"))
                if code and sec:
                    sectors[code] = sec

    if got_any:
        merged = {**((cached or {}).get("sectors") or {}), **sectors}
        payload = {"sectors": merged}
        if tw_on:
            payload["_twseOn"] = tw_on
        if tp_on:
            payload["_tpexOn"] = tp_on
        if tw_on == today_iso and tp_on == today_iso:
            payload["_fetchedOn"] = today_iso
        fd.write_atomic(cp, json.dumps(payload, ensure_ascii=False))
        return merged
    return (cached or {}).get("sectors") or {}


def sector_for(code, sector_map):
    """Map stock code -> official sector name, 'ETF' for 00xx funds, or None."""
    if str(code).startswith("00"):
        return "ETF"
    return (sector_map or {}).get(code)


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
