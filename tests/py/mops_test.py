#!/usr/bin/env python3
"""
Tests for pipeline/fetch_announcements.py. Offline: responses are fakes in
the shape the TWSE open-data gateway serves (Chinese column names, ROC dates,
主旨 with a trailing space), and SESSION.get is patched to fail loudly.

Run with:  python3 tests/py/mops_test.py
"""

import json
import os
import sys
import tempfile
import unittest
from datetime import date
from unittest.mock import patch

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "pipeline"))

import fetch_announcements as mops  # noqa: E402
import fetch_data  # noqa: E402

TODAY = date(2026, 12, 8)

NEWS_ROWS = [
    {"出表日期": "1151208", "發言日期": "1151207", "發言時間": "83010", "公司代號": "1909",
     "公司名稱": "榮成", "主旨 ": "公告本公司115年11月份自結損益", "符合條款": "第51款",
     "事實發生日": "1151207", "說明": "1.事實發生日:115/12/07\r\n2.公司名稱:榮成紙業\n\n3.其他"},
    {"出表日期": "1151208", "發言日期": "1151207", "發言時間": "93238", "公司代號": "1234",
     "公司名稱": "黑松", "主旨 ": "公告本公司將於12月15日召開法人說明會", "符合條款": "第12款",
     "事實發生日": "1151215", "說明": "x" * 500},
    {"出表日期": "1151208", "發言日期": "", "公司代號": "9999", "主旨 ": "no date"},
]

REVENUE_ROWS = [
    {"出表日期": "1151117", "資料年月": "11510", "公司代號": "1101", "公司名稱": "台泥",
     "產業別": "水泥工業", "營業收入-當月營收": "16357176", "營業收入-上月營收": "14321556",
     "營業收入-去年當月營收": "13882248", "營業收入-上月比較增減(%)": "14.21",
     "營業收入-去年同月增減(%)": "17.83", "累計營業收入-當月累計營收": "120000000",
     "累計營業收入-去年累計營收": "110000000", "累計營業收入-前期比較增減(%)": "9.09",
     "備註": "-"},
]


def _no_network(*_a, **_k):
    raise AssertionError("tried to hit the network")


class Resp:
    def __init__(self, body, status=200):
        self.status_code = status
        self.text = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")

    def json(self):
        return json.loads(self.text)


def fake_get(table):
    """`table` maps a URL suffix to a body (or an exception to raise)."""
    def get(url, **_k):
        for suffix, body in table.items():
            if url.endswith(suffix):
                if isinstance(body, Exception):
                    raise body
                return body if isinstance(body, Resp) else Resp(body)
        raise AssertionError(f"unexpected URL {url}")
    return get


class Base(unittest.TestCase):
    def setUp(self):
        p = patch.object(fetch_data.SESSION, "get", side_effect=_no_network)
        p.start()
        self.addCleanup(p.stop)
        q = patch.object(fetch_data, "MAX_RETRIES", 1)
        q.start()
        self.addCleanup(q.stop)


class TestParse(Base):
    def test_roc_dates_periods_and_times(self):
        self.assertEqual(mops.roc_date("1151207"), "2026-12-07")
        self.assertEqual(mops.roc_date("115/12/07"), "2026-12-07")
        self.assertEqual(mops.roc_date("20261207"), "2026-12-07")
        self.assertIsNone(mops.roc_date("1151399"))
        self.assertEqual(mops.roc_period("11510"), "2026-10")
        self.assertIsNone(mops.roc_period("11513"))
        self.assertEqual(mops.clock("83010"), "08:30:10")
        self.assertEqual(mops.clock("143000"), "14:30:00")
        self.assertIsNone(mops.clock(""))

    def test_news_rows(self):
        items, skipped = mops.parse_news(NEWS_ROWS, "L")
        self.assertEqual(skipped, 1)
        a = items[0]
        self.assertEqual((a["symbol"], a["name"], a["date"], a["time"], a["event_date"]),
                         ("1909", "榮成", "2026-12-07", "08:30:10", "2026-12-07"))
        # The trailing space in "主旨 " is TWSE's; the subject is still found.
        self.assertEqual(a["subject"], "公告本公司115年11月份自結損益")
        self.assertEqual(a["detail"], "1.事實發生日:115/12/07 2.公司名稱:榮成紙業 3.其他")
        self.assertEqual(len(items[1]["detail"]), mops.DETAIL_CHARS)
        self.assertTrue(items[1]["detail"].endswith("…"))

    def test_revenue_rows_are_converted_to_twd(self):
        items, skipped = mops.parse_revenue(REVENUE_ROWS, "L")
        self.assertEqual(skipped, 0)
        self.assertEqual(items[0], {"symbol": "1101", "name": "台泥", "board": "L",
                                    "period": "2026-10", "revenue": 16_357_176_000,
                                    "mom_pct": 14.21, "yoy_pct": 17.83, "ytd_yoy_pct": 9.09})


class TestMerge(Base):
    def test_news_dedupes_and_prunes(self):
        store = {"fetched": {}, "items": [
            {"symbol": "1", "date": "2026-09-01", "time": "10:00:00", "subject": "old"}]}
        items, _ = mops.parse_news(NEWS_ROWS, "L")
        self.assertEqual(mops.merge_news(store, items, TODAY), 2)
        self.assertEqual(mops.merge_news(store, items, TODAY), 0)      # same batch again
        self.assertEqual([n["symbol"] for n in store["items"]], ["1909", "1234"])

    def test_revenue_keeps_first_seen_and_recent_periods(self):
        store = {"fetched": {}, "items": []}
        items, _ = mops.parse_revenue(REVENUE_ROWS, "L")
        mops.merge_revenue(store, items, date(2026, 11, 10))
        revised = [dict(items[0], revenue=1)]
        self.assertEqual(mops.merge_revenue(store, revised, date(2026, 11, 12)), 0)
        self.assertEqual(store["items"][0]["first_seen"], "2026-11-10")
        self.assertEqual(store["items"][0]["revenue"], 1)
        for p in ("2026-07", "2026-08", "2026-09"):
            mops.merge_revenue(store, [dict(items[0], period=p)], TODAY)
        self.assertEqual(sorted({r["period"] for r in store["items"]}),
                         ["2026-08", "2026-09", "2026-10"])


class TestRun(Base):
    def run_with(self, table):
        with tempfile.TemporaryDirectory() as d:
            news, rev = os.path.join(d, "mops", "news.json"), os.path.join(d, "mops", "revenue.json")
            failures = mops.run(today=TODAY, get=fake_get(table), news_path=news,
                                revenue_path=rev, pause=0)
            return failures, mops.load_store(news), mops.load_store(rev)

    def test_one_source_down_does_not_stop_the_rest(self):
        failures, news, rev = self.run_with({
            "t187ap04_L": NEWS_ROWS, "mopsfin_t187ap04_O": Resp("<html>busy</html>"),
            "t187ap05_L": REVENUE_ROWS, "mopsfin_t187ap05_O": []})
        self.assertEqual(len(failures), 1)
        self.assertTrue(failures[0].startswith("news O:"))
        self.assertEqual(news["fetched"], {"news-L": "2026-12-08"})
        self.assertEqual(len(news["items"]), 2)
        self.assertEqual(rev["fetched"], {"revenue-L": "2026-12-08", "revenue-O": "2026-12-08"})
        self.assertEqual(rev["items"][0]["first_seen"], "2026-12-08")

    def test_unrecognised_columns_are_a_failure_not_silence(self):
        failures, news, _ = self.run_with({
            "t187ap04_L": [{"foo": 1}], "mopsfin_t187ap04_O": [],
            "t187ap05_L": [], "mopsfin_t187ap05_O": []})
        self.assertEqual(len(failures), 1)
        self.assertIn("columns", failures[0])
        self.assertNotIn("news-L", news["fetched"])

    def test_write_stock_mops_caps_revenue_to_two_months_and_prunes_stale(self):
        with tempfile.TemporaryDirectory() as d:
            stale = os.path.join(d, "0000.js")
            with open(stale, "w", encoding="utf-8") as f:
                f.write("stale")
            evil_subj = '公告 "</script><img src=x onerror=1>'
            stores = {
                "revenue": {"items": [
                    {"symbol": "2330", "period": "2026-09", "revenue": 100_000_000, "mom_pct": 1.0, "yoy_pct": 2.0, "ytd_yoy_pct": 3.0},
                    {"symbol": "2330", "period": "2026-10", "revenue": 200_000_000, "mom_pct": 4.0, "yoy_pct": 5.0, "ytd_yoy_pct": 6.0},
                    {"symbol": "2330", "period": "2026-11", "revenue": 300_000_000, "mom_pct": 7.0, "yoy_pct": 8.0, "ytd_yoy_pct": 9.0},
                    {"symbol": "../evil", "period": "2026-11", "revenue": 1},
                ]},
                "news": {"items": [
                    {"symbol": "2330", "date": "2026-12-07", "time": "08:30:10", "subject": evil_subj, "clause": "第11款", "event_date": "2026-12-07", "detail": '內文 "q" </script>'},
                    {"symbol": "2330", "date": "2026-09-01", "time": "09:00:00", "subject": "舊重訊"},
                    {"symbol": "../evil", "date": "2026-12-07", "time": "09:00:00", "subject": "bad"},
                ]},
            }
            n = mops.write_stock_mops(stores, out_dir=d, today=TODAY)
            self.assertEqual(n, 1)
            self.assertFalse(os.path.exists(stale))
            self.assertFalse(os.path.exists(os.path.join(d, "evil.js")))
            with open(os.path.join(d, "2330.js"), "r", encoding="utf-8") as f:
                raw = f.read()
            payload = json.loads(raw.split('window.STOCK_MOPS["2330"]=', 1)[1].rstrip(";\n"))
            self.assertEqual([r["p"] for r in payload["rev"]], ["2026-11", "2026-10"])
            self.assertEqual([x["s"] for x in payload["news"]], [evil_subj])
            self.assertEqual(payload["news"][0]["b"], '內文 "q" </script>')
            self.assertEqual(payload["news"][0]["t"], "08:30")
            self.assertEqual(payload["ns"], "2026-12-07")
            self.assertEqual(payload["at"], "2026-12-08")

    def test_empty_stores_do_not_prune_and_all_source_outage_preserves_files(self):
        with tempfile.TemporaryDirectory() as d:
            mops_dir = os.path.join(d, "stock_mops")
            os.makedirs(mops_dir)
            keep = os.path.join(mops_dir, "2330.js")
            with open(keep, "w", encoding="utf-8") as f:
                f.write("keep")
            self.assertEqual(mops.write_stock_mops({"revenue": {"items": []}, "news": {"items": []}},
                                                   out_dir=mops_dir, today=TODAY), 0)
            self.assertTrue(os.path.exists(keep))

            news, rev = os.path.join(d, "mops", "news.json"), os.path.join(d, "mops", "revenue.json")
            os.makedirs(os.path.dirname(news))
            with open(news, "w", encoding="utf-8") as f:
                f.write('{"fetched": {"news-L": "2026-12-07"}, "items": [{"symbol": "2330", "date": "2026-12-07", "subject": "ok"}]}')
            with open(rev, "w", encoding="utf-8") as f:
                f.write('{"fetched": {}, "items": []}')
            down = RuntimeError("down")
            failures = mops.run(today=TODAY, get=fake_get({
                "t187ap04_L": down, "mopsfin_t187ap04_O": down,
                "t187ap05_L": down, "mopsfin_t187ap05_O": down}),
                news_path=news, revenue_path=rev, pause=0, mops_dir=mops_dir)
            self.assertEqual(len(failures), 4)
            self.assertTrue(os.path.exists(keep))
            self.assertEqual(mops.load_store(news)["fetched"], {"news-L": "2026-12-07"})

    def test_run_writes_stock_mops_dir_on_success(self):
        with tempfile.TemporaryDirectory() as d:
            news, rev = os.path.join(d, "mops", "news.json"), os.path.join(d, "mops", "revenue.json")
            mops_dir = os.path.join(d, "stock_mops")
            failures = mops.run(today=TODAY, get=fake_get({
                "t187ap04_L": NEWS_ROWS, "mopsfin_t187ap04_O": [],
                "t187ap05_L": REVENUE_ROWS, "mopsfin_t187ap05_O": []}),
                news_path=news, revenue_path=rev, pause=0, mops_dir=mops_dir)
            self.assertEqual(failures, [])
            self.assertTrue(os.path.exists(os.path.join(mops_dir, "1101.js")))
            self.assertTrue(os.path.exists(os.path.join(mops_dir, "1909.js")))

    def test_build_from_stores_rebuilds_offline_using_latest_fetched_date(self):
        with tempfile.TemporaryDirectory() as d:
            news, rev = os.path.join(d, "mops", "news.json"), os.path.join(d, "mops", "revenue.json")
            mops_dir = os.path.join(d, "stock_mops")
            mops.save_store(news, {"fetched": {"news-L": "2026-12-08"},
                                   "items": [{"symbol": "2330", "date": "2026-12-07", "time": "08:30:00", "subject": "重訊"}]})
            mops.save_store(rev, {"fetched": {"revenue-L": "2026-12-08"},
                                  "items": [{"symbol": "2330", "period": "2026-11", "revenue": 100_000_000}]})
            n = mops.build_from_stores(news_path=news, revenue_path=rev, mops_dir=mops_dir)
            self.assertEqual(n, 1)
            with open(os.path.join(mops_dir, "2330.js"), "r", encoding="utf-8") as f:
                raw = f.read()
            payload = json.loads(raw.split('window.STOCK_MOPS["2330"]=', 1)[1].rstrip(";\n"))
            self.assertEqual(payload["at"], "2026-12-08")
            self.assertEqual(payload["ns"], "2026-12-07")


if __name__ == "__main__":
    unittest.main(verbosity=2)
