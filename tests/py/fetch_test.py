#!/usr/bin/env python3
"""
Unit tests for fetch_data.py (the TWSE data fetcher).

Every test in this file runs fully offline:

  * The four fetch_*_month/day functions are always called with
    rebuild_only=True, so they only ever read the on-disk cache under
    data/raw/ and never build a URL.
  * As a defensive backstop, setUp() monkeypatches fetch_data.SESSION.get to
    raise AssertionError. If any code path we did not anticipate tries to
    reach the network, the test fails loudly instead of hammering the real
    TWSE endpoints (which rate-limit aggressively).

Run with:  python3 tests/py/fetch_test.py
"""

import importlib.util
import json
import os
import re
import sys
import unittest
from datetime import date, timedelta
from unittest.mock import patch

# --------------------------------------------------------------------------
# Load the module under test (fetch_data.py is a plain script, not a
# package, and lives in pipeline/ at the project root).
# --------------------------------------------------------------------------

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
PIPELINE_DIR = os.path.join(os.path.dirname(os.path.dirname(TESTS_DIR)), "pipeline")
MODULE_PATH = os.path.join(PIPELINE_DIR, "fetch_data.py")

if PIPELINE_DIR not in sys.path:
    sys.path.insert(0, PIPELINE_DIR)

_spec = importlib.util.spec_from_file_location("fetch_data", MODULE_PATH)
fetch_data = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fetch_data)


class NetworkAccessAttempted(BaseException):
    """
    Deliberately derived from BaseException, NOT Exception.

    fetch() wraps its request in `except Exception` to drive retry/backoff. An
    AssertionError raised here would be swallowed by that handler, retried three
    times (sleeping ~6s in the process) and turned into a quiet `None` — so the
    guard would stop the network call but never actually fail the test. Deriving
    from BaseException walks straight out through the retry loop instead.
    """


def _fail_on_network_call(*_args, **_kwargs):
    raise NetworkAccessAttempted(
        "SESSION.get was called - a test tried to hit the network. All "
        "fetch_*_month/day calls in tests must pass rebuild_only=True."
    )


class NetworkGuardedTestCase(unittest.TestCase):
    """Base class that makes any accidental HTTP call fail immediately."""

    def setUp(self):
        patcher = patch.object(fetch_data.SESSION, "get", side_effect=_fail_on_network_call)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_network_guard_is_effective(self):
        """The guard itself must fail loudly, not be absorbed by retry/backoff."""
        with self.assertRaises(NetworkAccessAttempted):
            # 199001 is not cached, so without rebuild_only this would go out to TWSE
            fetch_data.fetch_index_month("199001", rebuild_only=False)


# --------------------------------------------------------------------------
# parse_num
# --------------------------------------------------------------------------

class TestParseNum(NetworkGuardedTestCase):
    """parse_num must return a float for parseable input, and None (never 0)
    for anything it cannot parse."""

    def test_parses_plain_integer(self):
        self.assertEqual(fetch_data.parse_num("42"), 42.0)

    def test_parses_negative_number(self):
        self.assertEqual(fetch_data.parse_num("-274.83"), -274.83)

    def test_parses_spaced_sign_from_tpex(self):
        # TPEx afterTrading/otc formats 漲跌 with a space after the sign: "- 0.25", "+ 0.10"
        self.assertEqual(fetch_data.parse_num("- 0.25"), -0.25)
        self.assertEqual(fetch_data.parse_num("+ 0.10"), 0.10)
        self.assertIsNone(fetch_data.parse_num("- "))
        self.assertIsNone(fetch_data.parse_num("+ "))

    def test_parses_thousands_separators(self):
        self.assertEqual(fetch_data.parse_num("1,234.5"), 1234.5)
        self.assertEqual(fetch_data.parse_num("507,011,173"), 507011173.0)

    def test_parses_parenthesised_negative(self):
        self.assertEqual(fetch_data.parse_num("(123.4)"), -123.4)

    def test_strips_full_width_space(self):
        # TWSE sometimes pads numeric fields with a full-width (U+3000) space.
        self.assertEqual(fetch_data.parse_num("1　234"), 1234.0)

    def test_zero_is_a_valid_value_not_confused_with_none(self):
        self.assertEqual(fetch_data.parse_num("0"), 0.0)
        self.assertEqual(fetch_data.parse_num(0), 0.0)

    def test_dash_placeholders_return_none(self):
        for placeholder in ("--", "---", "-"):
            self.assertIsNone(fetch_data.parse_num(placeholder), f"{placeholder!r} should be None")

    def test_letter_placeholders_return_none(self):
        for placeholder in ("X", "x", "N/A", "n/a"):
            self.assertIsNone(fetch_data.parse_num(placeholder), f"{placeholder!r} should be None")

    def test_empty_string_returns_none(self):
        self.assertIsNone(fetch_data.parse_num(""))

    def test_none_input_returns_none(self):
        self.assertIsNone(fetch_data.parse_num(None))

    def test_whitespace_only_returns_none(self):
        self.assertIsNone(fetch_data.parse_num("   "))
        self.assertIsNone(fetch_data.parse_num("　"))

    def test_unparseable_text_returns_none_not_zero(self):
        # This is the critical guarantee: garbage must never silently become 0,
        # which would corrupt downstream averages.
        result = fetch_data.parse_num("abc")
        self.assertIsNone(result)
        self.assertNotEqual(result, 0)


# --------------------------------------------------------------------------
# parse_twse_date
# --------------------------------------------------------------------------

class TestParseTwseDate(NetworkGuardedTestCase):

    def test_roc_calendar_slash_format(self):
        self.assertEqual(fetch_data.parse_twse_date("115/07/17"), "2026-07-17")

    def test_gregorian_slash_format(self):
        self.assertEqual(fetch_data.parse_twse_date("2026/07/17"), "2026-07-17")

    def test_compact_gregorian_format(self):
        self.assertEqual(fetch_data.parse_twse_date("20260717"), "2026-07-17")

    def test_roc_cjk_and_compact_7_digit_formats(self):
        self.assertEqual(fetch_data.parse_twse_date("113年07月01日"), "2024-07-01")
        self.assertEqual(fetch_data.parse_twse_date("1060330"), "2017-03-30")
        self.assertEqual(fetch_data.parse_twse_date("1130205"), "2024-02-05")

    def test_single_digit_month_and_day(self):
        self.assertEqual(fetch_data.parse_twse_date("115/7/7"), "2026-07-07")

    def test_invalid_text_returns_none(self):
        self.assertIsNone(fetch_data.parse_twse_date("abc"))

    def test_invalid_month_and_day_returns_none(self):
        self.assertIsNone(fetch_data.parse_twse_date("115/13/45"))

    def test_none_input_returns_none(self):
        self.assertIsNone(fetch_data.parse_twse_date(None))

    def test_empty_string_returns_none(self):
        self.assertIsNone(fetch_data.parse_twse_date(""))

    def test_1911_boundary_rule_applies_roc_offset(self):
        # Any year below 1911 is treated as an ROC year and gets +1911, per
        # the function's documented rule (TWSE never serves pre-1911 data).
        self.assertEqual(fetch_data.parse_twse_date("1910/01/01"), "3821-01-01")
        # Year 1911 itself is on the Gregorian side of the boundary (not < 1911).
        self.assertEqual(fetch_data.parse_twse_date("1911/01/01"), "1911-01-01")


# --------------------------------------------------------------------------
# month_range
# --------------------------------------------------------------------------

class TestMonthRange(NetworkGuardedTestCase):

    def test_single_month_when_start_equals_end(self):
        self.assertEqual(fetch_data.month_range("2024-03", "2024-03"), ["202403"])

    def test_within_a_single_year(self):
        self.assertEqual(
            fetch_data.month_range("2024-01", "2024-04"),
            ["202401", "202402", "202403", "202404"],
        )

    def test_spans_a_year_boundary(self):
        self.assertEqual(
            fetch_data.month_range("2024-11", "2025-02"),
            ["202411", "202412", "202501", "202502"],
        )

    def test_spans_multiple_years(self):
        result = fetch_data.month_range("2023-11", "2025-02")
        self.assertEqual(result[0], "202311")
        self.assertEqual(result[-1], "202502")
        self.assertEqual(len(result), 16)
        # Every entry must be well-formed YYYYMM and strictly increasing.
        self.assertEqual(result, sorted(result))
        self.assertTrue(all(len(k) == 6 and k.isdigit() for k in result))


# --------------------------------------------------------------------------
# rows_of
# --------------------------------------------------------------------------

class TestRowsOf(NetworkGuardedTestCase):

    def test_flat_data_payload(self):
        payload = {"stat": "OK", "data": [["a", "1"], ["b", "2"]]}
        self.assertEqual(fetch_data.rows_of(payload), [["a", "1"], ["b", "2"]])

    def test_nested_tables_payload(self):
        payload = {"stat": "OK", "tables": [{"data": [["x", "1"]]}]}
        self.assertEqual(fetch_data.rows_of(payload), [["x", "1"]])

    def test_nested_tables_skips_empty_tables(self):
        # MI_MARGN sometimes returns a second, empty table alongside the real one.
        payload = {"stat": "OK", "tables": [{}, {"data": [["y", "2"]]}]}
        self.assertEqual(fetch_data.rows_of(payload), [["y", "2"]])

    def test_empty_marker_returns_empty_list(self):
        self.assertEqual(fetch_data.rows_of({"stat": "", "_empty": True}), [])

    def test_none_payload_returns_empty_list(self):
        self.assertEqual(fetch_data.rows_of(None), [])

    def test_empty_dict_returns_empty_list(self):
        self.assertEqual(fetch_data.rows_of({}), [])


# --------------------------------------------------------------------------
# is_stale
# --------------------------------------------------------------------------

class TestIsStale(NetworkGuardedTestCase):
    """Keys are built relative to date.today() so this suite does not rot."""

    def test_current_month_key_is_stale(self):
        today = date.today()
        key = f"{today.year:04d}{today.month:02d}"
        self.assertTrue(fetch_data.is_stale(key, {"stat": "OK", "data": []}))

    def test_past_month_key_is_not_stale(self):
        today = date.today()
        last_day_of_prev_month = date(today.year, today.month, 1) - timedelta(days=1)
        key = f"{last_day_of_prev_month.year:04d}{last_day_of_prev_month.month:02d}"
        self.assertFalse(fetch_data.is_stale(key, {"stat": "OK", "data": []}))

    def test_empty_marker_within_recheck_window_is_stale(self):
        today = date.today()
        recent_day = today - timedelta(days=fetch_data.EMPTY_RECHECK_DAYS)
        key = recent_day.strftime("%Y%m%d")
        self.assertTrue(fetch_data.is_stale(key, {"_empty": True}))

    def test_empty_marker_today_is_stale(self):
        key = date.today().strftime("%Y%m%d")
        self.assertTrue(fetch_data.is_stale(key, {"_empty": True}))

    def test_empty_marker_older_than_recheck_window_is_not_stale(self):
        today = date.today()
        old_day = today - timedelta(days=fetch_data.EMPTY_RECHECK_DAYS + 1)
        key = old_day.strftime("%Y%m%d")
        self.assertFalse(fetch_data.is_stale(key, {"_empty": True}))

    def test_non_empty_daily_payload_is_never_stale(self):
        # Even a same-day payload is not stale as long as it is not an _empty
        # marker - only monthly keys and _empty daily markers can be stale.
        key = date.today().strftime("%Y%m%d")
        payload = {"stat": "OK", "data": [["row"]]}
        self.assertFalse(fetch_data.is_stale(key, payload))

    def test_empty_marker_on_detail_key_is_stale_while_ok_is_permanent(self):
        # Per-event detail keys (e.g. TWT49U_DETAIL) retry transient _empty
        # responses instead of freezing them permanently, while OK results stick.
        self.assertTrue(fetch_data.is_stale("5706_20240705", {"stat": "系統忙碌中", "_empty": True}))
        self.assertFalse(fetch_data.is_stale("5706_20240705", {"stat": "OK", "free": 0.0}))


# --------------------------------------------------------------------------
# fetch_index_month / fetch_turnover_month
#
# Shape and row-count assertions run against a CLOSED month. Pointing them at
# the current month made them rot daily: the monthly cache legitimately gains a
# row after every session, so a hard-coded count passes on the day it is written
# and fails the next. Value spot-checks below stay pinned to their own dates,
# which never move.
# --------------------------------------------------------------------------

CLOSED_MONTH = "202606"          # June 2026: 21 sessions, will never change
CLOSED_MONTH_DAYS = 21

class TestFetchIndexMonth(NetworkGuardedTestCase):

    def test_parses_cached_month_into_iso_keyed_dict(self):
        result = fetch_data.fetch_index_month(CLOSED_MONTH, rebuild_only=True)
        self.assertIsInstance(result, dict)
        self.assertEqual(len(result), CLOSED_MONTH_DAYS)
        for k in result:
            # ISO date format, YYYY-MM-DD
            self.assertRegex(k, r"^\d{4}-\d{2}-\d{2}$")
        for row in result.values():
            self.assertEqual(set(row.keys()), {"open", "high", "low", "close"})

    def test_known_close_value(self):
        result = fetch_data.fetch_index_month("202607", rebuild_only=True)
        self.assertAlmostEqual(result["2026-07-17"]["close"], 42671.27)

    def test_missing_cache_returns_empty_dict_not_exception(self):
        result = fetch_data.fetch_index_month("199001", rebuild_only=True)
        self.assertEqual(result, {})


class TestFetchTurnoverMonth(NetworkGuardedTestCase):

    def test_parses_cached_month_into_iso_keyed_dict(self):
        result = fetch_data.fetch_turnover_month(CLOSED_MONTH, rebuild_only=True)
        self.assertIsInstance(result, dict)
        self.assertEqual(len(result), CLOSED_MONTH_DAYS)
        for k in result:
            self.assertRegex(k, r"^\d{4}-\d{2}-\d{2}$")
        for row in result.values():
            self.assertEqual(set(row.keys()), {"turnoverYi", "closeCheck"})

    def test_yuan_to_yi_conversion(self):
        # Raw turnover value for 2026-07-01 is 1,367,817,795,171 (NT dollars).
        # yuan -> yi (NT$100M) is a division by 1e8.
        result = fetch_data.fetch_turnover_month("202607", rebuild_only=True)
        self.assertAlmostEqual(result["2026-07-01"]["turnoverYi"], 13678.18)

    def test_close_check_cross_references_ohlc_close(self):
        result = fetch_data.fetch_turnover_month("202607", rebuild_only=True)
        self.assertAlmostEqual(result["2026-07-01"]["closeCheck"], 47018.99)

    def test_missing_cache_returns_empty_dict_not_exception(self):
        result = fetch_data.fetch_turnover_month("199001", rebuild_only=True)
        self.assertEqual(result, {})


# --------------------------------------------------------------------------
# desk_of / fetch_institutions_day  (real cache fixtures: data/raw/BFI82U/*.json)
# --------------------------------------------------------------------------

class TestDeskOf(unittest.TestCase):
    """Row-label classification. The overlap between the two tokens is the
    whole point: 外資自營商 is foreign money, not a domestic dealer desk."""

    def test_foreign_rows(self):
        self.assertEqual(fetch_data.desk_of("外資及陸資(不含外資自營商)"), "foreign")
        self.assertEqual(fetch_data.desk_of("外資自營商"), "foreign")

    def test_foreign_dealer_is_not_counted_as_dealer(self):
        # Contains BOTH 外資 and 自營商; must land in exactly one bucket.
        self.assertNotEqual(fetch_data.desk_of("外資自營商"), "dealer")

    def test_domestic_desks(self):
        self.assertEqual(fetch_data.desk_of("自營商(自行買賣)"), "dealer")
        self.assertEqual(fetch_data.desk_of("自營商(避險)"), "dealer")
        self.assertEqual(fetch_data.desk_of("投信"), "trust")

    def test_total_row_is_excluded(self):
        self.assertIsNone(fetch_data.desk_of("合計"))


class TestFetchInstitutionsDay(NetworkGuardedTestCase):

    def test_known_values_20260729(self):
        result = fetch_data.fetch_institutions_day("20260729", rebuild_only=True)
        self.assertIsInstance(result, dict)
        self.assertEqual(set(result), {"foreignNetYi", "trustNetYi", "dealerNetYi"})
        self.assertAlmostEqual(result["foreignNetYi"], -222.52)

    def test_known_foreign_net_value_20260717(self):
        result = fetch_data.fetch_institutions_day("20260717", rebuild_only=True)
        self.assertAlmostEqual(result["foreignNetYi"], -1883.15)

    def test_sums_all_rows_containing_foreign_token(self):
        # 2026-07-29 has two rows containing the 外資 token:
        #   外資及陸資(不含外資自營商) -22,251,858,551
        #   外資自營商                            0
        # The market convention sums them; total / 1e8 rounded to 2dp.
        result = fetch_data.fetch_institutions_day("20260729", rebuild_only=True)
        expected = round((-22_251_858_551 + 0) / 1e8, 2)
        self.assertAlmostEqual(result["foreignNetYi"], expected)

    def test_sums_both_dealer_desks(self):
        # 2026-07-30: 自營商(自行買賣) -504,368,492 + 自營商(避險) -14,722,165,301
        result = fetch_data.fetch_institutions_day("20260730", rebuild_only=True)
        expected = round((-504_368_492 + -14_722_165_301) / 1e8, 2)
        self.assertAlmostEqual(result["dealerNetYi"], expected)

    def test_trust_is_independent_of_foreign(self):
        # 2026-07-30 is the case that motivates the feature: foreign sold hard
        # while trusts bought. Opposite signs, so the two cannot be conflated.
        result = fetch_data.fetch_institutions_day("20260730", rebuild_only=True)
        self.assertLess(result["foreignNetYi"], 0)
        self.assertGreater(result["trustNetYi"], 0)

    def test_missing_cache_returns_none_not_exception(self):
        result = fetch_data.fetch_institutions_day("19900101", rebuild_only=True)
        self.assertIsNone(result)


# --------------------------------------------------------------------------
# fetch_margin_day  (real cache fixtures: data/raw/MI_MARGN/*.json)
# --------------------------------------------------------------------------

class TestFetchMarginDay(NetworkGuardedTestCase):

    def test_known_margin_balance_20260729(self):
        result = fetch_data.fetch_margin_day("20260729", rebuild_only=True)
        self.assertIsInstance(result, dict)
        self.assertEqual(set(result.keys()), {"marginBalanceYi"})
        self.assertAlmostEqual(result["marginBalanceYi"], 5070.11)

    def test_known_margin_balance_20260717(self):
        result = fetch_data.fetch_margin_day("20260717", rebuild_only=True)
        self.assertAlmostEqual(result["marginBalanceYi"], 5879.63)

    def test_thousand_to_yi_conversion(self):
        # Raw 今日餘額 for 20260729 is 507,011,173 (NT$ thousands, 仟元).
        # 仟元 -> 億元 is a division by 1e5.
        result = fetch_data.fetch_margin_day("20260729", rebuild_only=True)
        expected = round(507_011_173 / 1e5, 2)
        self.assertAlmostEqual(result["marginBalanceYi"], expected)
        self.assertEqual(expected, 5070.11)

    def test_short_balance_is_not_carried_into_the_output(self):
        # The raw response has a 融券 row; nothing downstream reads it, so the
        # parser must not smuggle it into the merged series.
        result = fetch_data.fetch_margin_day("20260717", rebuild_only=True)
        self.assertNotIn("shortBalanceUnits", result)

    def test_missing_cache_returns_none_not_exception(self):
        result = fetch_data.fetch_margin_day("19900101", rebuild_only=True)
        self.assertIsNone(result)


# --------------------------------------------------------------------------
# Market margin maintenance ratio  (real cache fixtures: data/raw/MI_MARGN_ALL,
# data/raw/MI_INDEX - the whole-market tables fetch_stocks.py caches)
# --------------------------------------------------------------------------

class TestMarginRatio(NetworkGuardedTestCase):

    def _market(self, days):
        bal = {d: fetch_data.fetch_margin_day(d.replace("-", ""), rebuild_only=True)["marginBalanceYi"]
               for d in days}
        return fetch_data.margin_market_by_day(days, bal, rebuild_only=True), bal

    def test_ratio_on_the_2024_08_05_crash_day(self):
        # Widely reported at about 148% the day the TAIEX fell 8.4%.
        mkt, bal = self._market(["2024-08-02", "2024-08-05"])
        ratio = fetch_data.margin_ratio(mkt["2024-08-05"]["collateralYi"], bal["2024-08-05"])
        self.assertGreater(ratio, 145)
        self.assertLess(ratio, 151)

    def test_ex_etf_fields_start_consistent_with_the_total(self):
        # Day one starts every stock at the market's own ratio, so excluding
        # ETFs cannot move it yet; the ETF loan is a small, positive slice.
        mkt, bal = self._market(["2022-01-03"])
        f = fetch_data.margin_fields(mkt["2022-01-03"], bal["2022-01-03"])
        self.assertAlmostEqual(f["marginRatioExEtf"], f["marginRatio"], places=1)
        self.assertGreater(f["marginBalanceExEtfYi"], bal["2022-01-03"] * 0.9)
        self.assertLess(f["marginBalanceExEtfYi"], bal["2022-01-03"])

    def test_days_before_the_series_start_are_absent(self):
        # Gate on the constant, not on what the cache happens to hold: 2021-12-30
        # is cached, so only the start date can keep it out.
        with patch.object(fetch_data, "MARGIN_RATIO_START", "2021-12-31"):
            mkt, _ = self._market(["2021-12-30"])
        self.assertEqual(mkt, {})

    def test_missing_side_gives_none_not_zero(self):
        self.assertIsNone(fetch_data.margin_ratio(None, 3000))
        self.assertIsNone(fetch_data.margin_ratio(4500, None))
        self.assertIsNone(fetch_data.margin_ratio(4500, 0))
        self.assertEqual(fetch_data.margin_ratio(4500, 3000), 150.0)
        self.assertIsNone(fetch_data.margin_fields(None, 3000)["marginRatioExEtf"])


class TestMarginBook(unittest.TestCase):

    def test_new_borrowing_is_at_the_day_price_times_the_rate(self):
        b = fetch_data.MarginBook(0.6)
        b.step("X", 0, 10, 100.0)                    # 10 lots bought at 100
        self.assertAlmostEqual(b.loan["X"], 10 * 1000 * 100 * 0.6)
        self.assertAlmostEqual(b.ratio("X"), 166.67, places=2)   # at cost: 1 / 0.6
        b.step("X", 10, 10, 78.0)                    # price falls 22%
        self.assertAlmostEqual(b.ratio("X"), 130.0, places=2)

    def test_repayment_keeps_the_average_cost(self):
        b = fetch_data.MarginBook(0.6)
        b.step("X", 0, 10, 100.0)
        b.step("X", 10, 20, 200.0)                   # avg loan per lot now 90k
        b.step("X", 20, 10, 150.0)                   # half repaid
        self.assertAlmostEqual(b.loan["X"], 10 * 90_000)

    def test_a_guessed_start_is_withheld_for_the_warmup_and_until_half_repaid(self):
        b = fetch_data.MarginBook(0.6, warmup=3)
        b.step("X", 10, 4, 100.0)                    # most of the guess is repaid at once
        b.step("X", 4, 10, 100.0)
        for _ in range(2):
            self.assertIsNone(b.ratio("X"))          # still inside the warm-up
            b.step("X", 10, 10, 100.0)
        self.assertIsNotNone(b.ratio("X"))
        still = fetch_data.MarginBook(0.6, warmup=3)
        for _ in range(50):
            still.step("X", 10, 10, 100.0)           # no turnover: nothing but the guess
        self.assertIsNone(still.ratio("X"))

    def test_split_changes_lots_but_not_the_loan(self):
        b = fetch_data.MarginBook(0.6)
        b.step("X", 0, 10, 100.0)
        loan = b.loan["X"]
        b.step("X", 40, 40, 25.0)                    # 1:4 split: prev already 40
        self.assertAlmostEqual(b.loan["X"], loan)
        self.assertAlmostEqual(b.ratio("X"), 166.67, places=2)

    def test_closing_out_resets_to_exact(self):
        b = fetch_data.MarginBook(0.6, warmup=50)
        b.step("X", 10, 0, 100.0)
        b.step("X", 0, 5, 80.0)
        self.assertAlmostEqual(b.ratio("X"), 166.67, places=2)

    def test_etf_codes(self):
        self.assertTrue(fetch_data.is_etf("0050"))
        self.assertTrue(fetch_data.is_etf("00940"))
        self.assertFalse(fetch_data.is_etf("2330"))


# --------------------------------------------------------------------------
# TAIFEX futures open interest
# --------------------------------------------------------------------------

FUT_CSV = (
    "日期,商品名稱,身份別,多方交易口數,多方交易契約金額(千元),空方交易口數,空方交易契約金額(千元),"
    "多空交易口數淨額,多空交易契約金額淨額(千元),多方未平倉口數,多方未平倉契約金額(千元),"
    "空方未平倉口數,空方未平倉契約金額(千元),多空未平倉口數淨額,多空未平倉契約金額淨額(千元)\n"
    "2026/11/10,臺股期貨,自營商,6096,51578924,7092,60170152,-996,-8591228,4909,41892172,4824,41164131,85,728041\n"
    "2026/11/10,臺股期貨,投信,2986,25459249,20,170241,2966,25289008,101353,864463334,2834,24171753,98519,840291581\n"
    "2026/11/10,臺股期貨,外資及陸資,86285,727977694,88046,742662545,-1761,-14684851,9875,84238258,113348,966831234,-103473,-882592976\n"
    "2026/11/09,臺股期貨,外資,1,1,1,1,0,0,1,1,1,1,-99,0\n"
)


class TestFutures(NetworkGuardedTestCase):

    def setUp(self):
        super().setUp()
        p = patch.object(fetch_data.SESSION, "post", side_effect=_fail_on_network_call)
        p.start()
        self.addCleanup(p.stop)
        import tempfile
        self.tmp = tempfile.mkdtemp()
        p = patch.object(fetch_data, "RAW_DIR", self.tmp)
        p.start()
        self.addCleanup(p.stop)
        p = patch.object(fetch_data.time, "sleep", lambda *_: None)
        p.start()
        self.addCleanup(p.stop)

    def test_parses_net_open_interest_per_desk(self):
        out = fetch_data.parse_fut_csv(FUT_CSV)
        self.assertEqual(out["2026-11-10"], {"dealer": 85, "trust": 98519, "foreign": -103473})

    def test_older_foreign_label_is_recognised(self):
        self.assertEqual(fetch_data.parse_fut_csv(FUT_CSV)["2026-11-09"], {"foreign": -99})

    def test_unpublished_all_zero_day_is_dropped(self):
        # TAIFEX lists today with every desk at 0 before it publishes.
        csv = FUT_CSV + "".join(
            f"2026/11/11,臺股期貨,{desk},0,0,0,0,0,0,0,0,0,0,0,0\n"
            for desk in ("自營商", "投信", "外資及陸資"))
        out = fetch_data.parse_fut_csv(csv)
        self.assertNotIn("2026-11-11", out)
        self.assertIn("2026-11-10", out)

    def test_one_desk_at_zero_is_kept(self):
        csv = FUT_CSV.replace(",85,728041", ",0,0")
        self.assertEqual(fetch_data.parse_fut_csv(csv)["2026-11-10"]["dealer"], 0)

    def test_earliest_sits_inside_the_retention_window(self):
        self.assertEqual(fetch_data.taifex_earliest(date(2026, 11, 11)), date(2023, 11, 12))
        self.assertEqual(fetch_data.taifex_earliest(date(2028, 2, 29)), date(2025, 3, 1))

    def test_month_before_retention_issues_no_request(self):
        # The network guard would raise if this asked TAIFEX.
        self.assertEqual(fetch_data.fetch_futures_month("201701", today=date(2026, 11, 11)), {})

    def test_start_is_clamped_and_end_walks_back_over_unpublished_days(self):
        calls = []
        def fake(start, end):
            calls.append((start, end))
            return ("range", None) if end > date(2026, 11, 10) else ("ok", FUT_CSV)
        with patch.object(fetch_data, "_taifex_get", side_effect=fake):
            rows = fetch_data.fetch_futures_month("202611", today=date(2026, 11, 11))
        self.assertEqual(calls, [(date(2026, 11, 1), date(2026, 11, 11)),
                                 (date(2026, 11, 1), date(2026, 11, 10))])
        self.assertEqual(rows["2026-11-10"]["foreign"], -103473)
        with patch.object(fetch_data, "_taifex_get", side_effect=fake):
            fetch_data.fetch_futures_month("202311", today=date(2026, 11, 11))
        self.assertEqual(calls[-1][0], date(2023, 11, 12))

    def test_open_month_is_refetched_and_closed_month_is_not(self):
        with patch.object(fetch_data, "_taifex_get", return_value=("ok", FUT_CSV)) as g:
            fetch_data.fetch_futures_month("202611", today=date(2026, 11, 11))
            # Fetched during the month it covers: stale on the next run.
            fetch_data.fetch_futures_month("202611", today=date(2026, 11, 12))
            self.assertEqual(g.call_count, 2)
        # Rebuild mode reads the cache and never asks.
        self.assertIn("2026-11-10", fetch_data.fetch_futures_month("202611", rebuild_only=True))

    def test_unpublished_range_is_not_cached(self):
        with patch.object(fetch_data, "_taifex_get", return_value=("range", None)):
            self.assertEqual(fetch_data.fetch_futures_month("202611", today=date(2026, 11, 2)), {})
        self.assertFalse(os.path.exists(os.path.join(self.tmp, "TAIFEX_FUT", "202611.json")))

    def refused(self, day, foreign=-99484, status=403):
        """The CSV behind the browser check; the OpenAPI holding one session."""
        from unittest.mock import Mock
        post = Mock(status_code=status)
        post.raise_for_status.side_effect = fetch_data.requests.HTTPError("403", response=post)
        api = [{"Date": day, "ContractCode": code, "Item": desk, "OpenInterest(Net)": v}
               for code, k in (("臺股期貨", 1), ("小型臺指期貨", 7))
               for desk, v in (("自營商", str(-2671 * k)), ("投信", str(98617 * k)), ("外資及陸資", str(foreign * k)))]
        get = Mock(status_code=200, content=json.dumps(api, ensure_ascii=False).encode())
        return (patch.object(fetch_data.SESSION, "post", return_value=post),
                patch.object(fetch_data.SESSION, "get", return_value=get))

    def test_a_refused_download_takes_the_newest_session_from_the_openapi(self):
        # TAIFEX put a Cloudflare check on the download on 2026-12-25.
        with patch.object(fetch_data, "_taifex_get", return_value=("ok", FUT_CSV)):
            fetch_data.fetch_futures_month("202611", today=date(2026, 11, 10))
        post, get = self.refused("20261111")
        with post as p, get:
            rows = fetch_data.fetch_futures_month("202611", today=date(2026, 11, 11))
        self.assertEqual(p.call_count, 1)                # a 403 is not retried
        self.assertEqual(rows["2026-11-11"], {"dealer": -2671, "trust": 98617, "foreign": -99484})
        self.assertEqual(rows["2026-11-10"]["foreign"], -103473)
        self.assertEqual(fetch_data.fetch_futures_month("202611", rebuild_only=True), rows)

    def test_a_month_pieced_together_is_asked_for_again_after_it_ends(self):
        post, get = self.refused("20261130")
        with post, get:
            fetch_data.fetch_futures_month("202611", today=date(2026, 11, 30))
            fetch_data.fetch_futures_month("202611", today=date(2026, 12, 1))
        with patch.object(fetch_data, "_taifex_get", return_value=("ok", FUT_CSV)) as g:
            fetch_data.fetch_futures_month("202611", today=date(2026, 12, 2))
        self.assertEqual(g.call_count, 1)

    def test_the_openapi_day_never_lands_in_another_month_nor_unpublished(self):
        for day, today, foreign in (("20261130", date(2026, 12, 1), 5), ("20261201", date(2026, 12, 1), 0)):
            post, get = self.refused(day, foreign)
            with post, get as g:
                if not foreign:
                    g.return_value.content = re.sub(rb'"-?\d+"}', b'"0"}', g.return_value.content)
                self.assertEqual(fetch_data.fetch_futures_month("202612", today=today), {})
        post, get = self.refused("20261224")
        with post, get as g:                              # an old month does not ask for it
            self.assertEqual(fetch_data.fetch_futures_month("202608", today=date(2026, 12, 24)), {})
            self.assertEqual(g.call_count, 0)

    def test_both_sources_down_keeps_what_is_cached(self):
        with patch.object(fetch_data, "_taifex_get", return_value=("ok", FUT_CSV)):
            held = fetch_data.fetch_futures_month("202611", today=date(2026, 11, 10))
        post, get = self.refused("20261111")
        with post, get as g:
            g.side_effect = OSError("down")
            self.assertEqual(fetch_data.fetch_futures_month("202611", today=date(2026, 11, 11)), held)

    def test_no_sessions_is_cached_as_empty(self):
        with patch.object(fetch_data, "_taifex_get", return_value=("empty", None)):
            self.assertEqual(fetch_data.fetch_futures_month("202611", today=date(2026, 11, 1)), {})
        self.assertTrue(os.path.exists(os.path.join(self.tmp, "TAIFEX_FUT", "202611.json")))


class TestDealerSplit(NetworkGuardedTestCase):

    def test_known_dealer_prop_and_hedge_20260730(self):
        inst = fetch_data.fetch_institutions_day("20260730", rebuild_only=True)
        split = fetch_data.fetch_dealer_split_day("20260730", rebuild_only=True)
        self.assertEqual(set(split), {"dealerPropNetYi", "dealerHedgeNetYi"})
        self.assertAlmostEqual(split["dealerPropNetYi"], round(-504_368_492 / 1e8, 2))
        self.assertAlmostEqual(split["dealerHedgeNetYi"], round(-14_722_165_301 / 1e8, 2))
        self.assertLessEqual(
            abs((split["dealerPropNetYi"] + split["dealerHedgeNetYi"]) - inst["dealerNetYi"]),
            0.02,
        )

    def test_missing_cache_returns_none(self):
        self.assertIsNone(fetch_data.fetch_dealer_split_day("19900101", rebuild_only=True))


class TestMarginCredit(NetworkGuardedTestCase):

    def test_known_margin_and_short_lots_20211230(self):
        credit = fetch_data.fetch_margin_credit_day("20211230", rebuild_only=True)
        self.assertEqual(set(credit), {"marginLots", "shortBalanceLots", "shortChangeLots"})
        self.assertEqual(credit["marginLots"], 9412350)
        self.assertEqual(credit["shortBalanceLots"], 483893)
        self.assertEqual(credit["shortChangeLots"], 483893 - 532419)

    def test_missing_cache_returns_none(self):
        self.assertIsNone(fetch_data.fetch_margin_credit_day("19900101", rebuild_only=True))


class TestFuturesDetail(NetworkGuardedTestCase):

    def setUp(self):
        super().setUp()
        import tempfile
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(__import__("shutil").rmtree, self.tmp)
        p = patch.object(fetch_data, "RAW_DIR", self.tmp)
        p.start()
        self.addCleanup(p.stop)
        p2 = patch.object(fetch_data.time, "sleep", lambda *_: None)
        p2.start()
        self.addCleanup(p2.stop)

    def test_parses_all_institution_long_short_net_csv(self):
        detail = fetch_data.parse_fut_csv_detail(FUT_CSV)
        self.assertEqual(detail["2026-11-10"], {
            "dealerLong": 4909, "dealerShort": 4824,
            "trustLong": 101353, "trustShort": 2834,
            "foreignLong": 9875, "foreignShort": 113348,
        })

    def test_parses_openapi_detail_and_upgrades_v1_cache(self):
        cp = os.path.join(self.tmp, "TAIFEX_FUT", "202610.json")
        os.makedirs(os.path.dirname(cp), exist_ok=True)
        # v1 cache lacks _v and detail
        fetch_data.write_atomic(cp, json.dumps({
            "stat": "OK",
            "rows": {"2026-10-15": {"foreign": -1000, "trust": 500, "dealer": 200}},
            "_fetchedOn": "2026-11-01",
        }))
        # rebuild_only reads v1 cache without failing
        got_v1 = fetch_data.fetch_futures_detail_month("202610", rebuild_only=True)
        self.assertEqual(got_v1["2026-10-15"], {"foreign": -1000, "trust": 500, "dealer": 200})

        # upgrade_cache=True upgrades v1 -> v2
        with patch.object(fetch_data, "_taifex_get", return_value=("ok", FUT_CSV)):
            got_v2 = fetch_data.fetch_futures_detail_month(
                "202611", today=date(2026, 12, 1), upgrade_cache=True)
        self.assertEqual(got_v2["2026-11-10"]["trustLong"], 101353)
        self.assertEqual(got_v2["2026-11-10"]["dealerShort"], 4824)
        self.assertEqual(fetch_data.read_cache(cp.replace("202610", "202611"))["_v"], 2)

        # OpenAPI records with Long/Short
        api = [
            {"Date": "20261112", "ContractCode": "臺股期貨", "Item": "外資及陸資",
             "OpenInterest(Long)": "12000", "OpenInterest(Short)": "90000", "OpenInterest(Net)": "-78000"},
            {"Date": "20261112", "ContractCode": "臺股期貨", "Item": "投信",
             "OpenInterest(Long)": "50000", "OpenInterest(Short)": "2000", "OpenInterest(Net)": "48000"},
        ]
        self.assertEqual(fetch_data.parse_fut_api_detail(api), {
            "2026-11-12": {"foreignLong": 12000, "foreignShort": 90000,
                           "trustLong": 50000, "trustShort": 2000}
        })


class TestBreadthAndMerge(NetworkGuardedTestCase):

    def test_breadth_and_exact_tick_limits_exclude_etfs(self):
        prev = {"2330": 100.0, "2317": 50.0, "2454": 100.0, "3008": 200.0, "0050": 100.0}
        twse = {
            "2330": [105, 110.0, 104, 110.0, 1000],     # exact limit-up (+10%)
            "2317": [48, 49, 45.0, 45.0, 1000],          # exact limit-down (-10%)
            "2454": [100, 101, 99, 100.0, 500],          # flat
            "0050": [110, 110, 110, 110.0, 9999],        # ETF: excluded
        }
        tpex = {
            "3008": [202, 206, 200, 204.0, 200],         # +2%
        }
        br = fetch_data.compute_breadth_day(twse, tpex, prev)
        self.assertEqual(br["advancing"], 2)
        self.assertEqual(br["declining"], 1)
        self.assertEqual(br["flat"], 1)
        self.assertEqual(br["limitUp"], 1)
        self.assertEqual(br["limitDown"], 1)
        # Sorted returns: [-10.0, 0.0, 2.0, 10.0] -> median 1.0
        self.assertAlmostEqual(br["medianChgPct"], 1.0)

        no_prev = fetch_data.compute_breadth_day(twse, tpex, {})
        self.assertTrue(all(v is None for v in no_prev.values()))

    def test_tpex_inst_flows(self):
        inst = {"6488": [-1000, 200, -100], "5347": [5000, 0, 50]}
        split = {"6488": [-60, -40], "5347": [30, 20]}
        quotes = {"6488": [900, 910, 890, 900.0, 100], "5347": [100, 102, 99, 100.0, 200]}
        got = fetch_data.compute_tpex_inst_flows(inst, quotes, split)
        self.assertAlmostEqual(got["tpexForeignNetYi"], round((-1000 * 900 + 5000 * 100) / 1e8, 2))
        self.assertAlmostEqual(got["tpexTrustNetYi"], round((200 * 900) / 1e8, 2))
        self.assertAlmostEqual(got["tpexDealerNetYi"], round((-100 * 900 + 50 * 100) / 1e8, 2))
        self.assertAlmostEqual(got["tpexDealerPropNetYi"], round((-60 * 900 + 30 * 100) / 1e8, 2))
        self.assertAlmostEqual(got["tpexDealerHedgeNetYi"], round((-40 * 900 + 20 * 100) / 1e8, 2))

    def test_merge_with_existing_normalizes_uniform_keys(self):
        import tempfile
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "taiex.json")
            with open(p, "w", encoding="utf-8") as f:
                json.dump([{"date": "2024-01-02", "close": 18000.0}], f)
            merged, carried = fetch_data.merge_with_existing(p, [
                {"date": "2024-01-03", "close": 18100.0, "tpexClose": 230.5, "advancing": 500},
            ])
        self.assertEqual(carried, 1)
        self.assertEqual(list(merged[0].keys()), list(merged[1].keys()))
        self.assertIsNone(merged[0]["tpexClose"])
        self.assertIsNone(merged[0]["advancing"])
        self.assertEqual(merged[1]["tpexClose"], 230.5)

    def test_breadth_refs_and_halt_gap_skip(self):
        # M4: published ref overrides prev_close (e.g. ex-dividend day); M3: gap session skipped
        twse = {
            "2330": [100, 102, 99, 101.0, 1000],     # ex-div ref 100.0 -> +1% (even though prev_close was 105)
            "2317": [50, 50, 50, 50.0, 1000],        # halted on session 1 (p_idx=0 != 2-1=1) -> skipped
        }
        prev = {"2330": (1, 105.0), "2317": (0, 55.0)}
        br = fetch_data.compute_breadth_day(
            twse, {}, prev, refs={"2330": 100.0}, session_idx=2)
        self.assertEqual((br["advancing"], br["declining"], br["flat"]), (1, 0, 0))
        self.assertAlmostEqual(br["medianChgPct"], 1.0)

    def test_min_version_daily_empty_guard_and_empty_exemption(self):
        import tempfile
        from unittest.mock import MagicMock
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data, "RAW_DIR", tmp), \
             patch.object(fetch_data.time, "sleep", lambda *_: None):
            # L1: old _empty daily cache is NOT refetched even with min_version=2
            cp_empty = fetch_data._cache_path("T86", "20200101")
            fetch_data.write_atomic(cp_empty, json.dumps({"stat": "OK", "_empty": True}))
            with patch.object(fetch_data.SESSION, "get") as g:
                res = fetch_data.fetch("T86", "fund/T86", {}, "20200101", min_version=2)
            self.assertTrue(res["_empty"])
            self.assertEqual(g.call_count, 0)

            # H2: populated v1 daily cache is NOT wiped by empty reply during min_version=2 upgrade
            cp_v1 = fetch_data._cache_path("T86", "20240102")
            orig = {"stat": "OK", "rows": {"2330": [100, 20, 10]}}
            fetch_data.write_atomic(cp_v1, json.dumps(orig))
            no_data = {"stat": "很抱歉，沒有符合條件的資料!"}
            resp = MagicMock(status_code=200, text=json.dumps(no_data), json=lambda: no_data)
            out = {}
            with patch.object(fetch_data.SESSION, "get", return_value=resp):
                got = fetch_data.fetch("T86", "fund/T86", {}, "20240102", min_version=2, outcome=out)
            self.assertEqual(got, orig)
            self.assertEqual(out["status"], "fail")
            self.assertEqual(fetch_data.read_cache(cp_v1), orig)

    def test_taifex_retention_merge_preserves_earlier_days(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp, \
             patch.object(fetch_data, "RAW_DIR", tmp), \
             patch.object(fetch_data.time, "sleep", lambda *_: None):
            cp = fetch_data._cache_path(fetch_data.TAIFEX_ENDPOINT, "202611")
            fetch_data.write_atomic(cp, json.dumps({
                "stat": "OK",
                "rows": {"2026-11-02": {"foreign": -50000, "trust": 1000, "dealer": 500}},
                "_fetchedOn": "2026-11-15",
            }))
            with patch.object(fetch_data, "_taifex_get", return_value=("ok", FUT_CSV)):
                got = fetch_data.fetch_futures_detail_month(
                    "202611", today=date(2026, 12, 1), upgrade_cache=True)
            self.assertIn("2026-11-02", got)
            self.assertIn("2026-11-10", got)
            self.assertEqual(got["2026-11-10"]["foreignLong"], 9875)

    def test_start_breadth_and_partial_market_none(self):
        import contextlib
        import tempfile
        import exchange_tables as tables
        with tempfile.TemporaryDirectory() as tmp, contextlib.ExitStack() as stack:
            out_json = os.path.join(tmp, "taiex-daily.json")
            with open(out_json, "w", encoding="utf-8") as f:
                json.dump([{"date": "2026-07-01", "close": 20000.0, "advancing": 700,
                            "declining": 200, "flat": 50, "limitUp": 10, "limitDown": 2,
                            "medianChgPct": 1.2}], f)
            idx_map = {
                "202607": {"2026-07-01": {"open": 20000, "high": 20100, "low": 19900, "close": 20050},
                           "2026-07-02": {"open": 20050, "high": 20200, "low": 20000, "close": 20150}},
            }
            tw_q = {"20260701": {"2330": [100, 102, 99, 101.0, 1000]},
                    "20260702": {"2330": [101, 103, 100, 102.0, 1000]}}
            tp_d = {
                "20260701": {"quotes": {"6488": [500, 510, 495, 505.0, 200]}, "names": {}, "refs": {},
                             "inst": {}, "dealerSplit": {}, "margin": {}, "credit": {}, "marketMarginYi": None},
                "20260702": {"quotes": {}, "names": {}, "refs": {},
                             "inst": {}, "dealerSplit": {}, "margin": {}, "credit": {}, "marketMarginYi": None},
            }
            for cm in (
                patch.object(fetch_data, "RAW_DIR", tmp),
                patch.object(fetch_data, "DATA_DIR", tmp),
                patch("sys.stdout"),
                patch("sys.stderr"),
                patch.object(fetch_data, "fetch_index_month", side_effect=lambda ym, *a, **k: idx_map.get(ym, {})),
                patch.object(fetch_data, "fetch_turnover_month", return_value={}),
                patch.object(fetch_data, "fetch_institutions_day", return_value=None),
                patch.object(fetch_data, "fetch_dealer_split_day", return_value=None),
                patch.object(fetch_data, "fetch_margin_day", return_value=None),
                patch.object(fetch_data, "fetch_margin_credit_day", return_value=None),
                patch.object(fetch_data, "margin_market_by_day", return_value={}),
                patch.object(fetch_data, "fetch_futures_detail_month", return_value={}),
                patch.object(tables, "fetch_tpex_index_month", return_value={}),
                patch.object(tables, "fetch_tpex_index_ohlc", return_value={}),
                patch.object(tables, "fetch_quotes_detail_day", side_effect=lambda ymd, *a, **k: (tw_q.get(ymd, {}), {}, {}, set())),
                patch.object(tables, "fetch_tpex_detail_day", side_effect=lambda ymd, *a, **k: tp_d[ymd]),
                patch.object(tables, "fetch_twse_sbl_day", return_value={"2330": [10, 100, 500]}),
                patch.object(tables, "fetch_tpex_sbl_day", side_effect=lambda ymd, *a, **k: {} if ymd == "20260701" else {"6488": [5, 50, 200]}),
                patch.object(tables, "fetch_daytrade_day", return_value=({}, None, None)),
                patch.object(sys, "argv", ["fetch_data.py", "--rebuild", "--start", "2026-07", "--end", "2026-07"]),
            ):
                stack.enter_context(cm)
            fetch_data.main()
            merged = json.load(open(out_json, encoding="utf-8"))
        # M1: 2026-07-01 preserved its stored breadth when no prior session cache existed
        self.assertEqual(merged[0]["advancing"], 700)
        # M2: 2026-07-01 missing TPEx SBL -> sblShortBalanceLots is None
        self.assertIsNone(merged[0]["sblShortBalanceLots"])
        # M2: 2026-07-02 missing TPEx quotes -> breadth is None, both SBL present -> 150
        self.assertIsNone(merged[1]["advancing"])
        self.assertEqual(merged[1]["sblShortBalanceLots"], 150)


if __name__ == "__main__":
    unittest.main()
