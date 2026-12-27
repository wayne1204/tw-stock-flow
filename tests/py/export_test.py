#!/usr/bin/env python3
"""
Tests for pipeline/export_daily.py. Offline: every input is an inline fixture
(the real taiex-daily.json is read too, when present, only for the detect.js
parity check).

The parity tests run web/js/detect.js under node on the same series as the
Python port and fail on any difference, so the two cannot drift. Node is
taken from $NODE, then PATH, then the newest ~/.nvm version; without one
those tests are skipped.

Run with:  python3 tests/py/export_test.py
"""

import glob
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime
from unittest.mock import patch

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "pipeline"))

import export_daily as ex  # noqa: E402
import fetch_data  # noqa: E402

DETECT_JS = os.path.join(ROOT, "web", "js", "detect.js")
NOW = datetime(2026, 11, 24, 21, 0, tzinfo=ex.TAIPEI)


def _no_network(*_a, **_k):
    raise AssertionError("export_daily tried to hit the network")


def find_node():
    cands = [os.environ.get("NODE"), shutil.which("node")]
    cands += sorted(glob.glob(os.path.expanduser("~/.nvm/versions/node/*/bin/node")),
                    key=lambda p: [int(x) for x in p.split("/v")[-1].split("/")[0].split(".")],
                    reverse=True)
    return next((c for c in cands if c and os.access(c, os.X_OK)), None)


NODE = find_node()


def day(d, close, **kw):
    r = {"date": d, "open": close, "high": close, "low": close, "close": close,
         "turnoverYi": 5000.0, "foreignNetYi": 12.34, "trustNetYi": -5.5, "dealerNetYi": 1.01,
         "marginBalanceYi": 3000.0, "marginRatio": 160.5, "marginBalanceExEtfYi": 2900.0,
         "marginRatioExEtf": 161.0, "foreignTxNetOI": -20000}
    r.update(kw)
    return r


def market(**last):
    rows = [day("2026-11-19", 100.0), day("2026-11-20", 90.0, marginBalanceYi=3010.5,
                                         foreignTxNetOI=-21000)]
    rows.append(day("2026-11-24", 92.0, **last))
    return rows


def stock(code, name, last_date="2026-11-24", **last):
    daily = [{"date": d, "open": 10.0, "high": 10.0, "low": 10.0, "close": c, "volume": 1000,
              "foreign": 100, "trust": -5, "dealer": 0, "marginBalance": 500.0,
              "marginChange": 3.0, "marginRatio": 150.0, "mainForce": 10.0}
             for d, c in (("2026-11-19", 10.0), ("2026-11-20", 10.0), (last_date, 11.0))]
    daily[-1].update(last)
    return {"code": code, "name": name, "daily": daily}


SCREENER_COLS = ["code", "name", "close", "volume", "f1", "f5", "fStreak", "t1", "t5", "tStreak",
                 "mf1", "mf5"]


def screener_doc(rows, date="2026-11-24"):
    return {"date": date, "cols": SCREENER_COLS,
            "rows": [dict(zip(SCREENER_COLS, r)) for r in rows]}


SC_ROWS = [
    # code, name, close, volume(張), f1, f5, fStreak, t1, t5, tStreak, mf1, mf5
    ["1101", "台泥", 30.0, 10000, 5, 50, 7, 1, 3, 2, 1, 900],
    ["1102", "亞泥", 40.0, 10000, 5, 80, 7, 1, 9, 2, 1, 800],    # same streak, larger f5
    ["1103", "嘉泥", 20.0, 10000, 5, 10, 3, 1, 3, 6, 1, 700],
    ["1104", "環泥", 20.0, 10000, 5, 10, 2, 1, 3, 1, 1, 600],
    ["1105", "幸福", 20.0, 10000, 5, 10, 1, 1, 3, 1, 1, 500],
    ["1106", "信大", 20.0, 10000, 5, 10, 9, 1, 3, 1, 1, 400],
    ["1107", "建台", 20.0, 10000, -5, -10, -4, -1, -3, -1, 1, -5],   # selling: never listed
    ["1108", "小股", 1.0, 10, 5, 10, 30, 1, 3, 30, 1, 99999],    # 0.0001 億: under the filter
    ["0050", "元大台灣50", 100.0, 99999, 5, 10, 40, 1, 3, 40, 1, 99999],  # ETF: excluded
]


def news(symbol, d, subject, t="14:30:00", name=None):
    return {"symbol": symbol, "name": name, "board": "L", "date": d, "time": t,
            "subject": subject, "clause": "第51款", "event_date": d, "detail": "說明"}


def revenue(symbol, period, first_seen, rev=1_000_000):
    return {"symbol": symbol, "name": None, "board": "L", "period": period, "revenue": rev,
            "mom_pct": 1.5, "yoy_pct": -2.25, "ytd_yoy_pct": 10.0, "first_seen": first_seen}


def mops_stores(news_items=(), revenue_items=(), fetched="2026-11-24"):
    f = {"news-L": fetched} if fetched else {}
    return {"news": {"fetched": dict(f), "items": list(news_items)},
            "revenue": {"fetched": {"revenue-L": fetched} if fetched else {},
                        "items": list(revenue_items)}}


class Base(unittest.TestCase):
    def setUp(self):
        p = patch.object(fetch_data.SESSION, "get", side_effect=_no_network)
        p.start()
        self.addCleanup(p.stop)
        self.stocks = {"2330": stock("2330", "台積電"), "2327": stock("2327", "國巨")}

    def build(self, rows=None, sc="default", codes=("2330", "2327"), held=(), stores="default"):
        sc = screener_doc(SC_ROWS) if sc == "default" else sc
        stores = mops_stores() if stores == "default" else stores
        return ex.build(rows or market(), sc, list(codes), now=NOW,
                        load=lambda c: self.stocks.get(c, {}), held=held, stores=stores)


class TestShape(Base):
    def test_envelope_and_sections(self):
        doc = self.build()
        self.assertEqual(list(doc), ["schema_version", "source", "generated_at", "as_of",
                                     "status", "errors", "data"])
        self.assertEqual(doc["schema_version"], 1)
        self.assertEqual(doc["source"], "tw-stock-flow")
        self.assertEqual(doc["generated_at"], "2026-11-24T21:00:00+08:00")
        self.assertEqual(doc["as_of"], "2026-11-24")
        self.assertEqual(doc["status"], "ok", doc["errors"])
        self.assertEqual(doc["errors"], [])
        d = doc["data"]
        self.assertEqual(set(d), {"taiex", "institutional", "margin", "futures", "drawdown",
                                  "watchlist", "screener_highlights", "announcements",
                                  "staleness_days"})
        self.assertEqual(set(d["taiex"]), {"close", "change", "change_pct", "turnover_twd"})
        self.assertEqual(set(d["institutional"]), {"foreign", "trust", "dealer", "total"})
        self.assertEqual(set(d["margin"]), {"balance", "change", "maintenance_ratio"})
        self.assertEqual(set(d["futures"]), {"foreign_net_oi", "change"})
        self.assertEqual(set(d["drawdown"]), {"in_correction", "peak_date", "peak", "trough",
                                              "from_peak_pct", "days"})
        for w in d["watchlist"]:
            self.assertEqual(set(w), {"symbol", "name", "held", "close", "change_pct",
                                      "foreign_net", "trust_net", "foreign_streak",
                                      "margin_change"})
        self.assertEqual(set(d["screener_highlights"]),
                         {"foreign_buy_streak", "trust_buy_streak", "main_force_5d"})
        json.dumps(doc, allow_nan=False)    # strict JSON: no NaN / Infinity

    def test_values_and_units(self):
        d = self.build()["data"]
        self.assertEqual(d["taiex"], {"close": 92.0, "change": 2.0, "change_pct": 2.22,
                                      "turnover_twd": 500_000_000_000})
        self.assertEqual(d["institutional"], {"foreign": 1_234_000_000, "trust": -550_000_000,
                                              "dealer": 101_000_000, "total": 785_000_000})
        self.assertEqual(d["margin"], {"balance": 300_000_000_000, "change": -1_050_000_000,
                                       "maintenance_ratio": 160.5})
        self.assertEqual(d["futures"], {"foreign_net_oi": -20000, "change": 1000})
        self.assertEqual(d["staleness_days"], 0)
        self.assertEqual(d["watchlist"][0], {
            "symbol": "2330", "name": "台積電", "held": False, "close": 11.0, "change_pct": 10.0,
            # Net buying in TWD at the day's close; margin change stays in lots.
            "foreign_net": 1_100_000, "trust_net": -55_000, "foreign_streak": 3,
            "margin_change": 3})
        self.assertEqual([w["symbol"] for w in d["watchlist"]], ["2330", "2327"])

    def test_staleness_counts_calendar_days(self):
        doc = ex.build(market(), screener_doc(SC_ROWS), [],
                       now=datetime(2026, 11, 29, 9, 0, tzinfo=ex.TAIPEI))
        self.assertEqual(doc["data"]["staleness_days"], 5)

    def test_highlights_follow_screener_presets(self):
        h = self.build()["data"]["screener_highlights"]
        # Longest streak first, ties by the 5-day sum; ETFs, sellers and
        # stocks under 0.5 億 traded are left out.
        self.assertEqual([r["symbol"] for r in h["foreign_buy_streak"]],
                         ["1106", "1102", "1101", "1103", "1104"])
        self.assertEqual(h["foreign_buy_streak"][0], {"symbol": "1106", "name": "信大", "value": 9})
        self.assertEqual([r["symbol"] for r in h["trust_buy_streak"]],
                         ["1103", "1102", "1101", "1104", "1105"])
        # 主力 in TWD (lots x 1000 x close), so the 40-元 stock outranks the 30-元 one.
        self.assertEqual([(r["symbol"], r["value"]) for r in h["main_force_5d"]],
                         [("1102", 32_000_000), ("1101", 27_000_000), ("1103", 14_000_000),
                          ("1104", 12_000_000), ("1105", 10_000_000)])

    def test_load_screener_strips_wrapper(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "screener.js")
            with open(p, "w", encoding="utf-8") as f:
                f.write("window.SCREENER=" + json.dumps(
                    {"date": "2026-11-24", "cols": ["code", "name"], "rows": [["2330", "台積電"]]},
                    ensure_ascii=False) + ";\n")
            sc = ex.load_screener(p)
            self.assertEqual(sc["rows"], [{"code": "2330", "name": "台積電"}])
            self.assertIsNone(ex.load_screener(os.path.join(d, "missing.js")))


class TestNulls(Base):
    def test_margin_not_yet_published(self):
        doc = self.build(market(marginBalanceYi=None, marginRatio=None))
        self.assertEqual(doc["status"], "partial")
        self.assertEqual(doc["data"]["margin"],
                         {"balance": None, "change": None, "maintenance_ratio": None})
        self.assertEqual(len([e for e in doc["errors"] if e.startswith("margin:")]), 1)

    def test_missing_desk_voids_total(self):
        doc = self.build(market(trustNetYi=None))
        inst = doc["data"]["institutional"]
        self.assertIsNone(inst["trust"])
        self.assertIsNone(inst["total"])
        self.assertEqual(inst["foreign"], 1_234_000_000)
        self.assertEqual(doc["status"], "partial")

    def test_change_across_a_gap_is_null(self):
        rows = market()
        rows[-2]["marginBalanceYi"] = None
        rows[-2]["foreignTxNetOI"] = None
        d = self.build(rows)["data"]
        self.assertEqual(d["margin"]["balance"], 300_000_000_000)
        self.assertIsNone(d["margin"]["change"])
        self.assertIsNone(d["futures"]["change"])

    def test_zero_stays_zero_and_null_stays_null(self):
        d = self.build(market(dealerNetYi=0.0, turnoverYi=None))["data"]
        self.assertEqual(d["institutional"]["dealer"], 0)
        self.assertIsNone(d["taiex"]["turnover_twd"])

    def test_watchlist_chips_not_yet_published(self):
        self.stocks["2330"] = stock("2330", "台積電", foreign=None, trust=None, marginChange=None)
        doc = self.build(codes=("2330",))
        w = doc["data"]["watchlist"][0]
        self.assertEqual(w["close"], 11.0)
        for k in ("foreign_net", "trust_net", "foreign_streak", "margin_change"):
            self.assertIsNone(w[k], k)
        self.assertEqual(doc["status"], "partial")

    def test_watchlist_stale_or_missing_stock(self):
        self.stocks["2327"] = stock("2327", "國巨", last_date="2026-11-21")
        doc = self.build(codes=("2327", "9999"))
        stale, missing = doc["data"]["watchlist"]
        self.assertEqual(stale["name"], "國巨")
        self.assertIsNone(stale["close"])
        self.assertEqual(missing, {"symbol": "9999", "name": None, "held": False, "close": None,
                                   "change_pct": None, "foreign_net": None, "trust_net": None,
                                   "foreign_streak": None, "margin_change": None})
        self.assertEqual(len(doc["errors"]), 2)

    def test_screener_missing_or_old(self):
        self.assertIsNone(self.build(sc=None)["data"]["screener_highlights"])
        old = self.build(sc=screener_doc(SC_ROWS, date="2026-11-20"))
        self.assertIsNone(old["data"]["screener_highlights"])
        self.assertEqual(old["status"], "partial")

    def test_screener_chips_not_yet_published(self):
        rows = [r[:4] + [None, None, 0, None, None, 0, None, None] for r in SC_ROWS]
        h = self.build(sc=screener_doc(rows))["data"]["screener_highlights"]
        self.assertIsNone(h)


class TestHoldings(Base):
    def write_portfolio(self, d, data):
        os.makedirs(os.path.join(d, "portfolio"))
        with open(os.path.join(d, "portfolio", "latest.json"), "w", encoding="utf-8") as f:
            json.dump({"data": data}, f)

    def test_reads_every_tw_holding(self):
        with tempfile.TemporaryDirectory() as d:
            self.write_portfolio(d, {"holdings": [
                {"symbol": "006208", "market": "TW"}, {"symbol": "VTI", "market": "US"},
                {"symbol": "00631L", "market": "TW"}, {"symbol": "2330", "market": "TW"},
                {"symbol": "TSM", "market": "US"}, {"symbol": "BTC", "market": "CRYPTO"},
                {"symbol": "2881A", "market": "TW"}]})       # preferred share: no stock file
            errors = []
            self.assertEqual(ex.read_holdings(d, errors), ["006208", "00631L", "2330"])
            self.assertEqual(errors, [])

    def test_older_export_falls_back_to_positions_and_alerts(self):
        with tempfile.TemporaryDirectory() as d:
            self.write_portfolio(d, {
                "positions": [{"symbol": "0050", "market": "TW"}, {"symbol": "GOOG", "market": "US"}],
                "alerts": [{"symbol": "3443"}, {"symbol": "NVDA"}, {"symbol": "0050"}]})
            errors = []
            self.assertEqual(ex.read_holdings(d, errors), ["0050", "3443"])
            self.assertIn("no holdings list", errors[0])

    def test_missing_portfolio_is_noted_not_fatal(self):
        with tempfile.TemporaryDirectory() as d:
            errors = []
            self.assertEqual(ex.read_holdings(d, errors), [])
            self.assertIn("portfolio/latest.json", errors[0])

    def test_holdings_join_the_watchlist_after_stocks_txt(self):
        self.stocks["0050"] = stock("0050", "元大台灣50")
        doc = self.build(held=["0050", "2330"])
        w = doc["data"]["watchlist"]
        self.assertEqual([(x["symbol"], x["held"]) for x in w],
                         [("2330", True), ("2327", False), ("0050", True)])


class TestAnnouncements(Base):
    # NOW is Tuesday 2026-11-24, so the window opens on Monday the 23rd.
    def test_window_followed_stocks_and_held_flag(self):
        stores = mops_stores(
            news_items=[news("2330", "2026-11-20", "上週五"),             # before the window
                        news("2330", "2026-11-23", "董事會決議", t="17:05:00"),
                        news("0050", "2026-11-24", "收益分配", t="08:30:10"),
                        news("1101", "2026-11-24", "not followed")],
            revenue_items=[revenue("2330", "2026-10", "2026-11-10"),     # seen earlier
                           revenue("2327", "2026-10", "2026-11-23"),
                           revenue("1101", "2026-10", "2026-11-24")])
        a = self.build(held=["0050"], stores=stores)["data"]["announcements"]
        self.assertEqual(a["since"], "2026-11-23")
        self.assertEqual([(n["symbol"], n["subject"], n["held"]) for n in a["news"]],
                         [("0050", "收益分配", True), ("2330", "董事會決議", False)])
        self.assertEqual(set(a["news"][0]), {"symbol", "name", "held", "date", "time", "subject",
                                             "clause", "event_date", "detail"})
        self.assertEqual([(r["symbol"], r["revenue"], r["yoy_pct"]) for r in a["revenue"]],
                         [("2327", 1_000_000, -2.25)])

    def test_monday_reaches_back_to_friday(self):
        self.assertEqual(ex.previous_weekday(datetime(2026, 11, 23).date()).isoformat(),
                         "2026-11-20")

    def test_no_store_is_null_with_a_reason(self):
        doc = self.build(stores=mops_stores(fetched=None))
        self.assertIsNone(doc["data"]["announcements"])
        self.assertEqual(doc["status"], "partial")
        self.assertIn("fetch_announcements.py", doc["errors"][0])

    def test_stale_store_still_exports_but_says_so(self):
        doc = self.build(stores=mops_stores(fetched="2026-11-18"))
        self.assertEqual(doc["data"]["announcements"]["news"], [])
        self.assertEqual(doc["errors"], ["announcements: news last fetched 2026-11-18",
                                         "announcements: revenue last fetched 2026-11-18"])


class TestBackfill(Base):
    def test_cut_at_drops_later_rows_and_events(self):
        s = dict(stock("2330", "台積電"), adjustments=[{"date": "2026-11-20", "ratio": 2.0},
                                                      {"date": "2026-11-24", "ratio": 4.0}],
                 dividends=[{"date": "2026-11-20", "ratio": 1.02},
                            {"date": "2026-11-24", "ratio": 1.05}])
        t = ex.cut_at(s, "2026-11-20")
        self.assertEqual([r["date"] for r in t["daily"]], ["2026-11-19", "2026-11-20"])
        self.assertEqual(t["adjustments"], [{"date": "2026-11-20", "ratio": 2.0}])
        self.assertEqual(t["dividends"], [{"date": "2026-11-20", "ratio": 1.02}])
        self.assertEqual(len(s["daily"]), 3)        # the original is untouched
        self.assertEqual(ex.cut_at({}, "2026-11-20"), {})

    def test_cut_at_drops_future_alerts_and_forecast_and_handles_extended_schemas(self):
        import screener as sc_mod
        s = dict(
            stock("2330", "台積電"),
            sector="半導體業",
            fullDelivery=True,
            disposalForecast={"warnTomorrow": True, "consec": 2, "n10": 2, "n30": 2,
                              "triggers": ["連3"], "nearThresholds": [], "punishDaysLeft": None},
            notices=[{"date": "2026-11-20", "count": 1, "reason": "第一款"},
                     {"date": "2026-11-24", "count": 2, "reason": "第一款"}],
            punishes=[{"announced": "2026-11-24", "start": "2026-11-25", "end": "2026-12-08",
                       "interval": 5, "measure": "預收款券", "condition": "連續"}],
        )
        t = ex.cut_at(s, "2026-11-20")
        self.assertEqual(len(t["notices"]), 1)
        self.assertEqual(t["punishes"], [])
        self.assertNotIn("disposalForecast", t)
        self.assertNotIn("fullDelivery", t)

        ext_market = market(
            dealerPropNetYi=0.5, dealerHedgeNetYi=0.51, tpexClose=250.0,
            shortBalanceLots=400000, dayTradePct=32.5, advancing=900, declining=700,
        )
        ext_sc_row = {c: None for c in sc_mod.COLS}
        ext_sc_row.update({
            "code": "1101", "name": "台泥", "close": 30.0, "volume": 10000,
            "f1": 5, "f5": 50, "fStreak": 7, "t1": 1, "t5": 3, "tStreak": 2,
            "mf1": 1, "mf5": 900, "sector": "水泥工業", "shortMarginRatio": 12.5,
        })
        ext_sc = {"date": "2026-11-24", "cols": sc_mod.COLS,
                  "rows": [dict(ext_sc_row)]}
        doc = self.build(rows=ext_market, sc=ext_sc)
        self.assertEqual(doc["schema_version"], 1)
        self.assertEqual(doc["status"], "ok")
        self.assertEqual(doc["data"]["screener_highlights"]["foreign_buy_streak"][0]["symbol"], "1101")

    def test_build_stock_daily_keys_match_stock_files_daily_keys(self):
        import fetch_stocks as fs_mod
        import stock_files as sf_mod
        import stock_pages as sp_mod
        days = ["2026-11-23", "2026-11-24"]
        mkt = {d: ({"2330": [100, 102, 99, 101, 1000]}, {"2330": [1000, 0, 0]}, {"2330": [50, 60]})
               for d in days}
        with patch.object(sp_mod, "fetch_page", return_value=None), \
             patch.object(sf_mod, "load_previous", return_value={}):
            built = fs_mod.build_stock("2330", "台積電", days, mkt, tracked=False, rebuild_only=True)
        for row in built["daily"]:
            self.assertEqual(tuple(row.keys()), sf_mod.DAILY_KEYS)

    def test_screener_has_next_punish_when_active_has_extending_upcoming(self):
        import screener as sc_mod
        s = stock("6166", "凌華", last_date="2026-11-24")
        s["punishes"] = [
            {"announced": "2026-11-18", "start": "2026-11-19", "end": "2026-11-25",
             "measure": "第一次處置", "condition": "連續", "interval": 5},
        ]
        self.assertEqual(sc_mod.summarize(s)["hasNextPunish"], 0)
        s["punishes"].append(
            {"announced": "2026-11-24", "start": "2026-11-26", "end": "2026-12-09",
             "measure": "第二次處置", "condition": "連續", "interval": 20},
        )
        row = sc_mod.summarize(s)
        self.assertEqual(row["punishDaysLeft"], 1)
        self.assertEqual(row["hasNextPunish"], 1)

    def test_past_session_matches_a_build_on_that_day(self):
        stocks = {"2330": stock("2330", "台積電"),
                  "2327": stock("2327", "國巨", last_date="2026-11-21")}   # halted after 11-20
        scs = ex.screeners_for(["2026-11-20", "2026-11-24"], codes=list(stocks),
                               load=lambda c: stocks[c])
        self.assertEqual(sorted(r["code"] for r in scs["2026-11-20"]["rows"]), ["2327", "2330"])
        self.assertEqual([r["code"] for r in scs["2026-11-24"]["rows"]], ["2330"])
        rows = market()[:2]
        doc = ex.build(rows, scs["2026-11-20"], ["2330"], now=NOW,
                       load=lambda c: ex.cut_at(stocks[c], "2026-11-20"))
        self.assertEqual(doc["as_of"], "2026-11-20")
        self.assertEqual(doc["data"]["watchlist"][0]["close"], 10.0)
        self.assertEqual(doc["data"]["staleness_days"], 4)

    def test_write_without_latest(self):
        with tempfile.TemporaryDirectory() as d:
            ex.write(self.build(), d, latest=False)
            self.assertEqual(os.listdir(os.path.join(d, "market")), ["2026-11-24.json"])


class TestWrite(Base):
    def test_writes_dated_and_latest_and_skips_when_unchanged(self):
        with tempfile.TemporaryDirectory() as d:
            doc = self.build()
            wrote = ex.write(doc, d)
            self.assertEqual(sorted(os.path.basename(p) for p in wrote),
                             ["2026-11-24.json", "latest.json"])
            with open(os.path.join(d, "market", "latest.json"), encoding="utf-8") as f:
                self.assertEqual(json.load(f), doc)
            self.assertEqual(sorted(os.listdir(os.path.join(d, "market"))),
                             ["2026-11-24.json", "latest.json"])     # no temp files left
            # Same data, later run: nothing rewritten.
            later = dict(doc, generated_at="2026-11-24T22:00:00+08:00")
            self.assertEqual(ex.write(later, d), [])
            # Margin arrives: both files move.
            self.assertEqual(len(ex.write(dict(doc, status="partial"), d)), 2)

    def test_main_requires_output_dir(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("DAILY_DATA_DIR", None)
            with self.assertRaises(SystemExit):
                ex.main([])


# --------------------------------------------------------------------------
# Drawdown: parity with web/js/detect.js
# --------------------------------------------------------------------------

EP_KEYS = ["peakDate", "peakVal", "peakIdx", "troughDate", "troughVal", "troughIdx",
           "recoverIdx", "recoverDate", "status", "endReason"]

NODE_SCRIPT = r"""
const { detectEpisodes } = require(process.argv[1]);
const { series, cases } = JSON.parse(require("fs").readFileSync(0, "utf8"));
const keys = %s;
const out = series.map(rows => cases.map(([th, mode, tol]) =>
  detectEpisodes(rows, th, mode, { tol }).map(e => Object.fromEntries(keys.map(k => [k, e[k]])))));
process.stdout.write(JSON.stringify(out));
""" % json.dumps(EP_KEYS)

CASES = [[t, m, tol] for t in (0.05, 0.07, 0.10, 0.15) for m in ("close", "intraday")
         for tol in (0, 0.03)]


def synthetic_series(seed, n=400):
    rnd = random.Random(seed)
    rows, c = [], 100.0
    for i in range(n):
        c = max(1.0, c * (1 + rnd.gauss(0.0003, 0.02)))
        hi, lo = c * (1 + abs(rnd.gauss(0, 0.008))), c * (1 - abs(rnd.gauss(0, 0.008)))
        r = {"date": f"d{i:04d}", "open": c, "high": round(hi, 2), "low": round(lo, 2),
             "close": round(c, 2)}
        if rnd.random() < 0.02:             # holes, as the real series has
            r["close"] = r["high"] = r["low"] = None
        rows.append(r)
    return rows


@unittest.skipUnless(NODE, "node not found (set NODE=/path/to/node)")
class TestDetectParity(unittest.TestCase):
    def run_js(self, series):
        r = subprocess.run([NODE, "-e", NODE_SCRIPT, DETECT_JS], input=json.dumps(
            {"series": series, "cases": CASES}), capture_output=True, text=True, check=True)
        return json.loads(r.stdout)

    def assert_parity(self, series):
        js = self.run_js(series)
        for s, rows in enumerate(series):
            for c, (th, mode, tol) in enumerate(CASES):
                py = [{k: e[k] for k in EP_KEYS} for e in ex.detect_episodes(rows, th, mode, tol)]
                self.assertEqual(py, js[s][c], f"series {s}, threshold {th}, {mode}, tol {tol}")

    def test_synthetic_series(self):
        series = [synthetic_series(seed) for seed in range(12)]
        series.append([{"date": "a", "high": 10, "low": 10, "close": 10}])
        series.append([])
        self.assert_parity(series)

    def test_real_series(self):
        p = os.path.join(ROOT, "web", "data", "taiex-daily.json")
        if not os.path.exists(p):
            self.skipTest("web/data/taiex-daily.json not built")
        self.assert_parity([ex.load_taiex(p)])

    def test_drawdown_block_matches_js_episode(self):
        # The block the export writes, read straight off detect.js's last episode.
        for seed in range(12):
            rows = synthetic_series(seed)
            js = self.run_js([rows])[0][CASES.index([ex.DD_THRESHOLD, ex.DD_MODE, 0])]
            dd = ex.drawdown(rows)
            ongoing = bool(js) and js[-1]["status"] == "ongoing"
            self.assertEqual(dd["in_correction"], ongoing, seed)
            if ongoing:
                self.assertEqual((dd["peak_date"], dd["peak"], dd["trough"]),
                                 (js[-1]["peakDate"], js[-1]["peakVal"], js[-1]["troughVal"]))


class TestDrawdown(unittest.TestCase):
    def rows(self, closes):
        return [day(f"2026-01-{i + 1:02d}", c) for i, c in enumerate(closes)]

    def test_in_correction(self):
        dd = ex.drawdown(self.rows([100, 110, 95, 99, 101]))
        self.assertEqual(dd, {"in_correction": True, "peak_date": "2026-01-02", "peak": 110,
                              "trough": 95, "from_peak_pct": -8.18, "days": 3})

    def test_recovered_measures_from_the_new_high(self):
        dd = ex.drawdown(self.rows([100, 110, 95, 112, 108]))
        self.assertEqual(dd, {"in_correction": False, "peak_date": "2026-01-04", "peak": 112,
                              "trough": 108, "from_peak_pct": -3.57, "days": 1})

    def test_shallow_dip_is_not_a_correction(self):
        dd = ex.drawdown(self.rows([100, 104, 98, 99]))
        self.assertFalse(dd["in_correction"])
        self.assertEqual((dd["peak"], dd["trough"], dd["days"]), (104, 98, 2))

    def test_at_a_new_high(self):
        dd = ex.drawdown(self.rows([100, 101, 102]))
        self.assertEqual((dd["from_peak_pct"], dd["days"], dd["trough"]), (0.0, 0, 102))


if __name__ == "__main__":
    unittest.main(verbosity=2)
