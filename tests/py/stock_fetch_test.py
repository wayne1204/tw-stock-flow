#!/usr/bin/env python3
"""
Unit tests for fetch_stocks.py parsers. Fully offline: every input is a small
inline excerpt shaped like the real response, and SESSION.get is patched to
fail loudly if anything tries the network.

Run with:  python3 tests/py/stock_fetch_test.py
"""

import json
import os
import sys
import unittest
from unittest.mock import patch

PIPELINE_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(
    os.path.abspath(__file__)))), "pipeline")
sys.path.insert(0, PIPELINE_DIR)

import disposal  # noqa: E402
import fetch_data  # noqa: E402
import exchange_tables as tables  # noqa: E402
import fetch_stocks as fs  # noqa: E402
import screener  # noqa: E402
import stock_files as files  # noqa: E402
import stock_pages as pages  # noqa: E402


class NetworkAccessAttempted(BaseException):
    """BaseException so fetch()'s `except Exception` retry loop cannot swallow it."""


def _no_network(*_a, **_k):
    raise NetworkAccessAttempted("a test tried to hit the network")


class Base(unittest.TestCase):
    def setUp(self):
        # Guard every requests.Session (including per-worker sessions created
        # in stock_pages._worker_session), not only fetch_data.SESSION.
        p = patch.object(pages.requests.Session, "get", side_effect=_no_network)
        p.start()
        self.addCleanup(p.stop)
        # Never let a test overwrite the real home-page tally.
        import tempfile
        d = tempfile.mkdtemp()
        self.addCleanup(__import__("shutil").rmtree, d)
        self.mc_js = os.path.join(d, "margin-call.js")
        p = patch.object(files, "MARGIN_CALL_JS", self.mc_js)
        p.start()
        self.addCleanup(p.stop)
        p = patch.object(screener, "SCREENER_JS", os.path.join(d, "screener.js"))
        p.start()
        self.addCleanup(p.stop)


class TestT86(Base):
    FIELDS = ["證券代號", "證券名稱", "外陸資買進股數(不含外資自營商)", "外陸資賣出股數(不含外資自營商)",
              "外陸資買賣超股數(不含外資自營商)", "外資自營商買進股數", "外資自營商賣出股數",
              "外資自營商買賣超股數", "投信買進股數", "投信賣出股數", "投信買賣超股數",
              "自營商買賣超股數", "自營商買進股數(自行買賣)", "自營商賣出股數(自行買賣)",
              "自營商買賣超股數(自行買賣)", "自營商買進股數(避險)", "自營商賣出股數(避險)",
              "自營商買賣超股數(避險)", "三大法人買賣超股數"]
    ROW = ["2327", "國巨*  ", "10,486,351", "14,203,233", "-3,716,882", "0", "0", "1,000",
           "1,348,593", "197,000", "1,151,593", "-1,544,564", "44,295", "1,150,392",
           "-1,106,097", "226,004", "664,471", "-438,467", "-4,109,853"]

    def test_columns_by_name(self):
        rows = tables.slim_t86({"fields": self.FIELDS, "data": [self.ROW]})["rows"]
        # foreign = 外陸資 + 外資自營商; dealer = the total column, not a sub-desk
        self.assertEqual(rows["2327"], [-3715882, 1151593, -1544564])

    def test_dirty_value_is_none_not_zero(self):
        row = list(self.ROW)
        row[10] = "--"
        self.assertIsNone(tables.slim_t86({"fields": self.FIELDS, "data": [row]})["rows"]["2327"][1])


class TestMargin(Base):
    def test_margin_rows(self):
        payload = {"tables": [
            {"fields": ["項目", "買進", "賣出", "現金(券)償還", "前日餘額", "今日餘額"],
             "data": [["融資(交易單位)", "1", "2", "3", "4", "5"]]},
            {"fields": ["代號", "名稱", "買進", "賣出", "現金償還", "前日餘額", "今日餘額",
                        "次一營業日限額", "買進", "賣出", "現券償還", "前日餘額", "今日餘額"],
             "data": [["2327", "國巨*", "1,142", "1,257", "11", "51,866", "51,740",
                       "514,682", "57", "26", "0", "391", "360"]]},
        ]}
        # The first 前日餘額/今日餘額 pair is 融資, not 融券
        self.assertEqual(tables.slim_margin(payload)["rows"], {"2327": [51866, 51740]})


class TestQuotes(Base):
    def test_quote_table_found_by_header(self):
        payload = {"tables": [
            {"fields": ["指數", "收盤指數"], "data": [["發行量加權股價指數", "40,000"]]},
            {"fields": ["證券代號", "證券名稱", "成交股數", "成交筆數", "成交金額", "開盤價",
                        "最高價", "最低價", "收盤價", "漲跌(+/-)"],
             "data": [["2330", "台積電", "43,046,982", "1", "1", "2,430.00", "2,445.00",
                       "2,420.00", "2,420.00", "<p>-</p>"],
                      ["9999", "停牌股", "0", "0", "0", "--", "--", "--", "--", ""]]},
        ]}
        out = tables.slim_quotes(payload)
        self.assertEqual(out["rows"]["2330"], [2430, 2445, 2420, 2420, 43047])
        self.assertEqual(out["names"]["2330"], "台積電")
        # No trade: prices are gaps, not zeros
        self.assertEqual(out["rows"]["9999"][:4], [None, None, None, None])

    def test_universe(self):
        ok = ["2330", "0050", "00878", "00632R"]
        no = ["2881A", "01001T", "020000", "910322", "1101B"]
        self.assertTrue(all(fs.UNIVERSE_RE.fullmatch(c) for c in ok))
        self.assertFalse(any(fs.UNIVERSE_RE.fullmatch(c) for c in no))


class TestTpex(Base):
    def test_quotes(self):
        payload = {"stat": "ok", "tables": [{"fields": [
            "代號", "名稱", "收盤 ", "漲跌", "開盤 ", "最高 ", "最低", "成交股數  ", " 成交金額(元)"],
            "data": [["6488", "環球晶", "902.00", "-21.00", "936.00", "936.00", "890.00",
                      "14,831,000", "1"]]}]}
        out = tables.slim_tpex_quotes(payload)
        self.assertEqual(out["rows"]["6488"], [936, 936, 890, 902, 14831])
        self.assertEqual(out["names"]["6488"], "環球晶")

    def test_inst_by_position_with_sum_check(self):
        fields = ["代號", "名稱"] + ["買進股數", "賣出股數", "買賣超股數"] * 7 + ["三大法人買賣超股數合計"]
        good = ["6488", "環球晶", "3,922,489", "8,379,161", "-4,456,672", "0", "0", "0",
                "3,922,489", "8,379,161", "-4,456,672", "246,714", "25,000", "221,714",
                "85,700", "182,440", "-96,740", "928,297", "978,990", "-50,693",
                "1,013,997", "1,161,430", "-147,433", "-4,382,391"]
        bad = list(good)
        bad[0], bad[23] = "9999", "1"          # nets no longer add up: layout changed
        out = tables.slim_tpex_inst({"tables": [{"fields": fields, "data": [good, bad]}]})
        self.assertEqual(out["rows"], {"6488": [-4456672, 221714, -147433]})

    def test_inst_pre_2018_layout(self):
        # 16 columns, before TPEx split out 外資自營商 (2018-01-15)
        fields = ["代號", "名稱", "外資及陸資買股數", "外資及陸資賣股數", "外資及陸資淨買股數",
                  "投信買進股數", "投信賣股數", "投信淨買股數", "自營淨買股數",
                  "自營商(自行買賣)買股數", "自營商(自行買賣)賣股數", "自營商(自行買賣)淨買股數",
                  "自營商(避險)買股數", "自營商(避險)賣股數", "自營商(避險)淨買股數", "三大法人買賣超股數"]
        good = ["00679B", "元大美債20年", "30,000", "0", "30,000", "0", "0", "0", "-2,400,000",
                "0", "249,000", "-249,000", "1,385,000", "3,536,000", "-2,151,000", "-2,370,000"]
        bad = list(good)
        bad[0], bad[15] = "9999", "1"
        out = tables.slim_tpex_inst({"tables": [{"fields": fields, "data": [good, bad]}]})
        self.assertEqual(out["rows"], {"00679B": [30000, 0, -2400000]})

    def test_inst_unknown_layout_is_no_data(self):
        out = tables.slim_tpex_inst({"tables": [{"fields": ["代號", "名稱", "x"], "data": [["1", "a", "2"]]}]})
        self.assertTrue(out.get("_empty"))

    def test_margin(self):
        payload = {"tables": [{"fields": ["代號", "名稱", "前資餘額(張)", "資買", "資賣", "現償",
                                          "資餘額", "資屬證金"],
                               "data": [["6488", "環球晶", "13,977", "1,009", "1,014", "3", "13,969", "221"]]}]}
        self.assertEqual(tables.slim_tpex_margin(payload)["rows"], {"6488": [13977, 13969]})

    def test_unpublished_day_is_empty_not_final(self):
        # TPEx answers stat "ok" with an empty table before it publishes a day
        self.assertTrue(tables.slim_tpex_quotes({"stat": "ok", "tables": [{"fields": [], "data": []}]})["_empty"])
        self.assertEqual(tables._tpex_date("20261016"), "2026/10/16")


class TestHoldersFreshness(Base):
    def test_weekly_after_saturday(self):
        from datetime import date
        f = lambda d: pages.holders_fresh_since(date.fromisoformat(d))  # noqa: E731
        self.assertEqual(f("2026-10-17"), "2026-10-17")   # Saturday itself
        self.assertEqual(f("2026-10-19"), "2026-10-17")   # Monday
        self.assertEqual(f("2026-10-23"), "2026-10-17")   # Friday
        self.assertEqual(f("2026-10-24"), "2026-10-24")


class TestTdccHolders(Base):
    """TDCC Open Data 1-5 CSV parsing, ROUND_HALF_UP aggregation, and placeholder filtering."""

    HEADER = "\ufeff資料日期,證券代號,持股分級,人數,股數,占集保庫存數比例%\r\n"

    @staticmethod
    def _stock_csv(d, code, rows):
        return "".join(f"{d},{code},{lvl},{ppl},{sh},{pct}\r\n" for lvl, ppl, sh, pct in rows)

    def test_parse_2330_with_level16_adjustment_and_trailing_spaces(self):
        # Live 2026-12-24 TDCC snapshot for 2330 (level 16 non-zero; CSV % column truncated)
        csv_body = self.HEADER + self._stock_csv("20261224", "2330  ", [
            (1, 2790239, 334485898, "1.28"),
            (2, 486218, 930831235, "3.58"),
            (12, 574, 279612583, "1.07"),
            (13, 339, 235224063, "0.90"),
            (14, 220, 196677180, "0.75"),
            (15, 1467, 21807355578, "84.09"),
            (16, 4, 5684, "0.00"),
            (17, 3383316, 25932364970, "100.00"),
        ])
        snap_date, out = pages.parse_tdcc_csv(csv_body)
        self.assertEqual(snap_date, "2026-12-24")
        self.assertEqual(list(out), ["2330"])
        self.assertEqual(tuple(out["2330"].keys()), pages.HOLDER_KEYS)
        self.assertEqual(out["2330"], {
            "date": "2026-12-24",
            "lots": 25932365,
            "holders": 3383316,
            "avgLots": 7.66,
            "big400Pct": 86.84,
            "big400": 2600,
            "big1000": 1467,
            "big1000Pct": 84.09,
        })

    def test_round_half_up_boundaries_zero_whales_etf_and_placeholder_drop(self):
        csv_body = (
            self.HEADER
            # 2255: 60932.5 lots -> ROUND_HALF_UP = 60933 (banker's round would give 60932)
            + self._stock_csv("20261224", "2255  ", [
                (15, 5, 50000000, "82.05"),
                (17, 1000, 60932500, "100.00"),
            ])
            # 1531: exact shares_17 / 1000 / holders = 14.405... -> 14.41 (using rounded lots would give 14.40)
            + self._stock_csv("20261224", "1531  ", [
                (17, 2000, 28810000 - 499, "100.00"),  # 28809.501 / 2000 = 14.40475 -> 14.40; test exact half-up below
            ])
            # 0057: 0 big400 and 0 big1000
            + self._stock_csv("20261224", "0057  ", [
                (1, 2671, 1527000, "100.00"),
                (12, 0, 0, "0.00"),
                (13, 0, 0, "0.00"),
                (14, 0, 0, "0.00"),
                (15, 0, 0, "0.00"),
                (17, 2671, 1527000, "100.00"),
            ])
            # 0051: big400 > 0, big1000 == 0
            + self._stock_csv("20261224", "0051  ", [
                (12, 6, 4157850, "15.69"),
                (15, 0, 0, "0.00"),
                (17, 12778, 26500000, "100.00"),
            ])
            # 00632R: letter-suffix ETF
            + self._stock_csv("20261224", "00632R", [
                (12, 483, 300000000, "13.93"),
                (15, 209, 797960000, "37.05"),
                (17, 53163, 2153708000, "100.00"),
            ])
            # Split/cap-red placeholder (< 100 holders): must be dropped
            + self._stock_csv("20261224", "2327  ", [
                (15, 1, 2063128462, "100.00"),
                (17, 1, 2063128462, "100.00"),
            ])
            # Zero shares or missing level 17: must be dropped
            + self._stock_csv("20261224", "9991  ", [(17, 500, 0, "0.00")])
            + self._stock_csv("20261224", "9992  ", [(15, 500, 1000000, "100.00")])
        )
        snap_date, out = pages.parse_tdcc_csv(csv_body)
        self.assertEqual(snap_date, "2026-12-24")
        self.assertEqual(out["2255"]["lots"], 60933)
        self.assertEqual(out["2255"]["big1000Pct"], 82.06)
        self.assertEqual((out["0057"]["big400"], out["0057"]["big400Pct"],
                          out["0057"]["big1000"], out["0057"]["big1000Pct"]),
                         (0, 0.0, 0, 0.0))
        self.assertEqual((out["0051"]["big400"], out["0051"]["big400Pct"],
                          out["0051"]["big1000"], out["0051"]["big1000Pct"]),
                         (6, 15.69, 0, 0.0))
        self.assertIn("00632R", out)
        self.assertNotIn("2327", out)
        self.assertNotIn("9991", out)
        self.assertNotIn("9992", out)

    def test_avg_lots_uses_unrounded_shares_not_rounded_lots(self):
        # shares = 100,499 -> exact lots = 100.499, rounded lots = 100.
        # With holders = 100: exact avg = 1.00499 -> 1.00; with shares = 100,500 -> exact avg = 1.005 -> 1.01
        # With shares = 1,440,500 and holders = 100 -> exact avg = 14.405 -> 14.41 (rounded lots 1441 -> 14.41)
        # With shares = 14,405,400 and holders = 1000 -> exact avg = 14.4054 -> 14.41;
        # while shares = 14,404,900 -> rounded lots = 14405 (14.41) vs exact 14.4049 -> 14.40!
        csv_body = self.HEADER + self._stock_csv("20261224", "1531  ", [
            (17, 1000, 14404900, "100.00"),
        ])
        _, out = pages.parse_tdcc_csv(csv_body)
        self.assertEqual(out["1531"]["lots"], 14405)
        self.assertEqual(out["1531"]["avgLots"], 14.40)

    def test_rejects_empty_html_and_malformed_csv(self):
        for bad in ("", None, "<html><body>503 Service Unavailable</body></html>",
                    "a,b,c\n1,2,3\n", self.HEADER):
            self.assertEqual(pages.parse_tdcc_csv(bad), (None, {}))


class TestAdjustments(Base):
    """Splits and capital reductions: listed by TWSE, or inferred from a halt and a gap."""

    def test_listed_event(self):
        p = {"stat": "OK", "fields": ["恢復買賣日期", "股票代號", "名稱", "停止買賣前收盤價格",
                                      "恢復買賣參考價", "漲停價格"],
             "data": [["114/08/25", "2327", "國巨", "546.00", "136.50", "150.00"]]}
        self.assertEqual(tables.slim_adjust(p)["rows"], [["2327", "2025-08-25", 546.0, 136.5]])

    def test_reference_price_from_change(self):
        p = {"tables": [{"fields": ["證券代號", "收盤價", "漲跌(+/-)", "漲跌價差"],
                         "data": [["0050", "47.57", "<p style= color:red>+</p>", "0.41"],
                                  ["2330", "1,000.00", "<p style= color:green>-</p>", "5.00"],
                                  ["1101", "30.00", "<p> </p>", "0.00"],
                                  ["9999", "--", "X", "0.00"],
                                  ["6669", "2,610.00", "<p>X</p>", "0.00"]]}]}
        self.assertEqual(tables.slim_reference(p)["rows"], {"0050": 47.16, "2330": 1005.0, "1101": 30.0})

    cal = ["2025-06-09", "2025-06-10", "2025-06-11", "2025-06-12", "2025-06-13", "2025-06-16",
           "2025-06-17", "2025-06-18"]

    def rows(self, *pairs):
        return [{"date": d, "open": o, "close": c} for d, o, c in pairs]

    def test_inferred_split_uses_the_reference_price(self):
        d = self.rows(("2025-06-10", 188, 188.65), ("2025-06-18", 47.5, 47.57))
        ev = tables.infer_splits(d, self.cal, reference=lambda day: 47.16)
        self.assertEqual([(e["date"], e["kind"], round(e["ratio"], 3), "estimated" in e) for e in ev],
                         [("2025-06-18", "分割", 4.0, False)])

    def test_without_a_reference_the_ratio_is_estimated(self):
        d = self.rows(("2025-06-10", 6, 6.82), ("2025-06-18", 27.3, 27.4))
        ev = tables.infer_splits(d, self.cal)
        self.assertEqual([(e["kind"], e["ratio"], e["estimated"]) for e in ev], [("反分割", 0.25, True)])

    def test_split_without_a_halt(self):
        # 6669 resumed the next session after a 1:3 split, 7800 -> 2790
        ev = tables.infer_splits(self.rows(("2025-06-17", 7115, 7800), ("2025-06-18", 2790, 2610)), self.cal)
        self.assertEqual([(e["date"], e["kind"], e["ratio"], e["estimated"]) for e in ev],
                         [("2025-06-18", "分割", 3.0, True)])

    def test_limit_move_or_no_round_ratio_is_not_a_split(self):
        # A limit-down day, and a halt that resumes at an odd ratio
        self.assertEqual(tables.infer_splits(self.rows(("2025-06-17", 100, 100), ("2025-06-18", 90, 90)),
                                         self.cal), [])
        self.assertEqual(tables.infer_splits(self.rows(("2025-06-10", 100, 100), ("2025-06-18", 40, 40)),
                                         self.cal), [])

    def test_listed_events_win_and_need_sessions_on_both_sides(self):
        d = self.rows(("2025-06-10", 546, 546), ("2025-06-18", 140, 140))
        listed = [{"date": "2025-06-18", "kind": "面額變更", "before": 546, "ref": 136.5, "ratio": 4.0},
                  {"date": "2025-06-09", "kind": "減資", "before": 1, "ref": 2, "ratio": 0.5}]
        self.assertEqual(fs.adjust_events(d, self.cal, listed), listed[:1])

    def test_cash_capred_and_tpex_capred_shares_ratio(self):
        # TWSE cash capital reduction (退還股款): par NT$10 -> sharesRatio = (before - 10)/(ref - 10)
        p_tw = {"stat": "OK",
                "fields": ["恢復買賣日期", "股票代號", "名稱", "停止買賣前收盤價格", "恢復買賣參考價", "減資原因"],
                "data": [["113/04/01", "3308", "聯德", "28.20", "31.26", "退還股款"]]}
        row_tw = tables.slim_adjust(p_tw)["rows"][0]
        self.assertEqual(row_tw[:4], ["3308", "2024-04-01", 28.2, 31.26])
        self.assertAlmostEqual(row_tw[4], (28.2 - 10) / (31.26 - 10), places=5)
        # TPEx revivt table with 7-digit ROC date and HTML detail
        p_tp = {"stat": "ok", "tables": [{
            "fields": ["恢復買賣日期", "股票代號", "名稱", "最後交易日之收盤價格", "減資恢復買賣開始日參考價格", "減資原因", "詳細資料"],
            "data": [["1130205", "3064", "泰偉", "10.65", "35.50", "彌補虧損",
                      "<table><tr><th>每壹仟股換發新股票:</th><td>300.00000000&nbsp股</td></tr></table>"]]}]}
        self.assertEqual(tables.slim_adjust(p_tp)["rows"], [["3064", "2024-02-05", 10.65, 35.5]])

    def test_twse_and_tpex_dividends(self):
        p_tw = {"stat": "OK",
                "fields": ["資料日期", "股票代號", "股票名稱", "除權息前收盤價", "除權息參考價",
                           "權值+息值", "權/息", "漲停價格", "跌停價格", "開盤競價基準", "減除股利參考價"],
                "data": [
                    ["113年07月01日", "1101", "台泥", "34.20", "33.20", "1.00", "息", "36.5", "29.9", "33.2", "33.20"],
                    ["113年06月19日", "3518", "柏騰", "32.00", "31.12", "0.87", "權", "35.2", "28.05", "32.0", "32.00"],  # pure SPO: skipped
                    ["113年07月10日", "2884", "玉山金", "28.60", "26.00", "2.60", "權", "28.6", "23.4", "26.0", "26.00"],
                    ["113年07月05日", "5706", "鳳凰", "78.10", "69.18", "8.92", "權息", "76.0", "62.3", "69.2", "69.18"],
                ]}
        self.assertEqual(tables.slim_twse_dividends(p_tw)["rows"], [
            ["1101", "2024-07-01", "除息", 34.2, 33.2],
            ["2884", "2024-07-10", "除權", 28.6, 26.0, 1.1],
            ["5706", "2024-07-05", "除權息", 78.1, 69.18],
        ])
        det_payload = {
            "stat": "ok",
            "fields": ["股票代號", "股票名稱", "(每股配發現金股利)除息", "(增資配股) 除權",
                       "A. 按普通股股東持股比例每千股無償配股"],
            "data": [["5706  ", "鳳凰", "2 元／股", "", "100 股"]],
        }
        self.assertEqual(tables.slim_twse_div_detail(det_payload), {"stat": "OK", "free": 100.0})
        def fake_fetch(endpoint, path, params, key, rebuild_only=False, slim=None, **kw):
            if endpoint == "TWT49U_EX":
                return slim(p_tw)
            if endpoint == "TWT49U_DETAIL":
                return slim(det_payload)
            return None
        with patch.object(fetch_data, "fetch", side_effect=fake_fetch):
            divs = tables.fetch_dividends(["202407"])
        self.assertEqual(divs["5706"][0]["kind"], "除權息")
        self.assertAlmostEqual(divs["5706"][0]["sharesRatio"], 1.1, places=6)
        self.assertNotIn("sharesRatio", divs["1101"][0])
        p_tp = {"stat": "ok", "tables": [{
            "fields": ["除權息日期", "代號", "名稱", "除權息前收盤價", "除權息參考價", "權值", "息值",
                       "權值+息值", "權/息", "減除股利參考價", "現金股利", "每仟股無償配股"],
            "data": [["113/06/21", "5904", "寶雅", "526.00", "500.00", "5.0", "21.0", "26.0", "除權息",
                      "500.00", "21.0", "10.000000"]],
        }]}
        self.assertEqual(tables.slim_tpex_dividends(p_tp)["rows"], [
            ["5904", "2024-06-21", "除權息", 526.0, 500.0, 1.01],
        ])


class TestBrokers(Base):
    def test_parse(self):
        body = ("<div class=\"t11\">單位：張　最後更新日：2026/10/16</div>"
                "<TR><TD class=\"t2\">買超券商</TD><TD>買進</TD><TD>賣出</TD><TD>買超</TD><TD>佔成交比重</TD>"
                "<TD>賣超券商</TD><TD>買進</TD><TD>賣出</TD><TD>賣超</TD><TD>佔成交比重</TD></TR>"
                "<TR><TD class=\"t4t1\" nowrap><a href=\"x\">新加坡商瑞銀</a></TD><TD>2,129</TD>"
                "<TD>855</TD><TD>1,274</TD><TD>3.51%</TD><TD><a href=\"y\">美林</a></TD>"
                "<TD>566</TD><TD>3,235</TD><TD>2,669</TD><TD>7.36%</TD></tr>")
        b = pages.parse_brokers(body)
        self.assertEqual(b["updated"], "2026-10-16")
        self.assertEqual(b["buy"], [{"name": "新加坡商瑞銀", "buy": 2129, "sell": 855,
                                     "net": 1274, "pct": 3.51}])
        self.assertEqual(b["sell"][0]["name"], "美林")

    def test_page_totals(self):
        body = ("<div>最後更新日：2026/10/08</div><TR><TD><a>x</a></TD><TD>1</TD><TD>0</TD><TD>1</TD>"
                "<TD>1%</TD><TD><a>y</a></TD><TD>0</TD><TD>1</TD><TD>1</TD><TD>1%</TD></TR>"
                "<tr><td>合計買超張數</td><td>3,804</td><td>合計賣超張數</td><td>13,043</td></tr>")
        b = pages.parse_brokers(body)
        self.assertEqual((b["totalBuy"], b["totalSell"]), (3804, 13043))

    def test_empty_page(self):
        self.assertIsNone(pages.parse_brokers("<html>無資料</html>"))


class TestTrackedPages(Base):
    """A tracked stock asks for each session's table and the 5/20-day windows only."""

    @staticmethod
    def page(d, tb, ts):
        y, m, dd = d.split("-")
        return (f"<div>最後更新日：{y}/{int(m)}/{int(dd)}</div><TR><TD><a>x</a></TD><TD>9</TD>"
                "<TD>0</TD><TD>9</TD><TD>1%</TD><TD><a>y</a></TD><TD>0</TD><TD>4</TD><TD>4</TD>"
                f"<TD>1%</TD></TR><tr><td>合計買超張數</td><td>{tb}</td>"
                f"<td>合計賣超張數</td><td>{ts}</td></tr>")

    def test_pages_and_main_force(self):
        days = ["2026-10-15", "2026-10-16"]
        quotes = {"2327": [1, 2, 1, 2, 1000]}
        market = {d: (quotes, {}, {}) for d in days}
        seen = []

        def fake_fetch_page(source, key, url, encoding, rebuild_only=False, permanent=False,
                            fresh_since=None):
            seen.append(source if source != "DJ_ZCO" else f"DJ_ZCO{key[4:]}")
            if source == "DJ_ZCO_DAY":
                d = key.split("_")[1]
                d = f"{d[:4]}-{d[4:6]}-{d[6:]}"
                return self.page(d, 300 if d == days[0] else 50, 100)
            if source == "DJ_ZCO":
                return self.page(days[-1], 1, 1)
            return None

        import tempfile
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data, "RAW_DIR", tmp), \
             patch.object(pages, "fetch_page", side_effect=fake_fetch_page), \
             patch.object(files, "load_previous", return_value={}):
            s = fs.build_stock("2327", "國巨", days, market, tracked=True)

        self.assertEqual(sorted(seen), ["DJ_ZCO_2", "DJ_ZCO_4", "DJ_ZCO_DAY", "DJ_ZCO_DAY"])
        self.assertEqual(sorted(s["brokers"]), ["20", "5"])
        self.assertEqual([r["mainForce"] for r in s["daily"]], [200, -50])
        self.assertEqual(sorted(s["brokerDaily"]), days)

    def test_days_before_broker_window_are_cache_only(self):
        days = ["2025-10-20", "2026-10-16"]
        market = {d: ({"2327": [1, 2, 1, 2, 1000]}, {}, {}) for d in days}
        calls = []

        def fake_fetch_page(source, key, url, encoding, rebuild_only=False, permanent=False,
                            fresh_since=None):
            calls.append((source, key, rebuild_only))
            return None

        import tempfile
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data, "RAW_DIR", tmp), \
             patch.object(pages, "fetch_page", side_effect=fake_fetch_page), \
             patch.object(files, "load_previous", return_value={}):
            fs.build_stock("2327", "國巨", days, market, tracked=True, broker_from="2025-10-22")
        day_calls = {k: ro for src, k, ro in calls if src == "DJ_ZCO_DAY"}
        self.assertEqual(day_calls, {"2327_20251020": True, "2327_20261016": False})


class TestDjPacing(Base):
    """A failure doubles the DJ delay; a run of clean requests halves it again."""

    def test_backs_off_then_recovers(self):
        import tempfile
        from unittest.mock import MagicMock
        ok = MagicMock(content=b"x")
        replies = [OSError("timeout"), ok] + [ok] * pages.DJ_RECOVER

        def fake_get(*_a, **_k):
            r = replies.pop(0)
            if isinstance(r, Exception):
                raise r
            return r

        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data.SESSION, "get", side_effect=fake_get), \
             patch.object(fetch_data, "_cache_path",
                          side_effect=lambda s, k: os.path.join(tmp, f"{s}_{k}.json")), \
             patch.object(pages, "_dj", {"sleep": pages.DJ_SLEEP, "ok": 0}), \
             patch.object(pages.time, "sleep"), patch("sys.stderr"):
            pages.fetch_page("DJ_ZCO_DAY", "k0", "u", "big5")
            self.assertEqual(pages._dj["sleep"], pages.DJ_SLEEP * 2)
            for i in range(1, pages.DJ_RECOVER):
                pages.fetch_page("DJ_ZCO_DAY", f"k{i}", "u", "big5")
            self.assertEqual(pages._dj["sleep"], pages.DJ_SLEEP)

    def test_backoff_cooldown_avoids_compounding_simultaneous_errors(self):
        import tempfile
        from unittest.mock import MagicMock
        ok = MagicMock(content=b"x")
        replies = [OSError("t1"), OSError("t2"), ok]

        def fake_get(*_a, **_k):
            r = replies.pop(0)
            if isinstance(r, Exception):
                raise r
            return r

        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data.SESSION, "get", side_effect=fake_get), \
             patch.object(fetch_data, "_cache_path",
                          side_effect=lambda s, k: os.path.join(tmp, f"{s}_{k}.json")), \
             patch.object(pages, "_dj", {"sleep": pages.DJ_SLEEP, "ok": 0, "backed_off_at": 0.0}), \
             patch.object(pages.time, "sleep"), patch("sys.stderr"):
            pages.fetch_page("DJ_ZCO_DAY", "k0", "u", "big5")
            # Two errors within the same cooldown window double DJ_SLEEP once, not twice.
            self.assertEqual(pages._dj["sleep"], pages.DJ_SLEEP * 2)

    def test_non_retryable_4xx_fails_fast_without_retrying(self):
        import tempfile
        from unittest.mock import MagicMock
        import requests

        def make_http_err(status):
            resp = MagicMock(status_code=status)
            err = requests.HTTPError(f"{status} Client Error", response=resp)
            resp.raise_for_status.side_effect = err
            return resp

        calls = []
        sleeps = []

        def fake_get_410(*_a, **_k):
            calls.append(410)
            return make_http_err(410)

        with tempfile.TemporaryDirectory() as tmp:
            # Stale cached copy should still be returned as fallback on 410.
            stale_path = os.path.join(tmp, "DJ_ZCO_2330_2.json")
            with open(stale_path, "w", encoding="utf-8") as f:
                json.dump({"_fetchedOn": "2020-01-01", "body": "stale-body"}, f)
            with patch.object(fetch_data.SESSION, "get", side_effect=fake_get_410), \
                 patch.object(fetch_data, "_cache_path",
                              side_effect=lambda s, k: os.path.join(tmp, f"{s}_{k}.json")), \
                 patch.object(pages, "_dj", {"sleep": pages.DJ_SLEEP, "ok": 0,
                                             "backed_off_at": 0.0, "failed": 0, "offline": False}), \
                 patch.object(pages.time, "sleep", side_effect=sleeps.append), \
                 patch("sys.stderr"):
                body = pages.fetch_page("DJ_ZCO", "2330_2", "u", "cp950")
                self.assertEqual(body, "stale-body")
                self.assertEqual(len(calls), 1)
                self.assertEqual(sleeps, [])

        # Transient 429 / 503 still retry up to MAX_RETRIES.
        for status in (429, 503):
            retry_calls = []
            with tempfile.TemporaryDirectory() as tmp, \
                 patch.object(fetch_data.SESSION, "get",
                              side_effect=lambda *_a, **_k: (retry_calls.append(status), make_http_err(status))[1]), \
                 patch.object(fetch_data, "_cache_path",
                              side_effect=lambda s, k: os.path.join(tmp, f"{s}_{k}.json")), \
                 patch.object(pages, "_dj", {"sleep": pages.DJ_SLEEP, "ok": 0,
                                             "backed_off_at": 0.0, "failed": 0, "offline": False}), \
                 patch.object(pages.time, "sleep"), patch("sys.stderr"):
                self.assertIsNone(pages.fetch_page("DJ_ZCO", "2330_2", "u", "cp950"))
                self.assertEqual(len(retry_calls), fetch_data.MAX_RETRIES)

    def test_dj_circuit_breaker_trips_and_serves_cache_only(self):
        import tempfile
        from unittest.mock import MagicMock
        import requests

        def resp_410(*_a, **_k):
            resp = MagicMock(status_code=410)
            resp.raise_for_status.side_effect = requests.HTTPError("410 Gone", response=resp)
            return resp

        ok_resp = MagicMock(status_code=200, content=b"fresh-body")

        with tempfile.TemporaryDirectory() as tmp:
            stale_path = os.path.join(tmp, "DJ_ZCO_cached.json")
            with open(stale_path, "w", encoding="utf-8") as f:
                json.dump({"_fetchedOn": "2020-01-01", "body": "cached-fallback"}, f)

            # A success resets the failure streak so intermittent errors do not trip the breaker.
            seq = [resp_410] * (pages.DJ_GIVE_UP - 1) + [lambda *_a, **_k: ok_resp] + [resp_410] * (pages.DJ_GIVE_UP - 1)
            idx = {"n": 0}

            def fake_intermittent(*a, **k):
                fn = seq[idx["n"]]
                idx["n"] += 1
                return fn(*a, **k)

            dj_state = {"sleep": pages.DJ_SLEEP, "ok": 0, "backed_off_at": 0.0, "failed": 0, "offline": False}
            with patch.object(fetch_data.SESSION, "get", side_effect=fake_intermittent), \
                 patch.object(fetch_data, "_cache_path",
                              side_effect=lambda s, k: os.path.join(tmp, f"{s}_{k}.json")), \
                 patch.object(pages, "_dj", dj_state), \
                 patch.object(pages.time, "sleep"), patch("sys.stderr"):
                for i in range(len(seq)):
                    pages.fetch_page("DJ_ZCO", f"k{i}", "u", "cp950")
                self.assertFalse(dj_state["offline"])

            # Now DJ_GIVE_UP consecutive failures trip the breaker; subsequent calls issue 0 requests.
            req_count = {"n": 0}

            def counting_410(*a, **k):
                req_count["n"] += 1
                return resp_410(*a, **k)

            dj_state = {"sleep": pages.DJ_SLEEP, "ok": 0, "backed_off_at": 0.0, "failed": 0, "offline": False}
            with patch.object(fetch_data.SESSION, "get", side_effect=counting_410), \
                 patch.object(fetch_data, "_cache_path",
                              side_effect=lambda s, k: os.path.join(tmp, f"{s}_{k}.json")), \
                 patch.object(pages, "_dj", dj_state), \
                 patch.object(pages.time, "sleep"), patch("sys.stderr"):
                for i in range(pages.DJ_GIVE_UP + 5):
                    pages.fetch_page("DJ_ZCO", f"miss{i}", "u", "cp950")
                self.assertTrue(dj_state["offline"])
                self.assertEqual(req_count["n"], pages.DJ_GIVE_UP)
                # Stale cached page is still served without hitting the network.
                self.assertEqual(pages.fetch_page("DJ_ZCO", "cached", "u", "cp950"), "cached-fallback")
                self.assertEqual(req_count["n"], pages.DJ_GIVE_UP)


class TestPrefetchBrokers(Base):
    """prefetch_brokers fetches only uncached/stale DJ pages concurrently."""

    def test_skips_cached_and_pre_window_pages(self):
        import tempfile
        from datetime import date as dt_date
        days = ["2025-10-20", "2026-10-15", "2026-10-16"]
        market = {d: ({"2330": [1, 2, 1, 2, 1000]}, {}, {}) for d in days}
        seen_day, seen_period = [], []

        with tempfile.TemporaryDirectory() as tmp:
            day_dir = os.path.join(tmp, "DJ_ZCO_DAY")
            zco_dir = os.path.join(tmp, "DJ_ZCO")
            os.makedirs(day_dir)
            os.makedirs(zco_dir)
            # 2026-10-15 is already cached; 2025-10-20 is before broker_from.
            with open(os.path.join(day_dir, "2330_20261015.json"), "w") as f:
                json.dump({"_fetchedOn": "2026-10-15", "body": ""}, f)
            # _2 (5-day) is fresh today; _4 (20-day) is stale from yesterday.
            today_iso = dt_date.today().isoformat()
            with open(os.path.join(zco_dir, "2330_2.json"), "w") as f:
                json.dump({"_fetchedOn": today_iso, "body": ""}, f)
            with open(os.path.join(zco_dir, "2330_4.json"), "w") as f:
                json.dump({"_fetchedOn": "2020-01-01", "body": ""}, f)

            with patch.object(fetch_data, "RAW_DIR", tmp), \
                 patch.object(pages, "fetch_broker_day",
                              side_effect=lambda c, d: seen_day.append((c, d))), \
                 patch.object(pages, "fetch_page",
                              side_effect=lambda s, k, u, enc: seen_period.append((s, k))):
                n = pages.prefetch_brokers(["2330"], days, market, broker_from="2026-01-01")

        self.assertEqual(n, 2)
        self.assertEqual(seen_day, [("2330", "2026-10-16")])
        self.assertEqual(seen_period, [("DJ_ZCO", "2330_4")])

    def test_skips_days_in_compact_store(self):
        import tempfile
        from datetime import date as dt_date
        days = ["2026-10-15", "2026-10-16"]
        market = {d: ({"2330": [1, 2, 1, 2, 1000]}, {}, {}) for d in days}
        seen_day = []
        with tempfile.TemporaryDirectory() as tmp:
            days_dir = os.path.join(tmp, pages.DJ_DAYS_DIR)
            zco_dir = os.path.join(tmp, "DJ_ZCO")
            os.makedirs(days_dir)
            os.makedirs(zco_dir)
            with open(os.path.join(days_dir, "2330.json"), "w") as f:
                json.dump({"2026-10-15": {"buy": [], "sell": [], "totalBuy": 1, "totalSell": 0}}, f)
            today_iso = dt_date.today().isoformat()
            for suf in ("_2", "_4"):
                with open(os.path.join(zco_dir, f"2330{suf}.json"), "w") as f:
                    json.dump({"_fetchedOn": today_iso, "body": ""}, f)
            with patch.object(fetch_data, "RAW_DIR", tmp), \
                 patch.object(pages, "fetch_broker_day",
                              side_effect=lambda c, d: seen_day.append((c, d))):
                n = pages.prefetch_brokers(["2330"], days, market, broker_from="2026-01-01")
                # Planning does not pin the store in memory.
                self.assertNotIn(pages._broker_store_path("2330"), pages._broker_stores)
        self.assertEqual(n, 1)
        self.assertEqual(seen_day, [("2330", "2026-10-16")])

    def test_unreadable_store_does_not_abort_other_stocks(self):
        import tempfile
        from datetime import date as dt_date
        days = ["2026-10-16"]
        market = {d: ({"2330": [1, 2, 1, 2, 1000], "2317": [1, 2, 1, 2, 1000]}, {}, {}) for d in days}
        seen_day = []
        with tempfile.TemporaryDirectory() as tmp:
            zco_dir = os.path.join(tmp, "DJ_ZCO")
            os.makedirs(zco_dir)
            today_iso = dt_date.today().isoformat()
            for code in ("2330", "2317"):
                for suf in ("_2", "_4"):
                    with open(os.path.join(zco_dir, f"{code}{suf}.json"), "w") as f:
                        json.dump({"_fetchedOn": today_iso, "body": ""}, f)
            real_read = pages._read_broker_store_file

            def flaky_read(path):
                if path.endswith("2330.json"):
                    raise PermissionError("unreadable")
                return real_read(path)

            with patch.object(fetch_data, "RAW_DIR", tmp), \
                 patch.object(pages, "_read_broker_store_file", side_effect=flaky_read), \
                 patch.object(pages, "fetch_broker_day",
                              side_effect=lambda c, d: seen_day.append((c, d))), \
                 patch("sys.stderr"):
                n = pages.prefetch_brokers(["2330", "2317"], days, market, broker_from="2026-01-01")
        self.assertEqual(n, 1)
        self.assertEqual(seen_day, [("2317", "2026-10-16")])

    def test_concurrent_workers_preserve_all_days_for_same_stock(self):
        import re as re_mod
        import tempfile
        from datetime import date as dt_date
        from unittest.mock import MagicMock
        days = [f"2026-10-{d:02d}" for d in range(1, 13)]
        market = {d: ({"2330": [1, 2, 1, 2, 1000]}, {}, {}) for d in days}

        def fake_get(_sess, url, **_kw):
            m = re_mod.search(r"e=(\d+)-(\d+)-(\d+)", url)
            iso = f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
            return MagicMock(content=TestTrackedPages.page(iso, int(m.group(3)) * 10, 5).encode("cp950"))

        with tempfile.TemporaryDirectory() as tmp:
            zco_dir = os.path.join(tmp, "DJ_ZCO")
            os.makedirs(zco_dir)
            today_iso = dt_date.today().isoformat()
            for suf in ("_2", "_4"):
                with open(os.path.join(zco_dir, f"2330{suf}.json"), "w") as f:
                    json.dump({"_fetchedOn": today_iso, "body": ""}, f)
            with patch.object(fetch_data, "RAW_DIR", tmp), \
                 patch.object(pages.requests.Session, "get", fake_get), \
                 patch.object(pages.time, "sleep"):
                n = pages.prefetch_brokers(["2330"], days, market, broker_from="2026-01-01", workers=4)
                self.assertEqual(n, len(days))
                # Store is evicted after prefetch finishes.
                self.assertNotIn(pages._broker_store_path("2330"), pages._broker_stores)
                with open(pages._broker_store_path("2330"), "r", encoding="utf-8") as f:
                    saved = json.load(f)
        self.assertEqual(sorted(saved.keys()), days)
        self.assertEqual(saved["2026-10-12"]["totalBuy"], 120)

    def test_prefetch_aborts_after_dj_circuit_breaker_trips(self):
        import tempfile
        from unittest.mock import MagicMock
        import requests

        codes = [f"{2000 + i}" for i in range(15)]
        days = ["2026-12-30"]
        market = {d: ({c: [1, 2, 1, 2, 1000] for c in codes}, {}, {}) for d in days}
        req_count = {"n": 0}

        def fake_get(_sess, _url, **_kw):
            req_count["n"] += 1
            resp = MagicMock(status_code=410)
            resp.raise_for_status.side_effect = requests.HTTPError("410 Gone", response=resp)
            return resp

        dj_state = {"sleep": pages.DJ_SLEEP, "ok": 0, "backed_off_at": 0.0, "failed": 0, "offline": False}
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data, "RAW_DIR", tmp), \
             patch.object(pages.requests.Session, "get", fake_get), \
             patch.object(pages, "_dj", dj_state), \
             patch.object(pages.time, "sleep"), patch("sys.stderr"):
            # 15 stocks x 3 pages = 45 queued tasks; workers=1 must stop at exactly DJ_GIVE_UP.
            n = pages.prefetch_brokers(codes, days, market, broker_from="2026-01-01", workers=1)
            self.assertEqual(n, 45)
            self.assertTrue(dj_state["offline"])
            self.assertEqual(req_count["n"], pages.DJ_GIVE_UP)

    def test_build_stock_dj_rebuild_only_skips_network_after_prefetch(self):
        days = ["2026-12-29", "2026-12-30"]
        market = {d: ({"2330": [100, 105, 99, 104, 1000]}, {}, {}) for d in days}
        calls = []

        def fake_fetch_page(source, key, url, encoding, rebuild_only=False, permanent=False,
                            fresh_since=None):
            calls.append((source, key, rebuild_only))
            return None

        with patch.object(files, "load_previous", return_value={}), \
             patch.object(pages, "fetch_page", side_effect=fake_fetch_page), \
             patch.object(pages, "_load_broker_store", return_value={}), \
             patch.object(pages, "release_broker_store"):
            fs.build_stock("2330", "TSMC", days, market, tracked=True,
                           rebuild_only=False, broker_from="2026-01-01",
                           dj_rebuild_only=True)
        self.assertTrue(calls)
        self.assertTrue(all(ro for _src, _k, ro in calls))


class TestCompactBrokerStore(Base):
    """Broker day tables persist in per-stock compact JSON without writing raw HTML."""

    def test_saves_compact_without_legacy_raw_and_hits_cache(self):
        import tempfile
        from unittest.mock import MagicMock
        html_body = TestTrackedPages.page("2026-10-16", 300, 100).encode("cp950")
        resp = MagicMock(content=html_body)
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data, "RAW_DIR", tmp), \
             patch.object(fetch_data.SESSION, "get", return_value=resp) as get_mock, \
             patch.object(pages.time, "sleep"):
            b1 = pages.fetch_broker_day("2330", "2026-10-16")
            b2 = pages.fetch_broker_day("2330", "2026-10-16")
            self.assertEqual(get_mock.call_count, 1)
            self.assertEqual(b1, b2)
            self.assertEqual(b1["totalBuy"], 300)
            self.assertTrue(os.path.exists(os.path.join(tmp, pages.DJ_DAYS_DIR, "2330.json")))
            self.assertFalse(os.path.exists(os.path.join(tmp, "DJ_ZCO_DAY", "2330_20261016.json")))
            pages.release_broker_store("2330")
            self.assertNotIn(pages._broker_store_path("2330"), pages._broker_stores)

    def test_wrong_date_response_is_not_stored(self):
        import tempfile
        from unittest.mock import MagicMock
        wrong = MagicMock(content=TestTrackedPages.page("2026-10-15", 300, 100).encode("cp950"))
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data, "RAW_DIR", tmp), \
             patch.object(fetch_data.SESSION, "get", return_value=wrong), \
             patch.object(pages.time, "sleep"):
            self.assertIsNone(pages.fetch_broker_day("2330", "2026-10-16"))
            self.assertFalse(os.path.exists(os.path.join(tmp, pages.DJ_DAYS_DIR, "2330.json")))

    def test_corrupt_store_is_renamed_aside_and_oserror_does_not_delete(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            days_dir = os.path.join(tmp, pages.DJ_DAYS_DIR)
            os.makedirs(days_dir)
            corrupt = os.path.join(days_dir, "2330.json")
            with open(corrupt, "w") as f:
                f.write("{truncated")
            with patch.object(fetch_data, "RAW_DIR", tmp), patch("sys.stderr"):
                self.assertEqual(pages._read_broker_store_file(corrupt), {})
            backups = [n for n in os.listdir(days_dir) if n.startswith("2330.json.corrupt.")]
            self.assertEqual(len(backups), 1)
            self.assertFalse(os.path.exists(corrupt))

            good = os.path.join(days_dir, "2317.json")
            with open(good, "w") as f:
                json.dump({"2026-10-16": {"buy": [], "sell": [], "totalBuy": 1, "totalSell": 0}}, f)
            with patch("builtins.open", side_effect=PermissionError("transient")):
                with self.assertRaises(PermissionError):
                    pages._read_broker_store_file(good)
            self.assertTrue(os.path.exists(good))

    def test_compact_legacy_merges_into_existing_store_and_keeps_skipped_files(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            legacy_dir = os.path.join(tmp, "DJ_ZCO_DAY")
            days_dir = os.path.join(tmp, pages.DJ_DAYS_DIR)
            os.makedirs(legacy_dir)
            os.makedirs(days_dir)
            # Pre-existing compact day must be preserved when merging.
            with open(os.path.join(days_dir, "2330.json"), "w") as f:
                json.dump({"2026-10-14": {"buy": [], "sell": [], "totalBuy": 99, "totalSell": 1}}, f)
            with open(os.path.join(legacy_dir, "2330_20261015.json"), "w") as f:
                json.dump({"_fetchedOn": "2026-10-15",
                           "body": TestTrackedPages.page("2026-10-15", 200, 50)}, f)
            with open(os.path.join(legacy_dir, "2330_20261016.json"), "w") as f:
                json.dump({"_fetchedOn": "2026-10-16",
                           "body": TestTrackedPages.page("2026-10-16", 100, 80)}, f)
            skipped_path = os.path.join(legacy_dir, "2330_20261017.json")
            with open(skipped_path, "w") as f:
                json.dump({"_fetchedOn": "2026-10-17", "body": "<div>empty</div>"}, f)
            with patch.object(fetch_data, "RAW_DIR", tmp):
                stocks_n, days_n, skipped = pages.compact_legacy_broker_days(prune=True)
                self.assertEqual((stocks_n, days_n, skipped), (1, 2, 1))
                # Migrated files pruned; skipped unparseable file kept for safety.
                self.assertFalse(os.path.exists(os.path.join(legacy_dir, "2330_20261015.json")))
                self.assertFalse(os.path.exists(os.path.join(legacy_dir, "2330_20261016.json")))
                self.assertTrue(os.path.exists(skipped_path))
                b_old = pages.fetch_broker_day("2330", "2026-10-14", rebuild_only=True)
                b_new = pages.fetch_broker_day("2330", "2026-10-15", rebuild_only=True)
                self.assertEqual((b_old["totalBuy"], b_new["totalBuy"]), (99, 200))


class TestTdccCacheAndMerge(Base):
    """Whole-market TDCC weekly snapshot caching, offline rebuild, fallback URLs, and history merge."""

    @staticmethod
    def _sample_csv(ymd, code="2330", holders=1000, shares=5000000, big400=10, big400_sh=3000000,
                    big1000=4, big1000_sh=2000000):
        return (
            "\ufeff資料日期,證券代號,持股分級,人數,股數,占集保庫存數比例%\r\n"
            f"{ymd},{code}  ,12,{big400 - big1000},{big400_sh - big1000_sh},20.00\r\n"
            f"{ymd},{code}  ,15,{big1000},{big1000_sh},40.00\r\n"
            f"{ymd},{code}  ,17,{holders},{shares},100.00\r\n"
        ).encode("utf-8")

    def test_fetches_once_caches_weekly_snapshot_and_skips_weekdays(self):
        import tempfile
        from datetime import date
        from unittest.mock import MagicMock

        calls = []

        def fake_get(_sess, url, **_kw):
            calls.append(url)
            resp = MagicMock(content=self._sample_csv("20261224"), headers={})
            resp.raise_for_status = lambda: None
            return resp

        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data, "RAW_DIR", tmp), \
             patch.object(pages.requests.Session, "get", fake_get), \
             patch("sys.stdout"):
            # Saturday 2026-12-26: fetches once and writes raw/TDCC/2026-12-24.json
            data1 = pages.fetch_tdcc_holders(today=date(2026, 12, 26))
            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0], pages.TDCC_URLS[0])
            self.assertTrue(os.path.exists(os.path.join(tmp, "TDCC", "2026-12-24.json")))
            self.assertEqual([r["date"] for r in data1["2330"]], ["2026-12-24"])

            # Monday 2026-12-28: same week is fresh -> zero HTTP calls
            data2 = pages.fetch_tdcc_holders(today=date(2026, 12, 28))
            self.assertEqual(len(calls), 1)
            self.assertEqual(data2["2330"], data1["2330"])

            # Offline --rebuild: zero HTTP calls, still reads all cached snapshots
            data3 = pages.fetch_tdcc_holders(rebuild_only=True, today=date(2027, 1, 2))
            self.assertEqual(len(calls), 1)
            self.assertEqual(data3["2330"], data1["2330"])

    def test_accumulates_multi_week_snapshots_and_falls_back_to_secondary_url(self):
        import tempfile
        from datetime import date
        from unittest.mock import MagicMock

        calls = []

        def fake_get(_sess, url, **_kw):
            calls.append(url)
            if url == pages.TDCC_URLS[0]:
                raise OSError("primary timeout")
            resp = MagicMock(content=self._sample_csv("20261231", holders=1050), headers={})
            resp.raise_for_status = lambda: None
            return resp

        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data, "RAW_DIR", tmp), \
             patch.object(fetch_data, "MAX_RETRIES", 1), \
             patch.object(pages.requests.Session, "get", fake_get), \
             patch.object(pages.time, "sleep"), patch("sys.stdout"):
            tdcc_dir = os.path.join(tmp, "TDCC")
            os.makedirs(tdcc_dir)
            with open(os.path.join(tdcc_dir, "2026-12-24.json"), "w", encoding="utf-8") as f:
                json.dump({"_fetchedOn": "2026-12-26", "date": "2026-12-24",
                           "rows": {"2330": [5000, 1000, 5.0, 60.0, 10, 4, 40.0]}}, f)
            data = pages.fetch_tdcc_holders(today=date(2027, 1, 2))
        self.assertEqual(calls, list(pages.TDCC_URLS))
        self.assertEqual([r["date"] for r in data["2330"]], ["2026-12-24", "2026-12-31"])
        self.assertEqual([r["holders"] for r in data["2330"]], [1000, 1050])

    def test_bad_or_failed_response_preserves_existing_snapshots(self):
        import tempfile
        from datetime import date
        from unittest.mock import MagicMock

        def fake_get(_sess, _url, **_kw):
            resp = MagicMock(content=b"<html>maintenance</html>", headers={})
            resp.raise_for_status = lambda: None
            return resp

        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data, "RAW_DIR", tmp), \
             patch.object(fetch_data, "MAX_RETRIES", 1), \
             patch.object(pages.requests.Session, "get", fake_get), \
             patch.object(pages.time, "sleep"), patch("sys.stderr"):
            tdcc_dir = os.path.join(tmp, "TDCC")
            os.makedirs(tdcc_dir)
            with open(os.path.join(tdcc_dir, "2026-12-18.json"), "w", encoding="utf-8") as f:
                json.dump({"_fetchedOn": "2026-12-19", "date": "2026-12-18",
                           "rows": {"2330": [5000, 1000, 5.0, 60.0, 10, 4, 40.0]}}, f)
            data = pages.fetch_tdcc_holders(today=date(2026, 12, 26))
        self.assertEqual([r["date"] for r in data["2330"]], ["2026-12-18"])

    def test_merge_holders_preserves_history_is_idempotent_and_uniform_keys(self):
        prev = [
            {"date": "2023-09-08", "lots": 25930000, "holders": 1200000, "avgLots": 21.61,
             "big400Pct": 85.10, "big400": 2400, "big1000": 1400, "big1000Pct": 82.00},
            {"date": "2026-12-18", "lots": 25932365, "holders": 3300000, "avgLots": 7.86,
             "big400Pct": 86.50, "big400": 2580, "big1000": 1450, "big1000Pct": 83.80},
        ]
        incoming = [
            {"date": "2026-12-24", "lots": 25932365, "holders": 3383316, "avgLots": 7.66,
             "big400": 2600, "big400Pct": 86.84, "big1000": 1467, "big1000Pct": 84.09},
        ]
        merged = pages.merge_holders(prev, incoming)
        self.assertEqual([r["date"] for r in merged], ["2023-09-08", "2026-12-18", "2026-12-24"])
        self.assertEqual(merged[:2], prev)
        for row in merged:
            self.assertEqual(tuple(row.keys()), pages.HOLDER_KEYS)
        # Re-merging the same week is idempotent and never duplicates the date
        self.assertEqual(pages.merge_holders(merged, incoming), merged)
        # Empty incoming preserves all prior history untouched
        self.assertEqual(pages.merge_holders(prev, None), prev)


class TestTopList(Base):
    def test_ranks_by_trading_value_and_skips_funds(self):
        days = ["2026-10-15", "2026-10-16"]
        q = {"2330": [1, 1, 1, 1000, 50], "2327": [1, 1, 1, 500, 300],
             "0050": [1, 1, 1, 200, 9999], "1101": [1, 1, 1, 40, 10]}
        market = {d: (q, {}, {}) for d in days}
        top = fs.rank_top(market, days, {"2327": "國巨"}, n=2)
        self.assertEqual([c for c, _, _ in top], ["2327", "2330"])   # 0050 is a fund
        self.assertEqual(top[0][1], "國巨")
        self.assertEqual(top[0][2], 500 * 300 * tables.LOTS)

    def test_needs_half_the_sessions(self):
        days = ["2026-10-14", "2026-10-15", "2026-10-16"]
        market = {d: ({"2330": [1, 1, 1, 10, 10]}, {}, {}) for d in days}
        market["2026-10-16"][0]["9999"] = [1, 1, 1, 1e6, 1e6]       # one huge day only
        self.assertEqual([c for c, _, _ in fs.rank_top(market, days, {})], ["2330"])


class TestMarginOnly(Base):
    """--margin-only patches the newest session into built files, matching a full build."""

    DAYS = ["2026-11-03", "2026-11-04", "2026-11-05"]
    QUOTES = {"2327": [1, 2, 1, 100, 1000], "6488": [1, 2, 1, 50, 1000]}
    MARGIN = [{"2327": [0, 10], "6488": [0, 4]}, {"2327": [10, 14], "6488": [4, 3]},
              {"2327": [14, 12], "6488": [3, 5]}]

    def build(self, code, margin, exchange="TWSE"):
        market = {d: (self.QUOTES, {}, m) for d, m in zip(self.DAYS, margin)}
        with patch.object(pages, "fetch_page", return_value=None), \
             patch.object(files, "load_previous", return_value={}):
            return fs.build_stock(code, code, self.DAYS, market, tracked=False,
                                  exchange=exchange)

    def test_patch_matches_a_full_build(self):
        full = self.build("2327", self.MARGIN)
        s = self.build("2327", self.MARGIN[:2] + [{}])     # last day built before margin was out
        self.assertIsNone(s["daily"][-1]["marginBalance"])
        self.assertTrue(fs.patch_margin(s, self.MARGIN[2]))
        self.assertEqual(s["daily"], full["daily"])
        self.assertIsNotNone(s["daily"][-1]["marginRatio"])
        self.assertFalse(fs.patch_margin(s, self.MARGIN[2]))  # nothing new: no rewrite

    def test_unpublished_exchange_is_left_alone(self):
        import shutil
        import tempfile
        out = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, out)
        partial = self.MARGIN[:2] + [{}]
        with patch.object(files, "OUT_DIR", out):
            files.write_stock(self.build("2327", partial))
            files.write_stock(self.build("6488", partial, exchange="TPEx"))
            with patch.object(tables, "fetch_margin_all_day", return_value={"2327": [14, 12]}), \
                 patch.object(tables, "fetch_tpex_day", return_value=({}, {}, {}, {})), \
                 patch.object(tables, "fetch_sbl_day", return_value={}), \
                 patch.object(tables, "fetch_daytrade_day", return_value=({}, None, None)), \
                 patch.object(tables, "fetch_qfii_day", return_value={}), \
                 patch("sys.stdout"):
                fs.margin_only()
            twse, tpex = files.load_previous("2327"), files.load_previous("6488")
        self.assertEqual(twse["daily"][-1]["marginBalance"], 12)
        self.assertIsNone(tpex["daily"][-1]["marginBalance"])

    def test_stock_that_moved_to_twse_reads_the_twse_table(self):
        import shutil
        import tempfile
        out = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, out)
        # 6488 was built as TPEx, and its margin row is in the TWSE table from today
        with patch.object(files, "OUT_DIR", out):
            files.write_stock(self.build("6488", self.MARGIN[:2] + [{}], exchange="TPEx"))
            with patch.object(tables, "fetch_margin_all_day", return_value=self.MARGIN[2]), \
                 patch.object(tables, "fetch_tpex_day", return_value=({}, {}, {}, {"5236": [1, 1]})), \
                 patch.object(tables, "fetch_sbl_day", return_value={}), \
                 patch.object(tables, "fetch_daytrade_day", return_value=({}, None, None)), \
                 patch.object(tables, "fetch_qfii_day", return_value={}), \
                 patch("sys.stdout"):
                fs.margin_only()
            s = files.load_previous("6488")
        self.assertEqual(s["daily"][-1]["marginBalance"], 5)

    def test_flag(self):
        self.assertTrue(fs.parse_args(["--margin-only"]).margin_only)

    def test_margin_only_preserves_valuations_and_alerts(self):
        import shutil
        import tempfile
        out = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, out)
        market = {d: (self.QUOTES, {}, m) for d, m in zip(self.DAYS, self.MARGIN[:2] + [{}])}
        vals = {d: {"2327": (14.5, 2.1, 3.8)} for d in self.DAYS}
        notices = [{"date": self.DAYS[-1], "count": 2, "reason": "漲幅達標準"}]
        punishes = [{"announced": self.DAYS[-2], "start": self.DAYS[-1], "end": "2026-11-18",
                     "measure": "第一次處置", "condition": "連續三次", "interval": 5}]
        with patch.object(pages, "fetch_page", return_value=None), \
             patch.object(files, "load_previous", return_value={}):
            built = fs.build_stock("2327", "國巨", self.DAYS, market, tracked=False,
                                   valuations=vals, notices=notices, punishes=punishes)
        with patch.object(files, "OUT_DIR", out):
            files.write_stock(built)
            with patch.object(tables, "fetch_margin_all_day", return_value=self.MARGIN[2]), \
                 patch.object(tables, "fetch_tpex_day", return_value=({}, {}, {}, {})), \
                 patch.object(tables, "fetch_sbl_day", return_value={}), \
                 patch.object(tables, "fetch_daytrade_day", return_value=({}, None, None)), \
                 patch.object(tables, "fetch_qfii_day", return_value={}), \
                 patch("sys.stdout"):
                fs.margin_only()
            reloaded = files.load_previous("2327")
        self.assertEqual(reloaded["daily"][-1]["marginBalance"], 12)
        self.assertEqual((reloaded["daily"][-1]["pe"], reloaded["daily"][-1]["pb"],
                          reloaded["daily"][-1]["yield"]), (14.5, 2.1, 3.8))
        self.assertEqual(reloaded["notices"], notices)
        self.assertEqual(reloaded["punishes"], punishes)
        row = screener.summarize(reloaded)
        self.assertEqual((row["pe"], row["notice"], row["punish"]), (14.5, 2, 5))

    def test_writes_the_margin_call_tally(self):
        import shutil
        import tempfile
        out = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, out)
        with patch.object(files, "OUT_DIR", out):
            files.write_stock(self.build("2327", self.MARGIN[:2] + [{}]))
            with patch.object(tables, "fetch_margin_all_day", return_value=self.MARGIN[2]), \
                 patch.object(tables, "fetch_tpex_day", return_value=({}, {}, {}, {})), \
                 patch.object(tables, "fetch_sbl_day", return_value={}), \
                 patch.object(tables, "fetch_daytrade_day", return_value=({}, None, None)), \
                 patch.object(tables, "fetch_qfii_day", return_value={}), \
                 patch("sys.stdout"):
                fs.margin_only()
        with open(self.mc_js, encoding="utf-8") as f:
            self.assertTrue(f.read().startswith("window.MARGIN_CALL="))


class TestMarginCallTally(unittest.TestCase):
    """Counts, per session, the stocks with a ratio and those under the call line."""

    def test_counts_below_the_line_among_stocks_with_a_ratio(self):
        t = files.MarginCallTally()
        t.add({"daily": [{"date": "2026-11-03", "marginRatio": 129.99},
                         {"date": "2026-11-04", "marginRatio": 130.0}]})
        t.add({"daily": [{"date": "2026-11-03", "marginRatio": None},
                         {"date": "2026-11-04", "marginRatio": 95.0}]})
        t.add({"daily": []})
        import tempfile
        with tempfile.NamedTemporaryFile("r", suffix=".js", encoding="utf-8") as f:
            out = t.write(f.name)
            # Written through a rename, so read the path, not the old handle
            with open(f.name, encoding="utf-8") as g:
                body = g.read()
        self.assertEqual(out["threshold"], 130)
        self.assertEqual(out["days"], [["2026-11-03", 1, 1], ["2026-11-04", 1, 2]])
        self.assertIn('"days":[["2026-11-03",1,1]', body)


class TestOutputs(Base):
    """write_stock splits the broker tables out; the index flags stopped series."""

    def stock(self, code, end, **extra):
        return {"code": code, "name": code, "tracked": True, "exchange": "TWSE",
                "generatedAt": "2026-11-16T20:00:00", "start": "2026-01-02", "end": end,
                "daily": [{"date": end, "close": 10.0}], "holders": [], "brokers": {}, **extra}

    def test_broker_tables_go_to_their_own_file(self):
        import tempfile
        out = tempfile.mkdtemp()
        self.addCleanup(__import__("shutil").rmtree, out)
        day = {"2026-11-16": {"buy": [], "sell": [], "totalBuy": 1, "totalSell": 0}}
        with patch.object(files, "OUT_DIR", out):
            files.write_stock(self.stock("2330", "2026-11-16", brokerDaily=day))
            s = files.load_previous("2330")
            self.assertNotIn("brokerDaily", s)
            self.assertTrue(s["hasBrokerDaily"])
            with open(files.broker_path("2330"), encoding="utf-8") as f:
                self.assertIn('["2330"]={"2026-11-16":', f.read())
            # A rewrite of the loaded file (margin_only) keeps the tables
            files.write_stock(s)
            self.assertTrue(os.path.exists(files.broker_path("2330")))
            self.assertTrue(files.load_previous("2330")["hasBrokerDaily"])
            # A build that found none drops the stale file
            files.write_stock(self.stock("2330", "2026-11-16", brokerDaily={}))
            self.assertFalse(os.path.exists(files.broker_path("2330")))
            self.assertFalse(files.load_previous("2330")["hasBrokerDaily"])
            self.assertEqual(files.built_codes(), ["2330"])
            self.assertEqual(files.stock_end("2330"), "2026-11-16")

    def test_index_flags_a_series_that_stopped(self):
        import tempfile
        out = tempfile.mkdtemp()
        self.addCleanup(__import__("shutil").rmtree, out)
        with patch.object(files, "OUT_DIR", out):
            sessions = ["2026-10-30"] + [f"2026-11-{d:02d}" for d in (2, 3, 4, 5, 6, 9, 10, 11, 12, 13, 16)]
            files.write_stock(self.stock("2330", "2026-11-16", daily=[{"date": d} for d in sessions]))
            files.write_stock(self.stock("1111", "2026-11-13"))     # a short halt
            files.write_stock(self.stock("9999", "2026-10-30"))     # gone (no flag: missed sessions)
            files.write_stock(self.stock("8888", "2026-10-30", delisted=False))  # explicit flag wins
            by = {e["code"]: e for e in files.write_index([])}
        self.assertNotIn("delisted", by["2330"])
        self.assertNotIn("delisted", by["1111"])
        self.assertTrue(by["9999"]["delisted"])
        self.assertNotIn("delisted", by["8888"])


class TestCorruptCache(Base):
    def test_a_truncated_page_cache_is_dropped_not_fatal(self):
        import tempfile
        tmp = tempfile.mkdtemp()
        self.addCleanup(__import__("shutil").rmtree, tmp)
        cp = os.path.join(tmp, "x.json")
        with open(cp, "w", encoding="utf-8") as f:
            f.write('{"_fetchedOn": "2026-11-1')
        with patch.object(fetch_data, "_cache_path", return_value=cp):
            self.assertIsNone(pages.fetch_page("DJ_ZCO", "x", "u", "utf-8", rebuild_only=True))
        self.assertFalse(os.path.exists(cp))

    def test_a_truncated_tdcc_snapshot_is_dropped_not_fatal(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            tdcc_dir = os.path.join(tmp, "TDCC")
            os.makedirs(tdcc_dir)
            bad = os.path.join(tdcc_dir, "2026-12-24.json")
            with open(bad, "w", encoding="utf-8") as f:
                f.write('{"date": "2026-12-24", "rows": {')
            with patch.object(fetch_data, "RAW_DIR", tmp):
                self.assertEqual(pages.fetch_tdcc_holders(rebuild_only=True), {})
            self.assertFalse(os.path.exists(bad))


class TestScreener(Base):
    """One row per stock for screener.html."""

    def stock(self, code="2330", n=30, **over):
        daily = []
        for i in range(n):
            daily.append({"date": f"2026-10-{i + 1:02d}", "close": 100.0 + i, "volume": 1000,
                          "foreign": 10 if i >= n - 3 else -5, "trust": None if i == n - 1 else 2,
                          "dealer": 0, "marginBalance": 500 + i, "marginChange": 1,
                          "marginRatio": 150.0, "mainForce": None})
        return {"code": code, "name": "測試", "exchange": "TWSE", "tracked": False, "daily": daily,
                "holders": [{"date": "2026-10-23", "holders": 1000, "avgLots": 10.0, "big400Pct": 50.0},
                            {"date": "2026-10-30", "holders": 990, "avgLots": 10.1, "big400Pct": 50.5}], **over}

    def test_windows_streaks_and_gaps(self):
        r = screener.summarize(self.stock())
        self.assertEqual((r["f1"], r["f5"], r["fStreak"]), (10, 20, 3))   # 3 buys after 2 sells
        self.assertEqual(r["f20"], 3 * 10 - 17 * 5)
        self.assertIsNone(r["t1"])                    # no row today is a gap, not 0
        self.assertEqual((r["t5"], r["tStreak"]), (8, 0))
        self.assertEqual(r["d1"], 0)
        self.assertEqual(r["avgVol20"], 1000)
        self.assertEqual(r["chgPct"], round((129 / 128 - 1) * 100, 2))
        self.assertEqual(r["ret5"], round((129 / 124 - 1) * 100, 2))
        self.assertEqual(r["mChg5Pct"], round((529 / 524 - 1) * 100, 2))
        self.assertIsNone(r["mf5"])
        self.assertEqual((r["hChgPct"], r["big400Chg"], r["hDate"], r["totalLots"]), (-1.0, 0.5, "2026-10-30", 9999))
        self.assertEqual(set(r), set(screener.COLS))

    def test_market_cap(self):
        s = self.stock()
        # holders × average lots: 990 × 10.1 at the newest close, 129
        self.assertEqual(files.latest_lots(s), 990 * 10.1)
        self.assertEqual(files.market_cap(s), round(129 * 9999 * 1000 / 1e8, 2))
        # the exact 集保總張數 wins over the product
        s["holders"][-1]["lots"] = 10000
        self.assertEqual(screener.summarize(s)["totalLots"], 10000)
        self.assertEqual(screener.summarize(s)["cap"], round(129 * 10000 * 1000 / 1e8, 2))
        self.assertIsNone(files.market_cap(self.stock(holders=[])))

    def test_market_cap_across_a_split(self):
        # 2:1 on 10-20: the 10-01 snapshot is rescaled; the 10-25 one is in
        # TDCC's lag after the split and skipped
        s = self.stock(adjustments=[{"date": "2026-10-20", "ratio": 2}],
                       holders=[{"date": "2026-10-01", "lots": 1000},
                                {"date": "2026-10-25", "lots": 1000}])
        self.assertEqual(files.latest_lots(s), 2000)
        s["holders"].append({"date": "2027-01-15", "lots": 2100})
        self.assertEqual(files.latest_lots(s), 2100)
        # Cash dividend does NOT skip TDCC snapshots or rescale lots, whereas stock dividend DOES
        s_cash = self.stock(dividends=[{"date": "2026-10-25", "kind": "除息", "ratio": 1.05}],
                            holders=[{"date": "2026-10-30", "lots": 1000}])
        self.assertEqual(files.latest_lots(s_cash), 1000)
        s_stk = self.stock(dividends=[{"date": "2026-10-20", "kind": "除權", "ratio": 1.1, "sharesRatio": 1.1}],
                           holders=[{"date": "2026-10-01", "lots": 1000}])
        self.assertAlmostEqual(files.latest_lots(s_stk), 1100)
        # 除權息 without sharesRatio still skips snapshots inside ADJ_WINDOW without distorting lots
        s_qx = self.stock(dividends=[{"date": "2026-10-20", "kind": "除權息", "ratio": 1.12}],
                          holders=[{"date": "2026-10-01", "lots": 1000},
                                   {"date": "2026-10-25", "lots": 1050}])
        self.assertEqual(files.latest_lots(s_qx), 1000)

    def test_dividend_inside_screener_window_restores_returns_not_lots(self):
        plain = screener.summarize(self.stock())
        s = self.stock()
        # Ex-dividend on the last day: all earlier prices were 1.05x higher on traded tape
        for d in s["daily"][:-1]:
            d["close"] = round(d["close"] * 1.05, 6)
        s["dividends"] = [{"date": s["daily"][-1]["date"], "kind": "除息", "ratio": 1.05}]
        r = screener.summarize(s)
        self.assertAlmostEqual(r["chgPct"], plain["chgPct"], places=2)
        self.assertAlmostEqual(r["ret5"], plain["ret5"], places=2)
        self.assertEqual(r["f5"], plain["f5"])
        self.assertEqual(r["mBal"], plain["mBal"])

    def test_delisted_stock_preserves_prior_holders_without_network(self):
        gone = [f"2026-10-{d}" for d in range(10, 17)]           # seven sessions without 9988
        days = ["2025-01-02", "2025-01-03", *gone]
        market = {
            "2025-01-02": ({"9988": [10, 10, 10, 10, 100], "2330": [100, 100, 100, 100, 1000]}, {}, {}),
            "2025-01-03": ({"9988": [10, 10, 10, 10, 100], "2330": [100, 100, 100, 100, 1000]}, {}, {}),
            **{d: ({"2330": [100, 100, 100, 100, 1000]}, {}, {}) for d in gone},
        }
        prior_9988 = [{"date": "2025-01-03", "lots": 5000, "holders": 1200, "avgLots": 4.17,
                       "big400Pct": 45.0, "big400": 5, "big1000": 2, "big1000Pct": 30.0}]
        new_2330 = [{"date": "2026-10-16", "lots": 25932365, "holders": 3383316, "avgLots": 7.66,
                     "big400Pct": 86.84, "big400": 2600, "big1000": 1467, "big1000Pct": 84.09}]
        prev_map = {"9988": {"holders": prior_9988}, "2330": {}}
        with patch.object(files, "load_previous", side_effect=lambda c: prev_map[c]):
            s_del = fs.build_stock("9988", "下市股", days, market, tracked=False, tdcc_holders=None)
            s_act = fs.build_stock("2330", "台積電", days, market, tracked=False, tdcc_holders=new_2330)
        self.assertTrue(s_del["delisted"])
        self.assertFalse(s_act["delisted"])
        self.assertEqual(s_del["holders"], prior_9988)
        self.assertEqual(s_act["holders"], new_2330)

    def test_sell_streak_and_short_history(self):
        s = self.stock(n=3)
        for d in s["daily"]:
            d["foreign"] = -1
        r = screener.summarize(s)
        self.assertEqual(r["fStreak"], -3)
        self.assertIsNone(r["ret5"])
        self.assertIsNone(r["avgVol20"])
        self.assertIsNone(r["ma20Pct"])
        self.assertIsNone(screener.summarize({"code": "1", "daily": []}))

    def test_a_split_inside_the_window_is_not_a_cliff(self):
        s = self.stock()
        for d in s["daily"][:-2]:                     # traded at twice the price before a 1:2 split
            d["close"] *= 2
            d["volume"] = 500
        s["adjustments"] = [{"date": s["daily"][-2]["date"], "ratio": 2.0}]
        plain = screener.summarize(self.stock())
        r = screener.summarize(s)
        self.assertEqual((r["ret5"], r["ret20"], r["avgVol20"]),
                         (plain["ret5"], plain["ret20"], plain["avgVol20"]))

    def test_only_the_newest_session_is_listed(self):
        import tempfile
        sc = screener.Screener()
        sc.add(self.stock("2330"))
        sc.add(self.stock("1101"))
        sc.add(self.stock("9999", n=20))              # stopped ten sessions ago
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "screener.js")
            out = sc.write(path)
            with open(path, encoding="utf-8") as f:
                body = f.read()
        self.assertEqual(out["date"], "2026-10-30")
        self.assertEqual([r[0] for r in out["rows"]], ["1101", "2330"])
        self.assertTrue(body.startswith("window.SCREENER={"))
        self.assertEqual(out["cols"], screener.COLS)


class TestWatchlist(Base):
    def test_comments_and_dupes(self):
        import tempfile
        with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8") as f:
            f.write("# list\n2327  # 國巨\n\n2330\n2327\n")
        self.addCleanup(os.remove, f.name)
        self.assertEqual(fs.read_watchlist(f.name), ["2327", "2330"])


class TestHistoryWindow(Base):
    def test_defaults_to_a_fixed_2017_anchor(self):
        # Fixed, not rolling: the window grows instead of dropping the 2018 and 2020 crashes
        self.assertEqual(fs.parse_args([]).start, "2017-01")

    def test_start_overrides_the_anchor(self):
        self.assertEqual(fs.parse_args(["--start", "2025-06"]).start, "2025-06")

    def test_rejects_a_malformed_start(self):
        with self.assertRaises(SystemExit), patch("sys.stderr"):
            fs.parse_args(["--start", "2022"])

    def test_warmup_months_and_build_stock_margin_warmup(self):
        self.assertEqual(fs.warmup_months("2017-01", count=4), ["201609", "201610", "201611", "201612"])
        self.assertEqual((fs.warmup_months("2017-01")[0], len(fs.warmup_months("2017-01"))), ("201512", 13))
        self.assertEqual(fs.warmup_months("2020-02", count=3), ["201911", "201912", "202001"])
        # 60 warmup sessions that turned the balance over should yield a marginRatio on daily[0]
        from datetime import date, timedelta
        d0 = date(2016, 10, 1)
        w_days = [(d0 + timedelta(days=i)).isoformat() for i in range(fetch_data.MARGIN_WARMUP)]
        w_market = {d: ({"2330": 180.0}, {"2330": [100, 40] if i % 2 else [40, 100]}) for i, d in enumerate(w_days, 1)}
        days = ["2017-01-03", "2017-01-04"]
        market = {d: ({"2330": [180, 182, 179, 181.0, 1000]}, {}, {"2330": [100, 102]}) for d in days}
        with patch.object(pages, "fetch_page", return_value=None), \
             patch.object(files, "load_previous", return_value={}):
            no_warm = fs.build_stock("2330", "台積電", days, market, tracked=False)
            warmed = fs.build_stock("2330", "台積電", days, market, tracked=False,
                                    margin_warmup=(w_days, w_market))
        self.assertIsNone(no_warm["daily"][0]["marginRatio"])
        self.assertIsNotNone(warmed["daily"][0]["marginRatio"])
        self.assertGreater(warmed["daily"][0]["marginRatio"], 160.0)


class TestMissingQuotes(Base):
    def setUp(self):
        super().setUp()
        import tempfile
        d = tempfile.mkdtemp()
        self.addCleanup(__import__("shutil").rmtree, d)
        p = patch.object(fetch_data, "RAW_DIR", d)
        p.start()
        self.addCleanup(p.stop)

    def _cache(self, endpoint, payload):
        fetch_data.write_atomic(fetch_data._cache_path(endpoint, "20261214"), json.dumps(payload))

    def test_both_cached_is_nothing_missing(self):
        self._cache("MI_INDEX", {"stat": "OK", "rows": {"2330": [1, 1, 1, 1, 1]}})
        self._cache("TPEX_QUOTES", {"stat": "OK", "rows": {"6488": [1, 1, 1, 1, 1]}})
        self.assertEqual(tables.missing_quotes("20261214"), [])

    def test_failed_fetch_leaves_no_file(self):
        # fetch() writes nothing when every attempt fails (e.g. TPEx HTTP 525)
        self._cache("MI_INDEX", {"stat": "OK", "rows": {"2330": [1, 1, 1, 1, 1]}})
        self.assertEqual(tables.missing_quotes("20261214"), ["TPEx"])

    def test_unpublished_day_counts_as_missing(self):
        self._cache("MI_INDEX", {"stat": "OK", "_empty": True})
        self._cache("TPEX_QUOTES", {"stat": "OK", "_empty": True})
        self.assertEqual(tables.missing_quotes("20261214"), ["TWSE", "TPEx"])


class TestValuation(Base):
    def test_twse_2017_and_2026_layouts(self):
        old = {
            "fields": ["證券代號", "證券名稱", "本益比", "殖利率(%)", "股價淨值比"],
            "data": [["1101", "台泥", "20.56", "3.78", "1.23"],
                     ["2332", "友訊", "-", "0.00", "1.41"],
                     ["9999", "空股", "-", "-", "-"]],
        }
        new = {
            "fields": ["證券代號", "證券名稱", "收盤價", "殖利率(%)", "股利年度", "本益比", "股價淨值比", "財報年/季"],
            "data": [["2330", "台積電", "2,195.00", "1.20", 114, "25.19", "12.54", "115/3"]],
        }
        self.assertEqual(tables.slim_twse_valuation(old)["rows"], {
            "1101": [20.56, 1.23, 3.78],
            "2332": [None, 1.41, 0.0],
        })
        self.assertEqual(tables.slim_twse_valuation(new)["rows"], {
            "2330": [25.19, 12.54, 1.2],
        })

    def test_tpex_valuation(self):
        payload = {"stat": "ok", "tables": [{"fields": [
            "股票代號", "公司名稱", "本益比", "每股股利", "股利年度", "殖利率(%)", "股價淨值比", "財報年/季"],
            "data": [["3363", "上詮", "N/A", "0.0", 114, "0.00", "4.83", "115Q3"],
                     ["6245", "立端", "30.20", "3.8", 114, "2.47", "3.64", "115Q3"]]}]}
        self.assertEqual(tables.slim_tpex_valuation(payload)["rows"], {
            "3363": [None, 4.83, 0.0],
            "6245": [30.2, 3.64, 2.47],
        })

    def test_fetch_valuations_runs_twse_and_tpex_in_parallel(self):
        import threading
        barrier = threading.Barrier(2, timeout=5)
        threads = set()

        def fake_tw(ymd, rebuild_only=False, session=None):
            threads.add(threading.get_ident())
            barrier.wait()
            return {"2330": [25.0, 12.0, 1.2]}

        def fake_tp(ymd, rebuild_only=False, session=None):
            threads.add(threading.get_ident())
            barrier.wait()
            return {"6488": [18.5, 3.2, 2.5]}

        with patch.object(tables, "fetch_twse_valuation_day", side_effect=fake_tw), \
             patch.object(tables, "fetch_tpex_valuation_day", side_effect=fake_tp):
            out = tables.fetch_valuations(["2026-12-22"], rebuild_only=False)
        self.assertEqual(len(threads), 2)
        self.assertEqual(out["2026-12-22"], {
            "2330": (25.0, 12.0, 1.2),
            "6488": (18.5, 3.2, 2.5),
        })

    def test_non_positive_pe_pb_become_none_while_zero_yield_kept(self):
        payload = {
            "fields": ["證券代號", "證券名稱", "本益比", "殖利率(%)", "股價淨值比"],
            "data": [
                ["1101", "零本益比", "0.00", "0.00", "1.50"],
                ["1102", "負值", "-12.3", "-1.0", "-0.5"],
                ["1103", "全無", "N/A", "-", "0.00"],
            ],
        }
        rows = tables.slim_twse_valuation(payload)["rows"]
        self.assertEqual(rows, {"1101": [None, 1.5, 0.0]})

    def test_unrecognized_headers_raise_and_are_not_cached(self):
        import tempfile
        from unittest.mock import MagicMock
        bad = {"stat": "OK", "fields": ["未知欄1", "未知欄2"], "data": [["2330", "10"]]}
        with self.assertRaises(ValueError):
            tables.slim_twse_valuation(bad)
        with self.assertRaises(ValueError):
            tables.slim_twse_notice(bad)
        with self.assertRaises(ValueError):
            tables.slim_twse_punish(bad)
        resp = MagicMock(status_code=200, text=json.dumps(bad), json=lambda: bad)
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data, "RAW_DIR", tmp), \
             patch.object(fetch_data.SESSION, "get", return_value=resp), \
             patch.object(fetch_data.time, "sleep"), \
             patch("sys.stderr"):
            res = fetch_data.fetch("BWIBBU_d", "afterTrading/BWIBBU_d", {}, "20261222",
                                   slim=tables.slim_twse_valuation)
            self.assertIsNone(res)
            self.assertFalse(os.path.exists(fetch_data._cache_path("BWIBBU_d", "20261222")))


class TestAlerts(Base):
    def test_twse_notice_dot_date_and_html_stripped(self):
        payload = {
            "fields": ["編號", "證券代號", "證券名稱", "累計次數", "注意交易資訊", "日期", "收盤價", "本益比"],
            "data": [[1, "5388", "中磊", "2",
                      "最近六個營業日累積收盤價漲幅達<font color='#FF0000'>35.0%</font><br>且週轉率高&amp;量增。",
                      "115.12.22", "93.20", "17.8"]],
        }
        rows = tables.slim_twse_notice(payload)["rows"]
        self.assertEqual(rows, [["5388", "2026-12-22", 2,
                                 "最近六個營業日累積收盤價漲幅達 35.0% 且週轉率高&量增。"]])

    def test_punish_interval_variants_and_unparseable_range(self):
        cases = [
            ("約每二分鐘撮合一次", 2),
            ("約每2分鐘撮合一次", 2),
            ("約每五分鐘撮合一次", 5),
            ("每10分鐘撮合一次", 10),
            ("約每十五分鐘撮合一次", 15),
            ("約每二十分鐘撮合一次", 20),
            ("約每二十五分鐘撮合一次", 25),
            ("每四十五分鐘撮合一次", 45),
            ("每60分鐘撮合一次", 60),
            ("每九十分鐘撮合一次", 90),
            ("每隔五分鐘撮合一次", 5),
            ("約每２０分鐘撮合一次", 20),
            ("約每五分鐘撮合一次，若再達標準則改每二十分鐘", 5),
            ("僅要求預收款券", None),
        ]
        for txt, want in cases:
            self.assertEqual(tables._parse_punish_interval(txt), want, txt)

        bad_span = {
            "fields": ["公布日期", "證券代號", "處置起迄時間", "處置措施", "處置內容"],
            "data": [["115/12/22", "6166", "無效日期", "第一次處置", "約每五分鐘"]],
        }
        with patch("sys.stderr") as err:
            res = tables.slim_twse_punish(bad_span)
            self.assertTrue(res.get("_empty"))
            self.assertEqual(res.get("rows", []), [])
            self.assertTrue(err.write.called)

    def test_alerts_breaker_isolated_and_stale_cache_does_not_reset(self):
        import tempfile
        calls = []

        def fail_get(_sess, url, **_kw):
            calls.append(url)
            raise OSError("tpex alerts down")

        with tempfile.TemporaryDirectory() as tmp:
            # Seed a stale cached month so failed refresh returns stale data (not None)
            cp = os.path.join(tmp, "TPEX_NOTICE", "202610.json")
            os.makedirs(os.path.dirname(cp), exist_ok=True)
            fetch_data.write_atomic(cp, json.dumps({"stat": "ok", "rows": [], "_fetchedOn": "2026-10-15"}))
            with patch.object(fetch_data, "RAW_DIR", tmp), \
                 patch.object(tables, "_tpex", {"failed_days": 0, "offline": False}), \
                 patch.object(tables, "_tpex_families", {}), \
                 patch.object(tables.requests.Session, "get", fail_get), \
                 patch.object(fetch_data.time, "sleep"), \
                 patch("sys.stderr"):
                # 4 months: first 3 trip both alerts breakers, 4th stays cache-only
                tables.fetch_alerts(["202609", "202610", "202611", "202612"], rebuild_only=False)
                self.assertTrue(tables._tpex_offline("alerts_notice"))
                self.assertTrue(tables._tpex_offline("alerts_punish"))
                self.assertFalse(tables._tpex_offline("quotes"))
                self.assertFalse(tables._tpex_offline("pe"))
                tpex_calls = [u for u in calls if "tpex.org.tw" in u]
                # 3 months x 2 endpoints x MAX_RETRIES; 4th month made 0 TPEx calls
                self.assertEqual(len(tpex_calls), 3 * 2 * fetch_data.MAX_RETRIES)

    def test_monthly_non_ok_preserves_populated_cache(self):
        import tempfile
        from unittest.mock import MagicMock
        with tempfile.TemporaryDirectory() as tmp:
            cp = os.path.join(tmp, "TWSE_NOTICE", "202611.json")
            os.makedirs(os.path.dirname(cp), exist_ok=True)
            orig = {"stat": "OK", "rows": [["2330", "2026-11-10", 1, "漲幅"]], "_fetchedOn": "2026-11-20"}
            fetch_data.write_atomic(cp, json.dumps(orig))
            no_data = {"stat": "很抱歉，沒有符合條件的資料!"}
            resp = MagicMock(status_code=200, text=json.dumps(no_data), json=lambda: no_data)
            out = {}
            with patch.object(fetch_data, "RAW_DIR", tmp), \
                 patch.object(fetch_data.SESSION, "get", return_value=resp), \
                 patch.object(fetch_data.time, "sleep"):
                got = fetch_data.fetch("TWSE_NOTICE", "announcement/notice", {}, "202611",
                                       slim=tables.slim_twse_notice, outcome=out)
            self.assertEqual(got["rows"], orig["rows"])
            self.assertEqual(out["status"], "fail")
            self.assertEqual(fetch_data.read_cache(cp)["rows"], orig["rows"])

    def test_fetch_alerts_merges_notices_and_prefers_latest_punish(self):
        tw_n = [["5388", "2026-12-22", 1, "漲幅過大"], ["5388", "2026-12-22", 2, "週轉率過高"],
                ["5388", "2026-12-22", 2, "漲幅過大"]]
        tw_p = [
            ["6166", "2026-12-20", "2026-12-21", "2027-01-05", "第一次處置", "連續三次", 5],
            ["6166", "2026-12-22", "2026-12-21", "2027-01-05", "改為第二次處置", "再達標準", 20],
        ]

        def fake_fetch(endpoint, *_a, **_kw):
            if endpoint == "TWSE_NOTICE":
                return {"rows": tw_n}
            if endpoint == "TWSE_PUNISH":
                return {"rows": tw_p}
            return {"rows": []}

        with patch.object(fetch_data, "fetch", side_effect=fake_fetch):
            notices, punishes = tables.fetch_alerts(["202612"], rebuild_only=True)
        self.assertEqual(notices["5388"], [{"date": "2026-12-22", "count": 2, "reason": "漲幅過大；週轉率過高"}])
        self.assertEqual(len(punishes["6166"]), 1)
        self.assertEqual((punishes["6166"][0]["announced"], punishes["6166"][0]["interval"]),
                         ("2026-12-22", 20))

    def test_screener_active_punish_beats_future_and_unknown_interval_is_zero(self):
        s = {
            "code": "6166", "name": "凌華", "exchange": "TWSE", "tracked": False,
            "daily": [{"date": "2026-12-22", "close": 100.0, "volume": 1000}],
            "holders": [],
            "punishes": [
                {"announced": "2026-12-22", "start": "2026-12-23", "end": "2027-01-06", "interval": 20},
                {"announced": "2026-12-10", "start": "2026-12-11", "end": "2026-12-24", "interval": 5},
            ],
        }
        r = screener.summarize(s)
        self.assertEqual((r["punish"], r["punishEnd"]), (5, "2026-12-24"))
        # Unknown interval -> 0 (distinct from None = no disposition)
        s["punishes"] = [{"announced": "2026-12-20", "start": "2026-12-21", "end": "2026-12-28", "interval": None}]
        r2 = screener.summarize(s)
        self.assertEqual((r2["punish"], r2["punishEnd"]), (0, "2026-12-28"))
        # Legacy stock without pe/pb/yield/notices/punishes summarizes cleanly
        s_old = {"code": "1101", "name": "舊檔", "exchange": "TWSE", "tracked": False,
                 "daily": [{"date": "2026-12-22", "close": 30.0, "volume": 500}], "holders": []}
        r_old = screener.summarize(s_old)
        self.assertEqual((r_old["pe"], r_old["pb"], r_old["yield"], r_old["notice"], r_old["punish"]),
                         (None, None, None, None, None))

    def test_twse_and_tpex_punish_interval_and_placeholder_skip(self):
        tw_payload = {
            "fields": ["編號", "公布日期", "證券代號", "證券名稱", "累計", "處置條件",
                       "處置起迄時間", "處置措施", "處置內容", "備註"],
            "data": [[1, "115/12/22", "6166", "凌華", 1, "連續三次",
                      "115/12/23～116/01/06", "第一次處置",
                      "人工管制撮合，約每五分鐘撮合一次。", ""]],
        }
        tp_payload = {"stat": "ok", "tables": [{"fields": [
            "編號", "公布日期", "證券代號", "證券名稱", "累計", "處置起訖時間",
            "處置原因", "處置措施", "處置內容", "收盤價", "本益比", " "],
            "data": [[1, "115/12/21", "", "", "", "", "", "", "本日無處置資料", "", "", ""],
                     [2, "115/12/21", "6590", "普鴻(../../mainboard/)", 2, "115/12/22~115/12/29",
                      "連續5個營業日", "第二次處置", "約每二十分鐘撮合一次", "100", "20", ""]]}]}
        self.assertEqual(tables.slim_twse_punish(tw_payload)["rows"],
                         [["6166", "2026-12-22", "2026-12-23", "2027-01-06", "第一次處置", "連續三次", 5]])
        self.assertEqual(tables.slim_tpex_punish(tp_payload)["rows"],
                         [["6590", "2026-12-21", "2026-12-22", "2026-12-29", "第二次處置", "連續5個營業日", 20]])

    def test_build_stock_and_screener_valuation_and_alerts(self):
        days = ["2026-12-21", "2026-12-22"]
        market = {
            "2026-12-21": ({"6414": [347, 372, 346, 365, 3311]}, {"6414": [-788000, 65000, 209000]}, {"6414": [1682, 1700]}),
            "2026-12-22": ({"6414": [364, 381.5, 356.5, 374, 2749]}, {"6414": [500000, 100000, 0]}, {"6414": [1700, 1720]}),
        }
        valuations = {
            "2026-12-21": {"6414": [14.69, 2.18, 3.78]},
            "2026-12-22": {"6414": [15.05, 2.23, 3.69]},
        }
        notices = [{"date": "2026-12-22", "count": 2, "reason": "漲幅達標準"}]
        punishes = [{"announced": "2026-12-22", "start": "2026-12-23", "end": "2027-01-06",
                     "measure": "第一次處置", "condition": "連續三次", "interval": 5}]
        with patch.object(pages, "fetch_page", return_value=None):
            s = fs.build_stock("6414", "樺漢", days, market, False, rebuild_only=True,
                               valuations=valuations, notices=notices, punishes=punishes)
        self.assertEqual(s["daily"][-1]["pe"], 15.05)
        self.assertEqual(s["daily"][-1]["pb"], 2.23)
        self.assertEqual(s["daily"][-1]["yield"], 3.69)
        self.assertEqual(len(s["notices"]), 1)
        self.assertEqual(len(s["punishes"]), 1)
        row = screener.summarize(s)
        self.assertEqual((row["pe"], row["pb"], row["yield"]), (15.05, 2.23, 3.69))
        self.assertEqual((row["notice"], row["punish"], row["punishEnd"]), (2, 5, "2027-01-06"))


class TestDisposal(unittest.TestCase):
    CAL = [
        "2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06",
        "2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13",
        "2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20",
        "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27",
        "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04",
        "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11",
    ]

    def test_consec_ignores_cumulative_count_and_checks_clause1(self):
        # Non-consecutive notice with cumulative count=5 must NOT trigger false 連5!
        notices = [
            {"date": "2026-12-01", "count": 4, "reason": "第三款"},
            {"date": "2026-12-11", "count": 5, "reason": "第一款漲幅過大"},
        ]
        fc = disposal.attention_forecast(notices, [], self.CAL, "2026-12-11")
        self.assertEqual(fc["consec"], 1)
        self.assertFalse(fc["warnTomorrow"])
        self.assertEqual(fc["triggersTomorrow"], [])

    def test_consec3_clause1_vs_non_clause1_and_consec5(self):
        notices = [
            {"date": "2026-12-10", "count": 1, "reason": "第一款"},
            {"date": "2026-12-11", "count": 2, "reason": "第1款"},
        ]
        fc1 = disposal.attention_forecast(notices, [], self.CAL, "2026-12-11")
        self.assertEqual(fc1["consec"], 2)
        self.assertTrue(fc1["clause1"])
        self.assertTrue(fc1["warnTomorrow"])
        self.assertEqual(fc1["triggersTomorrow"], ["連3"])

        notices_non1 = [
            {"date": "2026-12-10", "count": 1, "reason": "第三款"},
            {"date": "2026-12-11", "count": 2, "reason": "第四款"},
        ]
        fc2 = disposal.attention_forecast(notices_non1, [], self.CAL, "2026-12-11")
        self.assertFalse(fc2["clause1"])
        self.assertFalse(fc2["warnTomorrow"])
        self.assertTrue(any(t.get("watchConsec3") for t in fc2["nearThresholds"]))

        notices_4 = [
            {"date": d, "count": i, "reason": "第三款"}
            for i, d in enumerate(["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"], 1)
        ]
        fc4 = disposal.attention_forecast(notices_4, [], self.CAL, "2026-12-11")
        self.assertEqual(fc4["consec"], 4)
        self.assertTrue(fc4["warnTomorrow"])
        self.assertIn("連5", fc4["triggersTomorrow"])

    def test_10d6_and_30d12_boundaries_and_suppression(self):
        # 4 in 9 days -> nearThresholds, not warnTomorrow; 5 in 9 days -> triggersTomorrow
        n4 = [{"date": d, "count": 1, "reason": "第二款"} for d in self.CAL[-9::2][:4]]
        fc4 = disposal.attention_forecast(n4, [], self.CAL, self.CAL[-1])
        self.assertEqual(fc4["n9"], 4)
        self.assertFalse(fc4["warnTomorrow"])
        self.assertTrue(any(t["rule"] == "10日6次" and t["need"] == 2 for t in fc4["nearThresholds"]))

        n5 = [{"date": d, "count": 1, "reason": "第二款"} for d in self.CAL[-9:-1][:5]]
        fc5 = disposal.attention_forecast(n5, [], self.CAL, self.CAL[-1])
        self.assertEqual(fc5["n9"], 5)
        self.assertTrue(fc5["warnTomorrow"])
        self.assertIn("10日6次", fc5["triggersTomorrow"])

        # 11 in 29 days -> 30日12次
        n11 = [{"date": d, "count": 1, "reason": "第二款"} for d in self.CAL[-29::2][:11]]
        fc11 = disposal.attention_forecast(n11, [], self.CAL, self.CAL[-1])
        self.assertEqual(fc11["n29"], 11)
        self.assertIn("30日12次", fc11["triggersTomorrow"])

        # Active or upcoming punish suppresses warnTomorrow
        active_p = [{"announced": "2026-12-09", "start": "2026-12-10", "end": "2026-12-23", "interval": 5}]
        fc_sup = disposal.attention_forecast(n5, active_p, self.CAL, self.CAL[-1])
        self.assertTrue(fc_sup["suppressed"])
        self.assertFalse(fc_sup["warnTomorrow"])
        self.assertEqual(fc_sup["triggersTomorrow"], [])

    def test_punish_countdown_and_full_delivery(self):
        self.assertEqual(disposal.business_days_between("2026-12-11", "2026-12-11"), 0)
        self.assertEqual(disposal.business_days_between("2026-12-11", "2026-12-14"), 1)  # Fri -> Mon
        self.assertEqual(disposal.business_days_between("2026-12-11", "2026-12-16"), 3)

        p_active = [{"announced": "2026-12-01", "start": "2026-12-02", "end": "2026-12-15",
                     "measure": "預收款券", "condition": "連續", "interval": 20}]
        st = disposal.punish_status(p_active, "2026-12-11")
        self.assertTrue(st["active"])
        self.assertEqual(st["punishDaysLeft"], 2)
        self.assertTrue(st["exitSoon"])
        self.assertTrue(st["preCollect"])
        self.assertFalse(st["fullDelivery"])

        st_end = disposal.punish_status(p_active, "2026-12-15")
        self.assertEqual(st_end["punishDaysLeft"], 0)
        self.assertFalse(st_end["exitSoon"])

        p_up = [{"announced": "2026-12-11", "start": "2026-12-14", "end": "2026-12-28",
                 "measure": "變更交易方法為全額交割", "condition": "", "interval": 45}]
        st_up = disposal.punish_status(p_up, "2026-12-11")
        self.assertFalse(st_up["active"])
        self.assertEqual(st_up["punishStartsIn"], 1)
        self.assertTrue(st_up["fullDelivery"])
        # L2: upcoming disposition is NOT active full-delivery yet
        self.assertFalse(disposal.is_full_delivery("6166", st_up, set()))
        st_active = disposal.punish_status(p_up, "2026-12-14")
        self.assertTrue(st_active["active"])
        self.assertTrue(disposal.is_full_delivery("6166", st_active, set()))
        self.assertTrue(disposal.is_full_delivery("1213", None, {"1213"}))
        self.assertFalse(disposal.is_full_delivery("2330", None, {"1213"}))

        # M1: active disposition followed by later announced disposition -> exitSoon=False, hasNextPunish=True
        p_chain = [
            {"announced": "2026-12-01", "start": "2026-12-02", "end": "2026-12-15",
             "measure": "第一次處置", "condition": "", "interval": 5},
            {"announced": "2026-12-11", "start": "2026-12-16", "end": "2026-12-30",
             "measure": "第二次處置", "condition": "", "interval": 20},
        ]
        st_chain = disposal.punish_status(p_chain, "2026-12-14")
        self.assertTrue(st_chain["active"])
        self.assertEqual(st_chain["punishDaysLeft"], 1)
        self.assertTrue(st_chain["hasNextPunish"])
        self.assertFalse(st_chain["exitSoon"])

    def test_duplicate_notice_dates_merge_clause1_and_count(self):
        notices = [
            {"date": "2026-12-10", "count": 1, "reason": "第1款"},
            {"date": "2026-12-11", "count": 2, "reason": "第1款"},
            {"date": "2026-12-11", "count": 1, "reason": "第2款"},
        ]
        fc = disposal.attention_forecast(notices, [], self.CAL, "2026-12-11")
        self.assertEqual(fc["noticeCount"], 2)
        self.assertTrue(fc["clause1"])
        self.assertTrue(fc["warnTomorrow"])
        self.assertEqual(fc["triggersTomorrow"], ["連3"])

    def test_clause1_streak_non_clause_qualifying_and_reset_after_punish(self):
        # H1/H2: 第11款 -> 第1款 must NOT fire 連3; 第11款 -> 第1款 -> 第1款 fires 連3 on 3rd day
        n_mixed = [
            {"date": "2026-12-09", "count": 1, "reason": "第11款"},
            {"date": "2026-12-10", "count": 2, "reason": "第1款"},
        ]
        fc_mixed = disposal.attention_forecast(n_mixed, [], self.CAL, "2026-12-10")
        self.assertEqual(fc_mixed["consec"], 1)
        self.assertEqual(fc_mixed["consec1"], 1)
        self.assertFalse(fc_mixed["warnTomorrow"])

        n_c1_two = n_mixed + [{"date": "2026-12-11", "count": 3, "reason": "第一款"}]
        fc_c1_two = disposal.attention_forecast(n_c1_two, [], self.CAL, "2026-12-11")
        self.assertEqual(fc_c1_two["consec1"], 2)
        self.assertTrue(fc_c1_two["warnTomorrow"])
        self.assertEqual(fc_c1_two["triggersTomorrow"], ["連3"])

        # H3: Clause 9-14 notices set noticedToday=True but do NOT count toward 連5/10日6次/30日12次
        n_non_qual = [
            {"date": d, "count": i, "reason": "第九款"}
            for i, d in enumerate(self.CAL[-5:], 1)
        ]
        fc_nq = disposal.attention_forecast(n_non_qual, [], self.CAL, self.CAL[-1])
        self.assertTrue(fc_nq["noticedToday"])
        self.assertEqual(fc_nq["consec"], 0)
        self.assertEqual(fc_nq["n9"], 0)
        self.assertFalse(fc_nq["warnTomorrow"])

        # M2: Completed prior disposition resets 10日6次 / 30日12次 accumulation
        n_before_and_after = [
            {"date": d, "count": 1, "reason": "第2款"} for d in self.CAL[-9:-4]
        ] + [
            {"date": self.CAL[-1], "count": 1, "reason": "第2款"},
        ]
        prior_p = [{"announced": self.CAL[-5], "start": self.CAL[-4], "end": self.CAL[-2], "interval": 5}]
        fc_reset = disposal.attention_forecast(n_before_and_after, prior_p, self.CAL, self.CAL[-1])
        self.assertEqual(fc_reset["n9"], 1)
        self.assertFalse(fc_reset["warnTomorrow"])


class TestExchangeTablesV2(Base):
    def test_t86_and_margin_v2_fields(self):
        t86 = tables.slim_t86({"fields": TestT86.FIELDS, "data": [TestT86.ROW]})
        self.assertEqual(t86["_v"], 2)
        self.assertEqual(t86["dealerSplit"]["2327"], [-1106097, -438467])

        # Short fixture (13 cols, missing short_quota & note) yields None gracefully
        short_mg = {"tables": [{
            "fields": ["代號", "名稱", "買進", "賣出", "現金償還", "前日餘額", "今日餘額",
                       "次一營業日限額", "買進", "賣出", "現券償還", "前日餘額", "今日餘額"],
            "data": [["2327", "國巨*", "1", "2", "0", "51,866", "51,740",
                      "514,682", "57", "26", "0", "391", "360"]],
        }]}
        mg = tables.slim_margin(short_mg)
        self.assertEqual(mg["_v"], 2)
        self.assertEqual(mg["rows"], {"2327": [51866, 51740]})
        self.assertEqual(mg["credit"]["2327"], [514682, 391, 360, None, None])

    def test_tpex_margin_summary_and_credit(self):
        payload = {"tables": [{
            "fields": ["代號", "名稱", "前資餘額(張)", "資買", "資賣", "現償", "資餘額",
                       "資屬證金", "資使用率(%)", "資限額", "前券餘額(張)", "券賣", "券買",
                       "券償", "券餘額", "券屬證金", "券使用率(%)", "券限額", "資券相抵(張)", "備註"],
            "data": [["6488", "環球晶", "13,977", "10", "5", "0", "13,982", "0", "10.0", "100,000",
                      "200", "30", "10", "0", "220", "0", "1.0", "20,000", "5", "*"]],
            "summary": [["", "融資金(仟元)", "10,000,000", "100", "50", "0", "10,543,200"]],
        }]}
        out = tables.slim_tpex_margin(payload)
        self.assertEqual(out["_v"], 2)
        self.assertEqual(out["rows"], {"6488": [13977, 13982]})
        self.assertEqual(out["credit"]["6488"], [100000, 200, 220, 20000, "*"])
        self.assertAlmostEqual(out["marketMarginYi"], 105.43)

    def test_sbl_dynamic_unit_shares_vs_lots(self):
        twse_shares = {
            "fields": ["代號", "名稱", "前日餘額", "賣出", "買進", "現券", "今日餘額", "次一營業日限額",
                       "前日餘額", "當日賣出", "當日還券", "當日調整", "當日餘額", "次一營業日可限額", "備註"],
            "data": [["2330", "台積電", "0", "0", "0", "0", "0", "0", "5,000,000", "1,234,000", "0", "0", "6,000,000", "50,000,000", ""]],
        }
        out_tw = tables.slim_twse_sbl(twse_shares)
        self.assertEqual(out_tw["rows"]["2330"], [1234, 6000, 50000])

        tpex_lots = {"stat": "ok", "tables": [{
            "fields": ["股票代號", "股票名稱", "前日餘額(張)", "當日賣出(張)", "當日餘額(張)", "次一營業日可借券賣出限額(張)"],
            "data": [["6488", "環球晶", "100", "25", "125", "1,000"]],
        }]}
        out_tp = tables.slim_tpex_sbl(tpex_lots)
        self.assertEqual(out_tp["rows"]["6488"], [25, 125, 1000])

    def test_daytrade_and_qfii(self):
        dt = {"tables": [
            {"fields": ["當日沖銷交易總成交股數", "當日沖銷交易總成交股數占市場比重%"],
             "data": [["1,000,000", "31.24%"]]},
            {"fields": ["證券代號", "證券名稱", "暫停", "當日沖銷交易成交股數"],
             "data": [["2330", "台積電", "", "12,345,000"]]},
        ]}
        out_dt = tables.slim_twse_daytrade(dt)
        self.assertAlmostEqual(out_dt["marketPct"], 31.24)
        self.assertEqual(out_dt["rows"]["2330"], 12345)

        qfii = {"stat": "ok", "tables": [{
            "fields": ["排行", "代號", "名稱", "發行股數(A)", "僑外資及陸資持股比率(E=C/A)", "法令投資上限比率(F)"],
            "data": [["1", "6488", "環球晶", "400,000", "45.67%", "100.00%"]],
        }]}
        self.assertEqual(tables.slim_tpex_qfii(qfii)["rows"], {"6488": [45.67, 100.0]})

    def test_tpex_index_bfiamu_altered_and_sectors(self):
        idx = {"stat": "ok", "tables": [{
            "fields": ["日期", "成交張數", "金額（仟元）", "筆數", "櫃買指數", "漲/跌"],
            "data": [["115/12/08", "100", "12,345,600", "10", "256.78", "+1.2"]],
        }]}
        self.assertEqual(tables.slim_tpex_index(idx)["rows"], {"2026-12-08": [256.78, 123.46]})

        bf = {"fields": ["分類指數名稱", "成交股數", "成交金額", "成交筆數", "漲跌指數"],
              "data": [["半導體類指數", "1000", "25,000,000,000", "10", "+12.5"]]}
        self.assertEqual(tables.slim_bfiamu(bf)["rows"], {"半導體類指數": [250.0, 12.5]})

        import tempfile
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data, "RAW_DIR", tmp), \
             patch.object(tables.time, "sleep", lambda *_: None):
            # Seed altered snapshot caches & test rebuild_only fallback
            fetch_data.write_atomic(
                fetch_data._cache_path("TWSE_ALTERED", "20261208"),
                json.dumps({"_fetchedOn": "2026-12-08", "codes": ["1213"]}),
            )
            fetch_data.write_atomic(
                fetch_data._cache_path("TPEX_ALTERED", "20261208"),
                json.dumps({"_fetchedOn": "2026-12-08", "codes": ["5381"]}),
            )
            self.assertEqual(tables.fetch_altered_snapshot("20261209", rebuild_only=True), {"1213", "5381"})

            # Test sector_map + ETF & None fallbacks
            fetch_data.write_atomic(
                fetch_data._cache_path("MOPS_CORP", "sectors"),
                json.dumps({"_fetchedOn": "2026-12-08", "sectors": {"2330": "半導體業"}}),
            )
            smap = tables.fetch_sector_map(rebuild_only=True)
            self.assertEqual(tables.sector_for("2330", smap), "半導體業")
            self.assertEqual(tables.sector_for("0050", smap), "ETF")
            self.assertIsNone(tables.sector_for("9999", smap))

    def test_altered_none_fallback_unrecognized_headers_and_ohlc_merge(self):
        import tempfile
        from datetime import date as dt_date
        from unittest.mock import MagicMock

        # M4: neither cache nor live -> returns None (not empty set)
        with tempfile.TemporaryDirectory() as tmp, patch.object(fetch_data, "RAW_DIR", tmp):
            self.assertIsNone(tables.fetch_altered_snapshot("20261209", rebuild_only=True))

        # L3: unrecognized non-empty headers raise ValueError
        for fn, bad in (
            (tables.slim_twse_sbl, {"fields": ["未知1", "未知2"], "data": [["a", "b"]]}),
            (tables.slim_twse_daytrade, {"tables": [{"fields": ["未知1"], "data": [["a"]]}]}),
            (tables.slim_twse_qfii, {"fields": ["未知1", "未知2"], "data": [["a", "b"]]}),
            (tables.slim_tpex_index, {"tables": [{"fields": ["未知1"], "data": [["a"]]}]}),
            (tables.slim_bfiamu, {"fields": ["未知1"], "data": [["a"]]}),
        ):
            with self.assertRaises(ValueError):
                fn(bad)

        # H1: fetch_tpex_index_ohlc merges historical rows across snapshots
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data, "RAW_DIR", tmp), \
             patch.object(tables.time, "sleep", lambda *_: None):
            snap1 = [{"Date": "20261201", "Open": "250", "High": "252", "Low": "249", "Close": "251"}]
            snap2 = [{"Date": "20261202", "Open": "251", "High": "255", "Low": "250", "Close": "254"}]
            with patch.object(fetch_data.SESSION, "get", return_value=MagicMock(
                    status_code=200, text=json.dumps(snap1))):
                r1 = tables.fetch_tpex_index_ohlc(today=dt_date(2026, 12, 1))
            self.assertIn("2026-12-01", r1)
            with patch.object(fetch_data.SESSION, "get", return_value=MagicMock(
                    status_code=200, text=json.dumps(snap2))):
                r2 = tables.fetch_tpex_index_ohlc(today=dt_date(2026, 12, 2))
            self.assertEqual(sorted(r2.keys()), ["2026-12-01", "2026-12-02"])

            # Early same-day run before today's bar is published must NOT poison later runs
            snap3_early = [{"Date": "20261202", "Open": "251", "High": "255", "Low": "250", "Close": "254"}]
            snap3_late = [{"Date": "20261203", "Open": "254", "High": "258", "Low": "253", "Close": "257"}]
            with patch.object(fetch_data.SESSION, "get", side_effect=[
                    MagicMock(status_code=200, text=json.dumps(snap3_early)),
                    MagicMock(status_code=200, text=json.dumps(snap3_late)),
            ]) as get_mock:
                r3a = tables.fetch_tpex_index_ohlc(today=dt_date(2026, 12, 3))
                self.assertNotIn("2026-12-03", r3a)
                r3b = tables.fetch_tpex_index_ohlc(today=dt_date(2026, 12, 3))
                self.assertIn("2026-12-03", r3b)
                r3c = tables.fetch_tpex_index_ohlc(today=dt_date(2026, 12, 3))
                self.assertEqual(r3c["2026-12-03"]["tpexClose"], 257.0)
                self.assertEqual(get_mock.call_count, 2)

            # L4: fetch_sector_map only stamps _fetchedOn when both exchanges succeed
            tw_resp = MagicMock(status_code=200, text=json.dumps([{"公司代號": "2330", "產業別": "24"}]))
            tp_err = OSError("tpex down")
            with patch.object(fetch_data.SESSION, "get", side_effect=[tw_resp] + [tp_err] * fetch_data.MAX_RETRIES), \
                 patch.object(tables, "_tpex_families", {}), patch("sys.stderr"):
                got = tables.fetch_sector_map(today=dt_date(2026, 12, 2))
            self.assertEqual(got["2330"], "半導體業")
            saved = fetch_data.read_cache(fetch_data._cache_path("MOPS_CORP", "sectors"))
            self.assertNotIn("_fetchedOn", saved)
            self.assertEqual(saved.get("_twseOn"), "2026-12-02")

        # Quote refs extraction (ex-dividend reference price)
        q_tw = {"tables": [{"fields": ["證券代號", "證券名稱", "成交股數", "開盤價", "最高價", "最低價", "收盤價", "漲跌(+/-)", "漲跌價差"],
                            "data": [["2330", "台積電", "1000000", "995", "1005", "990", "1000", "+", "5.00"],
                                     ["1101", "台泥", "100000", "30", "30", "30", "30", "X", "0.00"]]}]}
        slim_q = tables.slim_quotes(q_tw)
        self.assertEqual(slim_q["refs"], {"2330": 995.0})
        self.assertEqual(slim_q["xCodes"], ["1101"])

    def test_2017_legacy_parsers_and_tpex_ohlc(self):
        # 1. TPEx 2017 quote 漲跌 has space after sign ("- 0.25", "+ 0.25")
        tp_q = {"stat": "ok", "tables": [{
            "fields": ["代號", "名稱", "收盤 ", "漲跌", "開盤 ", "最高 ", "最低", "成交股數  "],
            "data": [
                ["1258", "其祥-KY", "38.70", "- 0.25", "38.90", "39.00", "38.65", "42,000"],
                ["8069", "元太", "23.20", "+ 0.25", "23.00", "23.40", "22.95", "4,039,000"],
            ],
        }]}
        out_q = tables.slim_tpex_quotes(tp_q)
        self.assertEqual(out_q["refs"]["1258"], 38.95)
        self.assertEqual(out_q["refs"]["8069"], 22.95)

        # 2. TWSE T86 2017 16-column legacy layout (no 外資自營商 columns)
        t86_2017 = {
            "stat": "OK",
            "fields": [
                "證券代號", "證券名稱", "外資買進股數", "外資賣出股數", "外資買賣超股數",
                "投信買進股數", "投信賣出股數", "投信買賣超股數", "自營商買賣超股數",
                "自營商買進股數(自行買賣)", "自營商賣出股數(自行買賣)", "自營商買賣超股數(自行買賣)",
                "自營商買進股數(避險)", "自營商賣出股數(避險)", "自營商買賣超股數(避險)", "三大法人買賣超股數",
            ],
            "data": [["2330", "台積電", "100,000", "48,000", "52,000", "0", "90,000", "-90,000",
                      "-1,193,000", "0", "917,000", "-917,000", "0", "276,000", "-276,000", "-1,231,000"]],
        }
        out_t86 = tables.slim_t86(t86_2017)
        self.assertEqual(out_t86["_v"], 2)
        self.assertEqual(out_t86["rows"]["2330"], [52000.0, -90000.0, -1193000.0])
        self.assertEqual(out_t86["dealerSplit"]["2330"], [-917000.0, -276000.0])

        # 3. TPEx indexInfo/inx monthly OHLC parser
        tp_inx = {"stat": "ok", "tables": [{
            "fields": ["日期", "開市", "最高", "最低", "收市", "漲/跌"],
            "data": [["2017/01/03", "125.24", "125.57", "125.21", "125.26", "0.08"]],
        }]}
        out_inx = tables.slim_tpex_index_ohlc(tp_inx)
        self.assertEqual(out_inx["rows"]["2017-01-03"], [125.24, 125.57, 125.21, 125.26])
        with self.assertRaises(ValueError):
            tables.slim_tpex_index_ohlc({"tables": [{"fields": ["未知"], "data": [["a"]]}]})

        # 4. fetch_stocks.py --end requires --fetch-only (guards against truncating stocks/*.js)
        import tempfile
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data, "DATA_DIR", tmp), \
             patch.object(fs, "LOCK", os.path.join(tmp, ".lock")), \
             patch.object(sys, "argv", ["fetch_stocks.py", "--start", "2017-01", "--end", "2017-01"]):
            with self.assertRaises(SystemExit) as cm:
                fs.main()
            self.assertIn("--fetch-only", str(cm.exception))


if __name__ == "__main__":
    unittest.main(verbosity=2)
