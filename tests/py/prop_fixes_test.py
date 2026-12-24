#!/usr/bin/env python3
"""
Every bug fixed in the Python pipeline, as a property over random inputs
instead of the one input it was found on. Each test names its commit;
tests/INVARIANTS.md has the whole list, the JavaScript ones included.

Offline: SESSION.get is stubbed wherever a fetch is exercised, and every cache
lives in a temp directory. Examples are derived from the test, not from the
clock, so a red run means the code changed. HYPOTHESIS_PROFILE=explore looks
for new counterexamples with fresh random inputs.

Run with:  .venv/bin/python tests/py/prop_fixes_test.py   (needs hypothesis)
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import contextmanager, redirect_stderr, redirect_stdout
from datetime import date, timedelta
from io import StringIO
from unittest.mock import patch

from hypothesis import HealthCheck, assume, given, settings
from hypothesis import strategies as st

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "pipeline"))

import exchange_tables as tables  # noqa: E402
import fetch_announcements as mops  # noqa: E402
import fetch_data as fd  # noqa: E402
import fetch_stocks as fs  # noqa: E402
import stock_files as files  # noqa: E402
import stock_pages as pages  # noqa: E402

COMMON = {"deadline": None, "suppress_health_check": list(HealthCheck), "database": None}
settings.register_profile("ci", derandomize=True, max_examples=200, **COMMON)
settings.register_profile("explore", max_examples=3000, **COMMON)
settings.load_profile(os.environ.get("HYPOTHESIS_PROFILE", "ci"))

DAY0 = date(2024, 1, 1)
iso = lambda n: (DAY0 + timedelta(days=n)).isoformat()  # noqa: E731
days = st.dates(date(2015, 1, 1), date(2027, 12, 31))
lots = st.integers(0, 10 ** 6)
cents = lambda lo, hi: st.integers(lo, hi).map(lambda x: x / 100)  # noqa: E731


class Resp:
    status_code = 200

    def __init__(self, payload):
        self.payload, self.text = payload, json.dumps(payload)

    def raise_for_status(self):
        pass

    def json(self):
        return self.payload


@contextmanager
def cache(today=None):
    """A private RAW_DIR, no sleeping, no network, no chatter; `today` pins the clock."""
    class Clock(date):
        @classmethod
        def today(cls):
            return today or date.today()

    with tempfile.TemporaryDirectory() as d, patch.object(fd, "RAW_DIR", d), \
            patch.object(fd.time, "sleep", lambda *_: None), patch.object(fd, "date", Clock), \
            patch.object(fd.SESSION, "get", side_effect=AssertionError("network")) as get, \
            redirect_stderr(StringIO()), redirect_stdout(StringIO()):
        yield d, get


class MarketData(unittest.TestCase):
    rows = st.dictionaries(st.integers(0, 30).map(iso), st.integers(), max_size=12).map(
        lambda m: [{"date": d, "v": v} for d, v in sorted(m.items())])

    @given(rows, rows)
    def test_dbf00b0_partial_fetch_never_shrinks_the_series(self, prior, fetched):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "x.json")
            with open(p, "w") as f:
                json.dump(prior, f)
            merged, carried = fd.merge_with_existing(p, fetched)
        want = {r["date"]: r for r in prior} | {r["date"]: r for r in fetched}
        self.assertEqual(merged, [want[k] for k in sorted(want)])
        self.assertEqual(carried, len(want) - len(fetched))

    @given(st.permutations(["自營商(自行買賣)", "自營商(避險)", "投信", "外資及陸資(不含外資自營商)", "外資自營商", "合計"]),
           st.lists(st.integers(-10 ** 11, 10 ** 11), min_size=5, max_size=5))
    def test_a1711ad_each_desk_row_counted_once(self, order, nets):
        net = dict(zip(["自營商(自行買賣)", "自營商(避險)", "投信", "外資及陸資(不含外資自營商)", "外資自營商"], nets))
        net["合計"] = sum(nets)
        with patch.object(fd, "fetch", return_value={"data": [[k, "0", "0", f"{net[k]:,}"] for k in order]}):
            got = fd.fetch_institutions_day("20260102")
        self.assertEqual(got, {"dealerNetYi": round((nets[0] + nets[1]) / 1e8, 2), "trustNetYi": round(nets[2] / 1e8, 2),
                               "foreignNetYi": round((nets[3] + nets[4]) / 1e8, 2)})

    @given(days, days)
    def test_ecbd4ce_a_month_is_final_only_if_fetched_after_it_ended(self, fetched, today):
        assume(fetched <= today)
        for ym in {fetched.strftime("%Y%m"), (fetched.replace(day=1) - timedelta(days=1)).strftime("%Y%m")}:
            with cache(today):
                stale = fd.is_stale(ym, {"stat": "OK", "_fetchedOn": fetched.isoformat()})
            self.assertEqual(stale, fetched.strftime("%Y%m") == ym)

    @given(st.sampled_from([{"stat": "很抱歉"}, {"stat": ""}, {"stat": "OK", "rows": {}}]), days)
    def test_2b5ed9b_a_glitch_never_replaces_a_populated_month(self, glitch, today):
        ym = today.strftime("%Y%m")
        kept = {"stat": "OK", "rows": {"a": 1}, "_fetchedOn": today.isoformat()}
        with cache(today) as (d, get):
            fd.write_atomic(fd._cache_path("X", ym), json.dumps(kept))
            get.side_effect, get.return_value = None, Resp(glitch)
            self.assertEqual(fd.fetch("X", "x", {}, ym, slim=lambda p: tables._slim_result(p.get("rows"))), kept)
            self.assertEqual(get.call_count, 1)
            self.assertEqual(fd.read_cache(fd._cache_path("X", ym)), kept)

    @given(st.from_regex(r"[1-9][0-9]{3}_20[0-9]{6}", fullmatch=True), st.booleans(), days)
    def test_afff036_an_empty_event_detail_is_asked_again_an_answer_never(self, key, empty, today):
        with cache(today):
            self.assertEqual(fd.is_stale(key, {"stat": "OK", "_empty": True} if empty else {"stat": "OK", "free": 50}), empty)

    @given(st.dictionaries(st.integers(1, 28), st.tuples(*[st.integers(-9, 9)] * 3), max_size=10))
    def test_6b454d5_only_a_day_with_every_desk_at_zero_is_unpublished(self, book):
        head = ",".join(["x"] * 15)
        lines = [head] + [",".join([f"2026/01/{d:02d}", "臺股期貨", desk] + ["0"] * 10 + [str(v), "0"])
                          for d, vs in book.items() for desk, v in zip(["外資及陸資", "投信", "自營商"], vs)]
        self.assertEqual(fd.parse_fut_csv("\n".join(lines)),
                         {f"2026-01-{d:02d}": dict(zip(["foreign", "trust", "dealer"], vs)) for d, vs in book.items() if any(vs)})

    @given(st.text(max_size=60), st.text(max_size=60), st.integers(0, 60))
    def test_ede2d3e_a_write_cut_short_leaves_the_old_file(self, old, new, at):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "x.json")
            fd.write_atomic(p, json.dumps(old))
            real = open

            def dying(path, *a, **k):
                f = real(path, *a, **k)
                write = f.write

                def cut(text):
                    write(text[:at])
                    raise KeyboardInterrupt
                f.write = cut
                return f
            with patch("builtins.open", dying), self.assertRaises(KeyboardInterrupt):
                fd.write_atomic(p, json.dumps(new))
            with real(p) as f:
                self.assertEqual(json.load(f), old)

    @given(st.dictionaries(st.text(max_size=5), st.integers(), min_size=1, max_size=5), st.data())
    def test_ede2d3e_a_truncated_cache_entry_is_dropped_not_fatal(self, payload, data):
        text = json.dumps(payload)
        cutoff = data.draw(st.integers(0, len(text) - 1))
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "x.json")
            with open(p, "w") as f:
                f.write(text[:cutoff])
            self.assertIsNone(fd.read_cache(p))
            self.assertFalse(os.path.exists(p))


class ExchangeTables(unittest.TestCase):
    # Columns counted off the two tables TPEx has served, not read from the code under test
    LAYOUTS = ((24, {"foreign": 10, "trust": 13, "dealer": 22, "total": 23}), (16, {"foreign": 4, "trust": 7, "dealer": 8, "total": 15}))

    def inst(self, width, cols, rows):
        fields = ["代號", "名稱"] + ["股數"] * (width - 3) + ["三大法人買賣超股數"]
        data = []
        for code, f, t, d, total in rows:
            r = [code, "x"] + ["0"] * (width - 2)
            for k, v in (("foreign", f), ("trust", t), ("dealer", d), ("total", total)):
                r[cols[k]] = f"{v:,}"
            data.append(r)
        return tables.slim_tpex_inst({"tables": [{"fields": fields, "data": data}]})

    @given(st.sampled_from(LAYOUTS), st.lists(st.tuples(*[st.integers(-10 ** 8, 10 ** 8)] * 3, st.integers(-5, 5)), max_size=8))
    def test_17cf00b_037cf8f_both_tpex_layouts_and_only_rows_that_add_up(self, layout, vals):
        width, cols = layout
        rows = [(str(1000 + i), f, t, d, f + t + d + off) for i, (f, t, d, off) in enumerate(vals)]
        want = {c: [f, t, d] for (c, f, t, d, _), v in zip(rows, vals) if abs(v[3]) <= 1}
        got = self.inst(width, cols, rows)
        self.assertEqual(got.get("rows") or {}, want)
        self.assertEqual(bool(got.get("_empty")), not want)          # nothing usable: "no data", asked again

    @given(st.integers(3, 40).filter(lambda w: w not in (16, 24)))
    def test_037cf8f_an_unknown_layout_is_no_data_not_a_guess(self, width):
        got = self.inst(width, {"foreign": 2, "trust": 2, "dealer": 2, "total": width - 1}, [("1", 0, 0, 0, 0)])
        self.assertEqual(got, {"stat": "OK", "_empty": True})

    @given(st.lists(st.tuples(st.sampled_from(["quotes", "pe", "alerts_notice"]), st.sampled_from(["ok", "fail", "cache"])), max_size=40))
    def test_9fb556f_a_family_goes_offline_on_three_failures_in_a_row_and_only_that_one(self, log):
        with patch.object(tables, "_tpex", {"failed_days": 0, "offline": False}), patch.object(tables, "_tpex_families", {}), \
                redirect_stderr(StringIO()):
            run, off = {}, set()
            for family, status in log:
                tables._record_tpex(status, family)
                if status != "cache":
                    run[family] = run.get(family, 0) + 1 if status == "fail" else 0
                if run.get(family, 0) >= 3:
                    off.add(family)
                for f in ("quotes", "pe", "alerts_notice"):
                    self.assertEqual(tables._tpex_offline(f), f in off)

    @given(st.integers(0, 8))
    def test_0b7e40e_missing_quotes_names_exactly_the_exchanges_without_a_table(self, mask):
        with cache():
            want = []
            for i, (ex, ep) in enumerate(tables.QUOTE_ENDPOINTS.items()):
                state = mask // 3 ** i % 3                       # never fetched, not published yet, there
                if state:
                    table = {"stat": "OK", "rows": {"1101": [1]}} if state == 2 else {"stat": "OK", "_empty": True}
                    fd.write_atomic(fd._cache_path(ep, "20260102"), json.dumps(table))
                if state != 2:
                    want.append(ex)
            self.assertEqual(tables.missing_quotes("20260102"), want)

    @given(cents(100, 10 ** 6), st.integers(0, 10 ** 4), st.sampled_from(["+", "-", "X", " "]))
    def test_34d8969_a_reference_price_never_comes_from_an_x_row(self, close, diff, sign):
        diff = diff / 100
        ref = close - diff if sign == "+" else close + diff
        got = tables.slim_reference({"tables": [{"fields": ["證券代號", "收盤價", "漲跌(+/-)", "漲跌價差"],
                                                 "data": [["6669", f"{close:,.2f}", f"<p>{sign}</p>", f"{diff:.2f}"]]}]})
        if sign == "X" or (sign == " " and diff):
            self.assertEqual(got, {"stat": "OK", "_empty": True})
        else:
            self.assertAlmostEqual(got["rows"]["6669"], close if sign == " " else ref, places=4)

    @given(st.integers(2, 4), st.booleans(), cents(5000, 10 ** 6), st.integers(-9, 10), st.booleans())
    def test_cf3aac5_34d8969_a_split_is_found_with_or_without_a_halt(self, n, reverse, before, move, halted):
        # From the reference price the opening auction moves within ±10%; -10% itself
        # is a known counterexample (prop_invariants_test.py).
        ref = before * n if reverse else before / n
        opening = ref * (1 + move / 100)
        day = 5 if halted else 1
        daily = [{"date": iso(0), "open": before, "close": before}, {"date": iso(day), "open": opening, "close": opening}]
        got = tables.infer_splits(daily, [iso(i) for i in range(day + 1)], reference=lambda d: ref)
        self.assertEqual(len(got), 1)
        self.assertEqual((got[0]["date"], got[0]["kind"]), (iso(day), "反分割" if reverse else "分割"))
        self.assertAlmostEqual(got[0]["ratio"], before / ref, places=5)

    @given(st.lists(st.integers(-10, 10), min_size=1, max_size=40))
    def test_cf3aac5_ordinary_sessions_are_never_a_split(self, moves):
        px, daily = 100.0, []
        for i, m in enumerate(moves):
            op = px * (1 + m / 100)
            daily.append({"date": iso(i), "open": op, "close": op})
            px = op
        self.assertEqual(tables.infer_splits(daily, []), [])

    @given(st.integers(1, 99), st.sampled_from(["每{}分鐘撮合一次", "約每 {} 分鐘", "以人工管制之撮合終端機執行撮合作業（約每{}分鐘撮合一次）", "每隔{}分鐘"]))
    def test_c524405_any_interval_reads_the_same_in_digits_and_in_chinese(self, n, text):
        cn = "一二三四五六七八九"
        tens, ones = divmod(n, 10)
        zh = ("" if tens < 2 else cn[tens - 1]) + ("十" if tens else "") + (cn[ones - 1] if ones else "")
        full = str(n).translate(str.maketrans("0123456789", "０１２３４５６７８９"))
        self.assertEqual([tables._parse_punish_interval(text.format(x)) for x in (n, zh, full)], [n] * 3)

    alert = st.tuples(st.sampled_from(["1101", "6488"]), st.integers(0, 3).map(iso), st.none() | st.integers(1, 9), st.sampled_from(["", "a", "b"]))

    @given(st.lists(alert, max_size=8), st.lists(alert, max_size=8))
    def test_2b5ed9b_same_day_notices_merge_without_losing_a_reason(self, tw, tp):
        with patch.object(fd, "fetch", side_effect=lambda ep, *a, **k: {"rows": [list(r) for r in {"TWSE_NOTICE": tw, "TPEX_NOTICE": tp}.get(ep, [])]}):
            notices, _ = tables.fetch_alerts(["202401"], rebuild_only=True)
        seen = {(c, r["date"]): r for c, rows in notices.items() for r in rows}
        self.assertEqual(set(seen), {(c, d) for c, d, _, _ in tw + tp})
        self.assertEqual(sum(map(len, notices.values())), len(seen))
        for (c, d), r in seen.items():
            same = [x for x in tw + tp if x[:2] == (c, d)]
            self.assertEqual(r["count"], max((x[2] for x in same if x[2] is not None), default=None))
            self.assertEqual(set(filter(None, r["reason"].split("；"))), {x[3] for x in same if x[3]})

    punish = st.tuples(st.sampled_from(["1101", "6488"]), st.integers(0, 9).map(iso), st.sampled_from([(iso(10), iso(20)), (iso(12), iso(15))]), st.none() | st.sampled_from([5, 20]))

    @given(st.lists(punish, max_size=8))
    def test_2b5ed9b_a_reannounced_disposition_keeps_its_latest_notice(self, rows):
        raw = [[c, ann, a, b, "", "", iv] for c, ann, (a, b), iv in rows]
        with patch.object(fd, "fetch", side_effect=lambda ep, *a, **k: {"rows": raw if ep == "TWSE_PUNISH" else []}):
            _, punishes = tables.fetch_alerts(["202401"], rebuild_only=True)
        for (c, span) in {(r[0], r[2]) for r in rows}:
            got = [p for p in punishes[c] if (p["start"], p["end"]) == span]
            self.assertEqual(len(got), 1)
            self.assertEqual(got[0]["announced"], max(r[1] for r in rows if (r[0], r[2]) == (c, span)))


class Stocks(unittest.TestCase):
    def build(self, daily, warm=(), **kw):
        """build_stock over [(open, close, prev_balance, balance)], quotes and margin only."""
        cal, warm_days = [iso(i) for i in range(len(daily))], [iso(i - len(warm)) for i in range(len(warm))]
        q = lambda o, c: {"1101": [o, max(o, c), min(o, c), c, 10]}  # noqa: E731
        market = {d: (q(o, c), {}, {"1101": [a, b]}) for d, (o, c, a, b) in zip(cal, daily)}
        warmup = (warm_days, {d: ({"1101": c}, {"1101": [a, b]}) for d, (_, c, a, b) in zip(warm_days, warm)})
        with patch.object(pages, "fetch_page", return_value=None), patch.object(files, "load_previous", return_value={}):
            return fs.build_stock("1101", "x", cal, market, False, True, margin_warmup=warmup, **kw)

    session = st.tuples(cents(5000, 6000), st.integers(0, 500))

    def rows(self, sessions, prev):
        out = []
        for px, bal in sessions:
            out.append((px, px, prev, bal))
            prev = bal
        return out

    @given(st.lists(session, min_size=65, max_size=65), st.lists(session, min_size=2, max_size=20), st.integers(0, 500))
    def test_665904f_warmed_up_history_has_a_ratio_from_its_first_session(self, warm, main, prev):
        warm = self.rows(warm, prev)
        s = self.build(self.rows(main, warm[-1][3]), warm)
        for r in s["daily"]:
            self.assertEqual(r["marginRatio"] is None, r["marginBalance"] == 0)

    @given(st.lists(session, min_size=5, max_size=30), st.integers(1, 500), st.integers(0, 4))
    def test_665904f_the_warm_up_is_the_same_history_seen_earlier(self, sessions, prev, at):
        # Splitting one history into warm-up and file must not change a figure
        allrows = self.rows(sessions, prev)
        with patch.object(fd, "MARGIN_WARMUP", 0), patch.object(fd.MarginBook.__init__, "__defaults__", (None, 0)):
            whole = [r["marginRatio"] for r in self.build(allrows)["daily"]]
            part = [r["marginRatio"] for r in self.build(allrows[at:], allrows[:at])["daily"]]
        self.assertEqual(part, whole[at:])

    @given(st.integers(3, 20), st.integers(1, 18), st.integers(0, 5), st.sampled_from([2.0, 3.0, 4.0]), st.booleans())
    def test_a252319_an_ex_date_on_a_closure_day_is_applied_once(self, n, at, shift, ratio, stock_div):
        # The market is shut from the ex-date to the next session, which opens at the reference
        assume(at < n)
        px = [100.0 * ratio] * at + [100.0] * (n - at)
        cal = [iso(i if i < at else i + shift) for i in range(n)]
        market = {d: ({"1101": [p, p, p, p, 10]}, {}, {}) for d, p in zip(cal, px)}
        ev = {"date": iso(at), "kind": "除權" if stock_div else "除息", "before": 100 * ratio, "ref": 100.0, "ratio": ratio}
        with patch.object(pages, "fetch_page", return_value=None), patch.object(files, "load_previous", return_value={}):
            s = fs.build_stock("1101", "x", cal, market, False, True, dividends=[ev])
        self.assertEqual((s["adjustments"], s["dividends"]), ([], [ev]))

    event = st.tuples(st.integers(1, 300), st.sampled_from(["除息", "除權", "除權息", "減資"]), st.none() | st.sampled_from([0.5, 1.1, 2.0]), st.sampled_from([0.8, 1.05, 2.0]))

    @given(st.lists(event, max_size=5), st.integers(0, 300), st.integers(100, 10 ** 6))
    def test_49f24b2_share_count_moves_with_share_events_only(self, evs, snap, n):
        def row(e):
            return {"date": iso(e[0]), "kind": e[1], "ratio": e[3], **({"sharesRatio": e[2]} if e[2] else {})}
        s = {"holders": [{"date": iso(snap), "lots": n}], "adjustments": [row(e) for e in evs if e[1] == "減資"],
             "dividends": [row(e) for e in evs if e[1] != "減資" and not (e[1] == "除息" and e[2])]}
        moves = [(e[0], e[2] or (e[3] if e[1] == "減資" else 1)) for e in evs if e[1] != "除息"]
        got = files.latest_lots(s)
        if any(-10 <= snap - d <= 70 for d, _ in moves):
            self.assertIsNone(got)
        else:
            for d, r in moves:
                n *= r if snap < d else 1
            self.assertAlmostEqual(got, n, delta=n * 1e-9)

    @given(cents(1100, 10 ** 5), st.integers(5, 95))
    def test_49f24b2_cash_capital_reduction_share_ratio(self, before, keep):
        # NT$10 par: keeping `keep`% of the shares returns 10 × (1 − keep) in cash
        s = keep / 100
        ref = (before - 10 * (1 - s)) / s
        got = tables._cash_capred_shares_ratio(before, ref)
        if got is not None:
            self.assertAlmostEqual(got, s, places=5)
        else:
            self.assertLessEqual(abs(s - before / ref), 1.1e-4)


class Pages(unittest.TestCase):
    broker = st.builds(lambda n, b, s: {"name": n, "buy": b, "sell": s, "net": b - s, "pct": 0.5}, st.sampled_from(["凱基", "元大"]), lots, lots)

    @given(st.dictionaries(st.integers(0, 20).map(iso), st.lists(broker, max_size=3), min_size=1, max_size=6), st.data())
    def test_ed304d3_a_broker_store_is_never_lost(self, history, data):
        store = {d: pages.compact_brokers({"buy": b, "sell": b, "totalBuy": 1, "totalSell": None}) for d, b in history.items()}
        text = json.dumps(store, ensure_ascii=False)
        with cache() as (raw, _), patch.object(pages, "_broker_stores", {}), patch.object(pages, "_broker_locks", {}):
            p = pages._broker_store_path("2330")
            os.makedirs(os.path.dirname(p))
            how = data.draw(st.sampled_from(["fine", "truncated", "unreadable"]))
            kept = text if how != "truncated" else text[:data.draw(st.integers(1, len(text) - 1))]
            with open(p, "w") as f:
                f.write(kept)
            if how == "unreadable":
                with patch("builtins.open", side_effect=OSError(5, "I/O error")), self.assertRaises(OSError):
                    pages._save_broker_day("2330", iso(99), {"buy": [], "sell": []})
                with open(p) as f:                     # and where the next run looks for it
                    self.assertEqual(f.read(), text)
            else:
                pages._save_broker_day("2330", iso(99), {"buy": [], "sell": []})
            texts = []
            for name in os.listdir(os.path.dirname(p)):
                with open(os.path.join(os.path.dirname(p), name)) as f:
                    texts.append(f.read())
            if how == "fine":
                self.assertEqual(json.loads(texts[0]), {**store, iso(99): {"buy": [], "sell": []}})
            else:
                self.assertIn(kept, texts)             # the old bytes are still on disk

    @given(st.lists(st.booleans(), max_size=30))
    def test_ed304d3_twsthr_gives_up_on_ten_failures_in_a_row_and_then_stops_asking(self, log):
        class Page:
            content = "<html>".encode()

            def raise_for_status(self):
                pass
        state = {"sleep": 1.0, "ok": 0, "backed_off_at": 0.0, "fail_streak": 0, "offline": False}
        with cache() as (_, get), patch.object(pages, "_holders", state), patch.object(pages.time, "sleep", lambda *_: None), \
                patch.object(fd, "MAX_RETRIES", 1):
            run, off = 0, False
            for i, ok in enumerate(log):
                get.side_effect, get.return_value = (None, Page()) if ok else (OSError("down"), None)
                before = get.call_count
                pages.fetch_page("TWSTHR", str(i), "http://x", "utf-8")
                self.assertEqual(get.call_count - before, 0 if off else 1)
                run = 0 if ok else run + 1
                off = off or run >= pages.HOLDERS_OFFLINE_AFTER
                self.assertEqual(state["offline"], off)

    @given(days, days, st.booleans())
    def test_ed304d3_a_delisted_stocks_page_is_kept_for_good(self, fetched, since, delisted):
        with cache() as (_, get), patch.object(pages.time, "sleep", lambda *_: None), patch.object(fd, "MAX_RETRIES", 1), \
                patch.object(pages, "_holders", {"sleep": 1.0, "ok": 0, "offline": False}):
            fd.write_atomic(fd._cache_path("TWSTHR", "1"), json.dumps({"_fetchedOn": fetched.isoformat(), "body": "x"}))
            self.assertEqual(pages.fetch_page("TWSTHR", "1", "u", "utf-8", permanent=delisted, fresh_since=since.isoformat()), "x")
            self.assertEqual(get.call_count, 0 if delisted or fetched >= since else 1)


class Announcements(unittest.TestCase):
    rev = st.builds(lambda s, p, v: {"symbol": s, "period": p, "revenue": v}, st.sampled_from(["1101", "2330", "6488"]),
                    st.sampled_from(["2026-08", "2026-09", "2026-10", "2026-11"]), st.integers(0, 99))

    @given(st.lists(st.lists(rev, max_size=6), min_size=1, max_size=5))
    def test_ee3f0eb_first_seen_is_the_first_day_a_report_appeared(self, runs):
        store, first = {"items": []}, {}
        for i, items in enumerate(runs):
            mops.merge_revenue(store, items, DAY0 + timedelta(days=i), keep_months=9)
            for r in items:
                first.setdefault((r["symbol"], r["period"]), iso(i))
        self.assertEqual({(r["symbol"], r["period"]): r["first_seen"] for r in store["items"]}, first)

    @given(st.lists(rev, max_size=5), st.sets(st.sampled_from(["1101", "2330", "9999"])))
    def test_ed304d3_empty_stores_never_wipe_the_built_files(self, items, built):
        with tempfile.TemporaryDirectory() as d:
            for s in built:
                open(os.path.join(d, s + ".js"), "w").close()
            mops.write_stock_mops({"revenue": {"items": items}, "news": {"items": []}}, out_dir=d)
            want = {r["symbol"] for r in items} or built
            self.assertEqual({f[:-3] for f in os.listdir(d)}, want)

    def test_05bbd15_build_only_needs_nothing_but_the_standard_library(self):
        # -S leaves site-packages out, as on the deploy runner
        code = "import sys; sys.path.insert(0, 'pipeline'); import fetch_announcements as m; assert m.fd is None; m.write_stock_mops({}, out_dir=sys.argv[1])"
        with tempfile.TemporaryDirectory() as d:
            r = subprocess.run([sys.executable, "-S", "-c", code, d], cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr[-500:])


if __name__ == "__main__":
    unittest.main(verbosity=2)
