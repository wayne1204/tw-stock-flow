#!/usr/bin/env python3
"""
Deterministic attention-accumulation forecast, disposition exit countdown,
and full-delivery (變更交易 / 全額交割) status helpers.

Pure Python with no network I/O; imported by fetch_stocks.py, screener.py,
market_pulse.py, and unit-tested directly.
"""

from datetime import date
import re

CLAUSE1_RE = re.compile(r"第[一1]款")
QUALIFYING_CLAUSE_RE = re.compile(r"第[一二三四五六七八1-8]款")
FULL_DELIVERY_TOKENS = ("全額交割", "變更交易")


def _is_qualifying_notice(reason):
    """True when the notice cites Clause 1-8 (which count toward 連5 / 10日6次 / 30日12次)."""
    return bool(QUALIFYING_CLAUSE_RE.search(reason or ""))


def business_days_between(d1_iso, d2_iso):
    """
    Count Mon-Fri weekdays strictly after `d1_iso` up to and including `d2_iso`.
    Returns 0 when `d2_iso <= d1_iso`.
    """
    d1 = date.fromisoformat(d1_iso)
    d2 = date.fromisoformat(d2_iso)
    if d2 <= d1:
        return 0
    total_days = (d2 - d1).days
    full_weeks, rem = divmod(total_days, 7)
    biz = full_weeks * 5
    start_wd = d1.weekday()
    for offset in range(1, rem + 1):
        if (start_wd + offset) % 7 < 5:
            biz += 1
    return biz


def _has_active_or_upcoming_punish(punishes, as_of):
    for p in punishes or ():
        start = p.get("start") or ""
        end = p.get("end") or ""
        if not start or not end:
            continue
        if start <= as_of <= end:
            return True
        announced = p.get("announced") or start
        if start > as_of and announced <= as_of:
            return True
    return False


def attention_forecast(notices, punishes, calendar, as_of):
    """
    Compute deterministic attention-accumulation metrics and tomorrow trigger
    warnings as of `as_of` (ISO YYYY-MM-DD).
    """
    cal_upto = [d for d in (calendar or ()) if d <= as_of]
    notice_by_date = {}
    for n in notices or ():
        d = n.get("date")
        if not d or d > as_of:
            continue
        cnt = n.get("count")
        cnt_int = int(cnt) if cnt is not None else None
        reason = n.get("reason") or ""
        cur = notice_by_date.get(d)
        if cur is None:
            notice_by_date[d] = {
                "date": d,
                "count": cnt_int,
                "reasons": [reason] if reason else [],
            }
        else:
            if cnt_int is not None and (cur["count"] is None or cnt_int > cur["count"]):
                cur["count"] = cnt_int
            if reason and reason not in cur["reasons"]:
                cur["reasons"].append(reason)
    for rec in notice_by_date.values():
        rec["reason"] = "；".join(rec.pop("reasons"))

    noticed_today = as_of in notice_by_date
    today_notice = notice_by_date.get(as_of)
    notice_count = None
    if noticed_today:
        cnt = today_notice.get("count")
        notice_count = int(cnt) if cnt is not None else 1

    # Exclude notices on or before the latest prior completed disposition (M2):
    # attention accumulation resets after a disposition.
    reset_date = max(
        (p.get("end") or "" for p in (punishes or ())
         if p.get("start") and p.get("end") and p["end"] < as_of),
        default="",
    )

    # Only Clause 1-8 notices after `reset_date` qualify for accumulation (H3).
    qualifying_dates = {
        d for d, rec in notice_by_date.items()
        if d > reset_date and _is_qualifying_notice(rec.get("reason"))
    }
    clause1_dates = {
        d for d in qualifying_dates
        if CLAUSE1_RE.search(notice_by_date[d].get("reason") or "")
    }

    # Strictly walk cal_upto backwards; never use max(consec, count) on
    # cumulative counts. Only fall back to count when the calendar window
    # itself is truncated before the consecutive streak began.
    consec = 0
    if as_of in qualifying_dates:
        for d in reversed(cal_upto):
            if d in qualifying_dates:
                consec += 1
            else:
                break
        cnt = today_notice.get("count")
        reason = today_notice.get("reason") or ""
        if (not reset_date and cnt is not None and len(cal_upto) < cnt
                and consec == len(cal_upto) and "連續" in reason):
            consec = int(cnt)

    # Separate Clause 1 consecutive streak for 連3 (H1 & H2):
    # e.g. 第11款 -> 第1款 -> 第1款 has consec1 == 2 on the 3rd day? No, only 第1款 days streak.
    consec1 = 0
    if as_of in clause1_dates:
        for d in reversed(cal_upto):
            if d in clause1_dates:
                consec1 += 1
            else:
                break

    n9 = sum(1 for d in cal_upto[-9:] if d in qualifying_dates)
    n10 = sum(1 for d in cal_upto[-10:] if d in qualifying_dates)
    n29 = sum(1 for d in cal_upto[-29:] if d in qualifying_dates)
    n30 = sum(1 for d in cal_upto[-30:] if d in qualifying_dates)

    clause1 = as_of in clause1_dates

    suppressed = _has_active_or_upcoming_punish(punishes, as_of)
    triggers_tomorrow = []
    near_thresholds = []

    if not suppressed:
        if consec1 >= 2:
            triggers_tomorrow.append("連3")
        if consec >= 4:
            triggers_tomorrow.append("連5")
        if n9 >= 5:
            triggers_tomorrow.append("10日6次")
        if n29 >= 11:
            triggers_tomorrow.append("30日12次")

        if consec1 >= 2:
            near_thresholds.append({
                "rule": "連3（第1款）", "current": consec1, "target": 3, "need": max(0, 3 - consec1),
            })
        elif consec == 2:
            near_thresholds.append({
                "rule": "連3*", "current": 2, "target": 3, "need": 1,
                "watchConsec3": True,
            })
        if consec >= 3:
            near_thresholds.append({
                "rule": "連5", "current": consec, "target": 5, "need": max(0, 5 - consec),
            })
        if n9 >= 4:
            near_thresholds.append({
                "rule": "10日6次", "current": n9, "target": 6, "need": max(0, 6 - n9),
            })
        if n29 >= 9:
            near_thresholds.append({
                "rule": "30日12次", "current": n29, "target": 12, "need": max(0, 12 - n29),
            })

    return {
        "noticedToday": noticed_today,
        "noticeCount": notice_count,
        "consec": consec,
        "consec1": consec1,
        "n9": n9,
        "n10": n10,
        "n29": n29,
        "n30": n30,
        "clause1": clause1,
        "suppressed": suppressed,
        "triggersTomorrow": triggers_tomorrow,
        "nearThresholds": near_thresholds,
        "warnTomorrow": bool(triggers_tomorrow),
    }


def punish_status(punishes, as_of):
    """
    Determine active or upcoming disposition status and business-day countdown
    as of `as_of` (ISO YYYY-MM-DD). Returns None when no active or upcoming
    disposition covers `as_of`.
    """
    active = []
    upcoming = []
    for p in punishes or ():
        start = p.get("start") or ""
        end = p.get("end") or ""
        if not start or not end:
            continue
        if start <= as_of <= end:
            active.append(p)
        else:
            announced = p.get("announced") or start
            if start > as_of and announced <= as_of:
                upcoming.append(p)

    has_next_punish = False
    if active:
        rec = max(active, key=lambda p: (
            p.get("start") or "", p.get("announced") or "", p.get("interval") or 0))
        is_active = True
        starts_in = None
        has_next_punish = any(p["end"] > rec["end"] for p in upcoming)
    elif upcoming:
        rec = max(upcoming, key=lambda p: (
            p.get("start") or "", p.get("announced") or "", p.get("interval") or 0))
        is_active = False
        starts_in = business_days_between(as_of, rec["start"])
    else:
        return None

    measure = rec.get("measure") or ""
    condition = rec.get("condition") or ""
    days_left = business_days_between(as_of, rec["end"])
    full_deliv = any(tok in txt for txt in (measure, condition) for tok in FULL_DELIVERY_TOKENS)

    return {
        "active": is_active,
        "punishDaysLeft": days_left,
        "punishStartsIn": starts_in,
        "punishInterval": rec.get("interval") or 0,
        "punishStart": rec["start"],
        "punishEnd": rec["end"],
        "measure": measure,
        "condition": condition,
        "preCollect": "預收" in measure,
        "fullDelivery": full_deliv,
        "hasNextPunish": has_next_punish,
        "exitSoon": is_active and 1 <= days_left <= 3 and not has_next_punish,
        "record": rec,
    }


def is_full_delivery(code, punish_rec=None, altered_set=None):
    """
    True if `code` is currently under altered-trading / full-delivery method
    (變更交易方法 / 全額交割), either from the exchange snapshot `altered_set`
    or from an active disposition record (when `punish_rec.get("active", True)`).
    """
    if altered_set and code in altered_set:
        return True
    if punish_rec and punish_rec.get("active", True):
        if punish_rec.get("fullDelivery"):
            return True
        measure = punish_rec.get("measure") or ""
        condition = punish_rec.get("condition") or ""
        if any(tok in txt for txt in (measure, condition) for tok in FULL_DELIVERY_TOKENS):
            return True
    return False
