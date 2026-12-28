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

import disposal  # noqa: E402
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

    holder_row = st.builds(
        lambda d, lots, h, pct: {
            "date": d.isoformat(), "lots": lots, "holders": h,
            "avgLots": round(lots / h, 2), "big400Pct": pct,
            "big400": 10, "big1000": 3, "big1000Pct": round(pct * 0.8, 2),
        },
        days, st.integers(100, 10_000_000), st.integers(100, 500_000),
        st.floats(0, 100, allow_nan=False, allow_infinity=False).map(lambda x: round(x, 2)),
    )

    @given(st.lists(holder_row, max_size=12), st.lists(holder_row, max_size=6))
    def test_ed304d3_tdcc_merge_preserves_history_is_sorted_and_idempotent(self, prev, incoming):
        merged = pages.merge_holders(prev, incoming)
        dates = [r["date"] for r in merged]
        self.assertEqual(dates, sorted(set(dates)))
        by_date = {r["date"]: r for r in merged}
        in_by_date = {r["date"]: pages.normalize_holder_row(r) for r in incoming}
        prev_by_date = {r["date"]: pages.normalize_holder_row(r) for r in prev}
        for d, row in prev_by_date.items():
            if d not in in_by_date:
                self.assertEqual(by_date[d], row)
        for d, row in in_by_date.items():
            self.assertEqual(by_date[d], row)
        for row in merged:
            self.assertEqual(tuple(row.keys()), pages.HOLDER_KEYS)
        self.assertEqual(pages.merge_holders(merged, incoming), merged)

    @given(st.sampled_from(["", "<html>503</html>", "bad,header\n1,2\n", "error"]))
    def test_ed304d3_tdcc_bad_response_never_wipes_cached_snapshots(self, reply):
        class BadPage:
            headers = {}

            def __init__(self, payload):
                self.content = payload.encode()

            def raise_for_status(self):
                pass

        with cache() as (tmp, get), patch.object(pages.time, "sleep", lambda *_: None), \
                patch.object(fd, "MAX_RETRIES", 1), patch("sys.stderr"):
            tdcc_dir = os.path.join(tmp, pages.TDCC_DIR)
            os.makedirs(tdcc_dir, exist_ok=True)
            kept = {"_fetchedOn": "2026-12-19", "date": "2026-12-18",
                    "rows": {"2330": [5000, 1000, 5.0, 60.0, 10, 4, 40.0]}}
            fd.write_atomic(os.path.join(tdcc_dir, "2026-12-18.json"), json.dumps(kept))
            if reply == "error":
                get.side_effect, get.return_value = OSError("down"), None
            else:
                get.side_effect, get.return_value = None, BadPage(reply)
            out = pages.fetch_tdcc_holders(today=date(2026, 12, 26))
            self.assertEqual([r["date"] for r in out["2330"]], ["2026-12-18"])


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


class DisposalAndSchemas(unittest.TestCase):

    @given(st.lists(st.tuples(
        st.integers(0, 39), st.integers(1, 20),
        st.sampled_from(["第一款", "第1款", "第三款", "第8款", "第九款", "第11款", ""])), max_size=25),
        st.booleans())
    def test_cumulative_count_never_inflates_consec_and_punish_suppresses_warn(self, raw_notices, has_punish):
        cal = [iso(i) for i in range(40)]
        as_of = cal[-1]
        notices = sorted([{"date": cal[idx], "count": cnt, "reason": rsn}
                          for idx, cnt, rsn in raw_notices], key=lambda x: x["date"])
        punishes = [{"announced": cal[-3], "start": cal[-2], "end": iso(50), "interval": 5}] if has_punish else []
        fc = disposal.attention_forecast(notices, punishes, cal, as_of)
        qual_dates = {n["date"] for n in notices if disposal._is_qualifying_notice(n["reason"])}
        c1_dates = {n["date"] for n in notices if disposal.CLAUSE1_RE.search(n["reason"])}
        expected_consec = 0
        for d in reversed(cal):
            if d in qual_dates:
                expected_consec += 1
            else:
                break
        expected_c1 = 0
        for d in reversed(cal):
            if d in c1_dates:
                expected_c1 += 1
            else:
                break
        self.assertEqual(fc["consec"], expected_consec)
        self.assertEqual(fc["consec1"], expected_c1)
        today_notices = [n for n in notices if n["date"] == as_of]
        if today_notices:
            self.assertEqual(fc["noticeCount"], max(n["count"] for n in today_notices))
            if any("第一款" in n["reason"] or "第1款" in n["reason"] for n in today_notices):
                self.assertTrue(fc["clause1"])
        if has_punish:
            self.assertFalse(fc["warnTomorrow"])
            self.assertEqual(fc["triggersTomorrow"], [])
        else:
            self.assertEqual("連3" in fc["triggersTomorrow"], expected_c1 >= 2)
            self.assertEqual("連5" in fc["triggersTomorrow"], expected_consec >= 4)
            self.assertEqual("10日6次" in fc["triggersTomorrow"], fc["n9"] >= 5)
            self.assertEqual("30日12次" in fc["triggersTomorrow"], fc["n29"] >= 11)

    @given(st.lists(st.integers(0, 10).map(iso), min_size=1, max_size=8, unique=True),
           st.lists(st.integers(11, 20).map(iso), min_size=1, max_size=8, unique=True))
    def test_merge_with_existing_produces_uniform_keys(self, old_dates, new_dates):
        prior = [{"date": d, "close": 100.0} for d in sorted(old_dates)]
        fetched = [{"date": d, "close": 105.0, "tpexClose": 250.0, "advancing": 400}
                   for d in sorted(new_dates)]
        with tempfile.TemporaryDirectory() as tmp:
            p = os.path.join(tmp, "taiex.json")
            with open(p, "w", encoding="utf-8") as f:
                json.dump(prior, f)
            merged, carried = fd.merge_with_existing(p, fetched)
        self.assertEqual(carried, len(old_dates))
        sigs = {tuple(r.keys()) for r in merged}
        self.assertEqual(len(sigs), 1)
        for r in merged:
            if r["date"] in old_dates:
                self.assertIsNone(r["tpexClose"])
                self.assertIsNone(r["advancing"])

    @given(st.integers(7, 16))
    def test_slim_margin_handles_short_fixtures_without_error(self, ncols):
        full_fields = ["代號", "名稱", "買進", "賣出", "現金償還", "前日餘額", "今日餘額",
                       "次一營業日限額", "買進", "賣出", "現券償還", "前日餘額", "今日餘額",
                       "次一營業日限額", "資券互抵", "註記"]
        full_row = ["2330", "台積電", "1", "2", "0", "100", "110",
                    "1000", "5", "6", "0", "20", "21", "500", "0", "*"]
        out = tables.slim_margin({"tables": [{"fields": full_fields[:ncols], "data": [full_row[:ncols]]}]})
        self.assertEqual(out["rows"]["2330"], [100.0, 110.0])
        self.assertEqual(len(out["credit"]["2330"]), 5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
