#!/usr/bin/env python3
"""
Unit tests for Milestone 2 modules:
  - pipeline/stock_files.py & pipeline/fetch_stocks.py (header scan, uniform daily keys, patch_margin)
  - pipeline/screener.py (new R1-R4 columns, restored-price newHigh, ratios, disposal fields)
  - pipeline/market_pulse.py (disposal, breadth, sectors, movers, credit, qfii, standalone CLI)

Fully offline. Run with:  .venv/bin/python -m unittest tests/py/market_pulse_test.py
"""

from datetime import date, timedelta
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PIPELINE_DIR = os.path.join(ROOT, "pipeline")
sys.path.insert(0, PIPELINE_DIR)

import fetch_data as fd  # noqa: E402
import fetch_stocks as fs  # noqa: E402
import market_pulse  # noqa: E402
import screener  # noqa: E402
import stock_files as files  # noqa: E402
import stock_pages as pages  # noqa: E402
import exchange_tables as tables  # noqa: E402

PACK_JS = os.path.join(ROOT, "web", "js", "pack.js")


class NetworkGuard(BaseException):
    pass


def _no_network(*_a, **_k):
    raise NetworkGuard("unexpected network call in test")


def _trading_dates(n, end="2026-12-11"):
    cur = date.fromisoformat(end)
    out = []
    while len(out) < n:
        if cur.weekday() < 5:
            out.append(cur.isoformat())
        cur -= timedelta(days=1)
    out.reverse()
    return out


class Base(unittest.TestCase):
    def setUp(self):
        for target in (fd.SESSION, pages.requests.Session):
            p = patch.object(target, "get", side_effect=_no_network)
            p.start()
            self.addCleanup(p.stop)


class TestStockHeaderAndUniformDaily(Base):

    def test_end_within_first_600_bytes_and_uniform_daily_keys(self):
        days = ["2026-12-10", "2026-12-11"]
        market = {
            "2026-12-10": ({"2330": [100, 102, 99, 101, 1000]}, {"2330": [10000, 2000, 1000]}, {"2330": [50, 60]}),
            "2026-12-11": ({"2330": [101, 105, 100, 104, 2000]}, {"2330": [20000, 3000, -500]}, {"2330": [60, 70]}),
        }
        dealer_splits = {"2026-12-11": {"2330": [1000, -1500]}}
        credits = {"2026-12-11": {"2330": [500, 10, 15, 100, None]}}
        sbl = {"2026-12-11": {"2330": [20, 80, 1000]}}
        daytrades = {"2026-12-11": {"2330": 600}}
        qfii = {"2026-12-11": {"2330": [73.42, 100.0]}}
        notices = [
            {"date": "2026-12-10", "count": 1, "reason": "第一款"},
            {"date": "2026-12-11", "count": 2, "reason": "第1款"},
        ]

        with patch.object(pages, "fetch_page", return_value=None), \
             patch.object(files, "load_previous", return_value={}):
            s = fs.build_stock(
                "2330", "台積電", days, market, tracked=False, rebuild_only=True,
                dealer_splits=dealer_splits, credits=credits, sbl=sbl,
                daytrades=daytrades, qfii=qfii, notices=notices,
                altered_codes={"2330"}, sector_map={"2330": "半導體業"},
            )

        self.assertEqual(s["sector"], "半導體業")
        self.assertTrue(s["fullDelivery"])
        self.assertTrue(s["disposalForecast"]["warnTomorrow"])
        self.assertEqual(s["disposalForecast"]["triggers"], ["連3"])

        # Uniform DAILY_KEYS across every row
        for r in s["daily"]:
            self.assertEqual(list(r.keys()), list(files.DAILY_KEYS))
        last = s["daily"][-1]
        self.assertEqual((last["dealerProp"], last["dealerHedge"]), (1, -2))
        self.assertEqual((last["marginQuota"], last["shortBalance"], last["shortChange"], last["shortQuota"]),
                         (500, 15, 5, 100))
        self.assertEqual((last["sblShortSell"], last["sblShortBalance"]), (20, 80))
        self.assertEqual((last["dayTradeLots"], last["dayTradePct"]), (600, 30.0))
        self.assertEqual(last["foreignHoldPct"], 73.42)
        self.assertIs(last["fullDelivery"], True)
        self.assertIsNone(s["daily"][0]["fullDelivery"])

        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        with patch.object(files, "OUT_DIR", tmp):
            files.write_stock(s)
            with open(os.path.join(tmp, "2330.js"), encoding="utf-8") as f:
                head = f.read(600)
            self.assertRegex(head, r'"end":"2026-12-11"')
            self.assertEqual(files.stock_end("2330"), "2026-12-11")

    def test_patch_margin_normalizes_legacy_rows_for_twpack(self):
        legacy = {
            "code": "2327", "name": "國巨", "exchange": "TWSE", "tracked": False,
            "start": "2026-12-10", "end": "2026-12-11",
            "daily": [
                {"date": "2026-12-10", "open": 100, "high": 102, "low": 99, "close": 101,
                 "volume": 500, "foreign": 10, "trust": 5, "dealer": 0,
                 "marginBalance": 100, "marginChange": 2, "marginRatio": 160.0,
                 "mainForce": None, "pe": 15.0, "pb": 2.0, "yield": 3.0},
                {"date": "2026-12-11", "open": 101, "high": 103, "low": 100, "close": 102,
                 "volume": 600, "foreign": 12, "trust": 4, "dealer": 1,
                 "marginBalance": None, "marginChange": None, "marginRatio": None,
                 "mainForce": None, "pe": 15.1, "pb": 2.0, "yield": 3.0},
            ],
            "holders": [],
        }
        changed = fs.patch_margin(legacy, {"2327": [100, 110]}, credit={"2327": [1000, 20, 25, 200, None]})
        self.assertTrue(changed)
        sig0 = list(legacy["daily"][0].keys())
        sig1 = list(legacy["daily"][1].keys())
        self.assertEqual(sig0, list(files.DAILY_KEYS))
        self.assertEqual(sig1, list(files.DAILY_KEYS))
        self.assertEqual(legacy["daily"][1]["marginQuota"], 1000)
        self.assertEqual((legacy["daily"][1]["shortBalance"], legacy["daily"][1]["shortChange"]), (25, 5))

        node = shutil.which("node")
        if node:
            js = (
                f"const P = require({json.dumps(PACK_JS)});"
                "const s = JSON.parse(require('fs').readFileSync(0, 'utf8'));"
                "const p = P.packStock(s);"
                "if (!p.daily || !p.daily.$rows) process.exit(2);"
                "const u = P.stock(JSON.parse(JSON.stringify(p)));"
                "process.stdout.write(JSON.stringify(u.daily));"
            )
            res = subprocess.run([node, "-e", js], input=json.dumps(legacy),
                                 capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(res.stdout), legacy["daily"])

    def test_margin_only_invokes_market_pulse_build(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        out_dir = os.path.join(tmp, "stocks")
        days = ["2026-12-10", "2026-12-11"]
        market = {
            "2026-12-10": ({"2330": [100, 102, 99, 101, 1000]}, {}, {"2330": [50, 60]}),
            "2026-12-11": ({"2330": [101, 105, 100, 104, 2000]}, {}, {}),
        }
        with patch.object(pages, "fetch_page", return_value=None), \
             patch.object(files, "load_previous", return_value={}):
            s = fs.build_stock("2330", "台積電", days, market, tracked=False, rebuild_only=True)

        mc_js = os.path.join(tmp, "margin-call.js")
        sc_js = os.path.join(tmp, "screener.js")
        mp_js = os.path.join(tmp, "market-pulse.js")
        with patch.object(files, "OUT_DIR", out_dir), \
             patch.object(files, "MARGIN_CALL_JS", mc_js), \
             patch.object(screener, "SCREENER_JS", sc_js), \
             patch.object(market_pulse, "MARKET_PULSE_JS", mp_js), \
             patch.object(fd, "RAW_DIR", os.path.join(tmp, "raw")), \
             patch.object(tables, "fetch_margin_all_day", return_value={"2330": [60, 75]}), \
             patch.object(tables, "fetch_tpex_day", return_value=({}, {}, {}, {})), \
             patch.object(tables, "fetch_sbl_day", return_value={"2330": [35, 120, 1000]}) as sbl_mock, \
             patch.object(tables, "fetch_daytrade_day", return_value=({"2330": 620}, 32.5, 28.0)) as dt_mock, \
             patch.object(tables, "fetch_qfii_day", return_value={"2330": [74.5, 100.0]}) as qfii_mock, \
             patch.object(market_pulse, "build", wraps=market_pulse.build) as mp_build, \
             patch("sys.stdout"):
            files.write_stock(s)
            fs.margin_only()
            sbl_mock.assert_called_once_with("20261211")
            dt_mock.assert_called_once_with("20261211")
            qfii_mock.assert_called_once_with("20261211")
            self.assertEqual(mp_build.call_count, 1)
            self.assertTrue(os.path.exists(mp_js))
            reloaded = files.load_previous("2330")
            last = reloaded["daily"][-1]
            self.assertEqual((last["sblShortSell"], last["sblShortBalance"],
                              last["dayTradeLots"], last["dayTradePct"], last["foreignHoldPct"]),
                             (35, 120, 620, 31.0, 74.5))
            with open(sc_js, encoding="utf-8") as f:
                sc_doc = json.loads(f.read().split("window.SCREENER=", 1)[1].rstrip(";\n"))
            sc_row = dict(zip(sc_doc["cols"], sc_doc["rows"][0]))
            self.assertEqual((sc_row["sblSell"], sc_row["sblBal"], sc_row["dayTradePct"], sc_row["fHoldPct"]),
                             (35, 120, 31.0, 74.5))
            with open(mp_js, encoding="utf-8") as f:
                mp_doc = json.loads(f.read().split("window.MARKET_PULSE=", 1)[1].rstrip(";\n"))
            self.assertEqual(mp_doc["credit"][0]["sblBal"], 120)
            self.assertEqual(mp_doc["credit"][0]["dayTradePct"], 31.0)
            self.assertEqual(mp_doc["qfii"][0]["holdPct"], 74.5)


class TestScreenerExtended(Base):

    def test_cols_prefix_preserved_and_restored_new_high(self):
        self.assertEqual(screener.COLS[:40], [
            "code", "name", "otc", "tracked",
            "close", "chgPct", "volume", "avgVol20", "ret5", "ret20", "ma20Pct",
            "f1", "f5", "f20", "fStreak",
            "t1", "t5", "t20", "tStreak",
            "d1", "d5",
            "m1", "m5", "mBal", "mChg5Pct", "mRatio",
            "mf1", "mf5",
            "hDate", "hChgPct", "big400Pct", "big400Chg", "totalLots",
            "cap", "pe", "pb", "yield", "notice", "punish", "punishEnd",
        ])
        self.assertEqual(screener.COLS[40:], [
            "dp1", "dh1", "sBal", "sQuota", "mQuota", "shortMarginRatio", "marginUtilPct",
            "sblBal", "sblSell", "dayTradePct", "fHoldPct", "sector", "ampPct",
            "turnoverRate", "newHigh", "fullDelivery", "warnDispose", "disposeTriggers",
            "punishDaysLeft", "hasNextPunish",
        ])

        dates = _trading_dates(255)
        # Pre-split price 200 -> 2:1 split at index 245 -> post-split 98..99 (NOT a new high!)
        daily = []
        for i, d in enumerate(dates):
            px = 200.0 if i < 245 else 98.0 + (i - 245) * 0.1
            daily.append({
                "date": d, "open": px, "high": px + 1.0, "low": px - 1.0, "close": px,
                "volume": 1000, "foreign": 10, "trust": 5, "dealer": 2,
                "dealerProp": 1, "dealerHedge": 1,
                "marginBalance": 100, "marginChange": 5, "marginRatio": 160.0, "marginQuota": 400,
                "shortBalance": 25, "shortChange": 2, "shortQuota": 100,
                "sblShortBalance": 50, "sblShortSell": 10,
                "dayTradeLots": 300, "dayTradePct": 30.0,
                "foreignHoldPct": 45.5, "fullDelivery": False,
                "mainForce": 10, "pe": 14.0, "pb": 2.0, "yield": 3.5,
            })
        s = {
            "code": "2330", "name": "台積電", "exchange": "TWSE", "tracked": True,
            "start": dates[0], "end": dates[-1], "sector": "半導體業",
            "daily": daily,
            "holders": [{"date": dates[200], "lots": 5000, "holders": 100, "big400Pct": 50.0}],
            "adjustments": [{"date": dates[245], "kind": "分割", "before": 200.0, "ref": 100.0, "ratio": 2.0}],
            "dividends": [],
            "notices": [{"date": dates[-2], "count": 1, "reason": "第一款"},
                        {"date": dates[-1], "count": 2, "reason": "第一款"}],
            "punishes": [],
        }
        row = screener.summarize(s, calendar=dates)
        self.assertIsNone(row["newHigh"])
        self.assertEqual(row["shortMarginRatio"], 25.0)
        self.assertEqual(row["marginUtilPct"], 25.0)
        self.assertEqual(row["turnoverRate"], 10.0)
        self.assertEqual(row["sector"], "半導體業")
        self.assertEqual(row["warnDispose"], 1)
        self.assertEqual(row["disposeTriggers"], "連3")
        self.assertIsNone(row["punishDaysLeft"])

        # True 250-day new high when today clears restored peak
        daily[-1]["high"] = 102.0
        daily[-1]["close"] = 101.5
        self.assertEqual(screener.summarize(s, calendar=dates)["newHigh"], 250)

        # Upcoming disposition (not yet started) must NOT set punishDaysLeft or fullDelivery
        s["punishes"] = [{
            "announced": dates[-1], "start": "2026-12-14", "end": "2026-12-16",
            "measure": "變更交易方法為全額交割", "condition": "連續", "interval": 5,
        }]
        row_up = screener.summarize(s, calendar=dates)
        self.assertEqual(row_up["warnDispose"], 0)
        self.assertIsNone(row_up["punishDaysLeft"])
        self.assertEqual(row_up["fullDelivery"], 0)

        # build_stock with upcoming full-delivery disposition & altered_codes=None
        mkt = {d: ({"2330": [100, 102, 99, 101, 1000]}, {}, {}) for d in dates[-2:]}
        with patch.object(pages, "fetch_page", return_value=None), \
             patch.object(files, "load_previous", return_value={}):
            built_up = fs.build_stock(
                "2330", "台積電", dates[-2:], mkt, tracked=False, rebuild_only=True,
                punishes=s["punishes"], altered_codes=None,
            )
        self.assertFalse(built_up["fullDelivery"])
        self.assertIsNone(built_up["daily"][-1]["fullDelivery"])


class TestMarketPulse(Base):

    def _make_stock(self, code, name, exchange, dates, closes, highs=None, lows=None,
                    sector=None, foreign=10, trust=2, dealer=1, m_bal=100, m_quota=500,
                    s_bal=20, sbl_bal=30, dt_pct=25.0, hold_pct=40.0, notices=(), punishes=(),
                    full_delivery=False):
        daily = []
        for i, d in enumerate(dates):
            c = closes[i]
            hi = highs[i] if highs else c
            lo = lows[i] if lows else c
            daily.append({
                "date": d, "open": c, "high": hi, "low": lo, "close": c, "volume": 1000,
                "foreign": foreign, "trust": trust, "dealer": dealer,
                "dealerProp": dealer, "dealerHedge": 0,
                "marginBalance": m_bal, "marginChange": 0, "marginRatio": 160.0,
                "marginQuota": m_quota, "shortBalance": s_bal, "shortChange": 0,
                "shortQuota": 100, "sblShortBalance": sbl_bal, "sblShortSell": 5,
                "dayTradeLots": 250, "dayTradePct": dt_pct,
                "foreignHoldPct": hold_pct, "fullDelivery": full_delivery,
                "mainForce": None, "pe": None, "pb": None, "yield": None,
            })
        return {
            "code": code, "name": name, "exchange": exchange, "tracked": False,
            "start": dates[0], "end": dates[-1], "sector": sector,
            "fullDelivery": full_delivery,
            "daily": daily,
            "holders": [{"date": dates[-1], "lots": 10000, "holders": 100, "big400Pct": 50.0}],
            "adjustments": [], "dividends": [],
            "notices": list(notices), "punishes": list(punishes),
        }

    def test_build_full_pulse_schema_and_standalone_main(self):
        dates = _trading_dates(25)
        # 2330: limit-up on last day (100 -> 110) + 20-day high + warnTomorrow 連3
        s1 = self._make_stock(
            "2330", "台積電", "TWSE", dates,
            [100.0] * 24 + [110.0],
            highs=[100.0] * 24 + [110.0],
            lows=[100.0] * 24 + [100.0],
            sector="半導體業", hold_pct=75.0,
            notices=[{"date": dates[-2], "count": 1, "reason": "第一款"},
                     {"date": dates[-1], "count": 2, "reason": "第一款"}],
        )
        # 6488: TPEx limit-down (100 -> 90) + active punish exiting soon
        s2 = self._make_stock(
            "6488", "環球晶", "TPEx", dates,
            [100.0] * 24 + [90.0],
            highs=[100.0] * 24 + [100.0],
            lows=[100.0] * 24 + [90.0],
            sector="半導體業", hold_pct=25.0,
            punishes=[{"announced": "2026-12-01", "start": "2026-12-02", "end": "2026-12-15",
                       "measure": "預收款券", "condition": "連續", "interval": 20}],
        )
        # 1213: flat + full delivery + upcoming punish
        s3 = self._make_stock(
            "1213", "大飲", "TWSE", dates,
            [20.0] * 25,
            sector="食品工業", hold_pct=None, full_delivery=True,
            punishes=[{"announced": dates[-1], "start": "2026-12-14", "end": "2026-12-28",
                       "measure": "變更交易方法", "condition": "財務", "interval": 45}],
        )
        # 0050: ETF, must be excluded from breadth, sectors, movers
        s4 = self._make_stock(
            "0050", "台灣50", "TWSE", dates,
            [100.0] * 24 + [105.0],
            sector="ETF", hold_pct=10.0,
        )

        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        out_path = os.path.join(tmp, "market-pulse.js")
        out = market_pulse.build(
            [s1, s2, s3, s4],
            calendar=dates,
            qfii_map={"2330": [75.0, 100.0], "6488": [25.0, 100.0]},
            path=out_path,
        )

        self.assertEqual(out["date"], dates[-1])
        self.assertTrue(os.path.exists(out_path))
        with open(out_path, encoding="utf-8") as f:
            self.assertTrue(f.read().startswith("window.MARKET_PULSE="))

        # Disposal
        d = out["disposal"]
        self.assertEqual([x["code"] for x in d["warnTomorrow"]], ["2330"])
        self.assertEqual(d["warnTomorrow"][0]["triggers"], ["連3"])
        self.assertEqual([x["code"] for x in d["activePunish"]], ["6488"])
        self.assertEqual(d["activePunish"][0]["daysLeft"], 2)
        self.assertTrue(d["activePunish"][0]["preCollect"])
        self.assertEqual([x["code"] for x in d["upcomingPunish"]], ["1213"])
        self.assertEqual(d["upcomingPunish"][0]["startsIn"], 1)
        self.assertIsNone(d["upcomingPunish"][0]["daysLeft"])
        self.assertEqual([x["code"] for x in d["fullDelivery"]], ["1213"])

        # Breadth (ordinary stocks only: 2330, 6488, 1213)
        b = out["breadth"]
        self.assertEqual((b["total"], b["up"], b["down"], b["flat"]), (3, 1, 1, 1))
        self.assertEqual((b["limitUp"], b["limitDown"]), (1, 1))
        self.assertEqual(b["medianPct"], 0.0)
        self.assertEqual(sum(x["count"] for x in b["bins"]), 3)
        bins_by_lbl = {x["label"]: x["count"] for x in b["bins"]}
        self.assertEqual(b["bins"][0]["label"], "跌停")
        self.assertEqual(b["bins"][-1]["label"], "漲停")
        self.assertEqual((bins_by_lbl["跌停"], bins_by_lbl["漲停"]), (1, 1))
        for pct, label in ((-9.5, "<-6%"), (-6.5, "<-6%"), (-6.0, "-6~-3%"),
                           (6.0, "3~6%"), (6.5, ">6%"), (9.5, ">6%")):
            self.assertEqual(market_pulse._bin_label(100 + pct, 100, pct), label)
            self.assertIn(label, bins_by_lbl)
        self.assertEqual(b["twse"]["total"], 2)
        self.assertEqual(b["tpex"]["total"], 1)

        # Sectors
        secs = {x["sector"]: x for x in out["sectors"]}
        self.assertNotIn("ETF", secs)
        self.assertEqual(secs["半導體業"]["count"], 2)
        self.assertEqual(secs["半導體業"]["codes"], ["2330", "6488"])
        self.assertEqual(secs["半導體業"]["avgChgPct"], 0.0)

        # Movers
        mv = out["movers"]
        self.assertEqual([x["code"] for x in mv["gainers"]], ["2330"])
        self.assertEqual([x["code"] for x in mv["losers"]], ["6488"])
        self.assertEqual([x["code"] for x in mv["newHigh20"]], ["2330"])
        self.assertEqual(mv["newHigh250"], [])

        # Credit & QFII
        self.assertEqual(len(out["credit"]), 4)
        self.assertEqual(out["credit"][0]["shortMarginRatio"], 20.0)
        self.assertEqual([(x["code"], x["holdPct"], x["limitPct"]) for x in out["qfii"]],
                         [("2330", 75.0, 100.0), ("6488", 25.0, 100.0), ("0050", 10.0, None)])

        # Standalone main() reads built stock files offline
        stocks_dir = os.path.join(tmp, "stocks")
        with patch.object(files, "OUT_DIR", stocks_dir), \
             patch.object(fd, "RAW_DIR", os.path.join(tmp, "raw")), \
             patch.object(market_pulse, "MARKET_PULSE_JS", os.path.join(tmp, "pulse2.js")), \
             patch("sys.stdout"):
            for st in (s1, s2, s3, s4):
                files.write_stock(st)
            market_pulse.main()
            self.assertTrue(os.path.exists(os.path.join(tmp, "pulse2.js")))

    def test_movers_per_market_limit_and_newhigh_sort_and_upcoming_full_delivery(self):
        dates = _trading_dates(255)
        stocks = []
        # 30 TWSE gainers (2300..2329) + 30 TPEx gainers (5300..5329)
        # First 25 TWSE stocks have huge 250d high but tiny +0.1%..+2.5% gain;
        # next 5 TWSE stocks have 60d high with +8.0%..+8.4% gain so they MUST win newHigh60!
        for i in range(30):
            tw_code = str(2300 + i)
            if i < 25:
                closes = [100.0] * 254 + [round(100.1 + i * 0.1, 2)]
                nh_closes = closes
            else:
                # 60d high (last 60 days peaked at 105, older peak 200 prevents 250d high)
                nh_closes = [200.0] * 195 + [100.0] * 59 + [round(108.0 + (i - 25) * 0.1, 2)]
            stocks.append(self._make_stock(
                tw_code, f"TW{i}", "TWSE", dates, nh_closes, sector="電子零組件業",
            ))
            tp_code = str(5300 + i)
            tp_closes = [100.0] * 254 + [round(101.0 + i * 0.2, 2)]
            stocks.append(self._make_stock(
                tp_code, f"TP{i}", "TPEx", dates, tp_closes, sector="半導體業",
            ))

        # Stock with upcoming full-delivery disposition (not yet active):
        # should NOT be in fullDelivery list, while upcomingPunish[].fullDelivery is True.
        stocks.append(self._make_stock(
            "6166", "凌華", "TWSE", dates, [50.0] * 255, sector="電腦及週邊設備業",
            punishes=[{"announced": dates[-1], "start": "2026-12-14", "end": "2026-12-28",
                       "measure": "變更交易方法為全額交割", "condition": "連續", "interval": 20}],
        ))

        out = market_pulse.build(stocks, calendar=dates, altered_codes=set(), write_file=False)
        gainers = out["movers"]["gainers"]
        self.assertEqual(sum(1 for x in gainers if x["otc"] == 0), 25)
        self.assertEqual(sum(1 for x in gainers if x["otc"] == 1), 25)
        nh60 = out["movers"]["newHigh60"]
        tw_nh60_codes = [x["code"] for x in nh60 if x["otc"] == 0]
        # Top 5 TWSE 60-day highs (+8.0%..+8.4%) appear at the top of newHigh60
        for code in ("2329", "2328", "2327", "2326", "2325"):
            self.assertIn(code, tw_nh60_codes[:5])
            self.assertEqual(next(x["newHigh"] for x in nh60 if x["code"] == code), 60)

        self.assertEqual(out["disposal"]["fullDelivery"], [])
        self.assertEqual([x["code"] for x in out["disposal"]["upcomingPunish"]], ["6166"])
        self.assertTrue(out["disposal"]["upcomingPunish"][0]["fullDelivery"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
