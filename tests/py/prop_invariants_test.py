#!/usr/bin/env python3
"""
What the Python pipeline silently relies on.

  proof    Z3 runs the pipeline's own functions on unknowns instead of numbers
           (see `prove`), so the proof is about the shipped code, not a copy
           of it. Prices and lots are exact reals; float rounding is outside it.
  every    the domain is finite and every case is tried
  random   too many cases to try: hypothesis looks for one that breaks it

tests/INVARIANTS.md is the catalogue. Offline.

Run with:  .venv/bin/python tests/py/prop_invariants_test.py   (needs hypothesis, z3-solver)
"""

import json
import math
import os
import random
import subprocess
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import date, timedelta
from io import StringIO
from unittest.mock import patch

import z3
from hypothesis import assume, given
from hypothesis import strategies as st

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from prop_fixes_test import DAY0, ROOT, Resp, cache, cents, fd, files, fs, iso, mops, pages, tables  # noqa: E402

import bundle  # noqa: E402
import disposal  # noqa: E402
import export_daily as export  # noqa: E402
import screener  # noqa: E402

DAY = timedelta(days=1)


# --------------------------------------------------------------------------
# Running real code on unknowns
# --------------------------------------------------------------------------

class Paths:
    """
    Runs a function once per path through it. Each `if` on an unknown asks here
    which way to go: both ways when both are possible, so together the runs
    cover every input the assumptions allow.
    """

    def __init__(self, assume):
        self.solver, self.n = z3.Solver(), 0
        self.solver.set("timeout", 60000)
        self.solver.add(*assume)

    def _possible(self, cond):
        r = self.solver.check(cond)
        if r == z3.unknown:
            raise AssertionError("Z3 gave up: " + self.solver.reason_unknown())
        return r == z3.sat

    def fork(self, cond):
        if self.at < len(self.plan):
            way = self.plan[self.at]
        else:
            way = self._possible(cond)
            if way and self._possible(z3.Not(cond)):
                self.todo.append(self.plan[:self.at] + [False])
            self.plan.append(way)
        self.at += 1
        self.solver.add(cond if way else z3.Not(cond))
        return way

    def near(self, x, digits=None):
        """round(): half to even for whole numbers; for decimals any value within half a unit, a superset."""
        self.n += 1
        if digits is None:
            whole = z3.Int(f"round{self.n}")
            k = z3.ToReal(whole)
            self.solver.add(k - x <= 0.5, x - k <= 0.5, z3.Implies(z3.Or(k - x == 0.5, x - k == 0.5), whole % 2 == 0))
        else:
            k = z3.Real(f"round{self.n}")
            half = z3.Q(1, 2 * 10 ** digits)
            self.solver.add(k - x <= half, x - k <= half)
        return k

    def run(self, fn):
        def truth(e):
            if z3.is_true(e) or z3.is_false(e):
                return z3.is_true(e)
            return self.fork(e if z3.is_bool(e) else e != 0)

        self.todo, paths = [[]], 0
        with patch.object(z3.AstRef, "__bool__", truth), patch.object(z3.BoolRef, "__bool__", truth, create=True), \
                patch.object(z3.ArithRef, "__bool__", truth, create=True), \
                patch.object(z3.ArithRef, "__round__", lambda x, d=None: self.near(x, d), create=True), \
                patch.object(z3.ArithRef, "__abs__", lambda x: z3.If(x >= 0, x, -x), create=True):
            while self.todo:
                self.plan, self.at = self.todo.pop(), 0
                self.solver.push()
                claims = fn()
                for name, claim in claims.items():
                    if self._possible(z3.Not(claim)):
                        raise AssertionError(f"{name} fails for {self.solver.model()}")
                self.solver.pop()
                paths += 1
        return paths


def prove(assume, fn):
    """fn() runs real code on unknowns and returns {name: claim}; every claim must hold on every path."""
    return Paths(assume).run(fn)


class Prover(unittest.TestCase):
    """The prover itself: a tool that can only say yes proves nothing."""

    def test_a_false_claim_is_refuted_on_the_path_where_it_is_false(self):
        x = z3.Real("x")

        def clamp():
            y = x if x > 0 else -x
            return {"y > 0": y > 0}

        with self.assertRaisesRegex(AssertionError, r"y > 0 fails for \[x = 0\]"):
            prove([], clamp)
        self.assertEqual(prove([x != 0], clamp), 2)


# --------------------------------------------------------------------------
# Margin
# --------------------------------------------------------------------------

L, A, P, B, PX, OLD, RATE, K, G, MOVE = z3.Reals("loan lots prev balance close oldclose rate k guess move")
POSITIVE = [PX > 0, OLD > 0, RATE > 0, RATE < 1, K > 0]
CARRIED = [A >= 0, L >= 0, (L > 0) == (A > 0), G >= 0, G <= L]           # any state a book can be in
TENTH = [MOVE >= z3.Q(-1, 10), MOVE <= z3.Q(1, 10)]


def book(loan, lots, close=OLD, rate=RATE, guess=0, init=2):
    b = fd.MarginBook(rate, init_ratio=init)
    b.resume("x", {"loan": loan, "lots": lots, "close": close, "mark": close, "guess": guess, "wait": 0})
    return b


class Margin(unittest.TestCase):
    """One session from an arbitrary state: by induction, any history of any length."""

    def test_proof_a_loan_is_never_negative_and_exists_exactly_when_lots_do(self):
        # P, the published "previous balance", need not be yesterday's balance A
        def step():
            b = book(L, A, guess=G)
            b.step("x", P, B, PX)
            loan, guess = b.loan["x"], b.guess["x"]
            return {"loan >= 0": loan >= 0, "loan > 0 iff lots > 0": (loan > 0) == (B > 0), "lots": b.lots["x"] == B,
                    "guess is part of the loan": z3.And(guess >= 0, guess <= loan),
                    "nothing carried over is all new": z3.Implies(P == 0, z3.And(guess == 0, loan == B * 1000 * PX * RATE)),
                    "today's close is the next day's mark": b.mark["x"] == PX}
        self.assertGreaterEqual(prove(POSITIVE + CARRIED + [P >= 0, B >= 0], step), 8)

    def test_proof_repaying_keeps_the_average_cost_and_borrowing_moves_it_towards_todays_price(self):
        def step():
            b = book(L, A)
            b.step("x", A, B, PX)
            old, new, today = L / A, b.loan["x"] / B, 1000 * PX * RATE
            return {"repay": z3.Implies(B <= A, new == old),
                    "borrow": z3.Implies(B > A, z3.Or(z3.And(old <= new, new <= today), z3.And(today <= new, new <= old)))}
        prove(POSITIVE + [A > 0, B > 0, L > 0], step)

    def test_proof_the_ratio_does_not_depend_on_the_unit_of_price(self):
        def step():
            one, two = book(L, A), book(L * K, A, OLD * K)
            one.step("x", A, B, PX)
            two.step("x", A, B, PX * K)
            return {"loan scales": two.loan["x"] == one.loan["x"] * K, "value scales": two.value("x") == one.value("x") * K}
        prove(POSITIVE + [A >= 0, B >= 0, L >= 0], step)

    def test_proof_buying_and_holding_starts_at_one_over_the_financing_rate(self):
        def step():
            b = book(z3.RealVal(0), z3.RealVal(0))
            b.step("x", 0, B, PX)
            return {"value / loan": b.value("x") * RATE == b.loan["x"]}
        prove(POSITIVE + [B > 0], step)

    def test_proof_a_split_keeps_the_loan_and_a_restated_balance_keeps_the_average_cost(self):
        # The previous balance is K times yesterday's lots, K at least 1.25 either way
        for split in (True, False):
            for lots in (A * K, A / K):
                def step(split=split, lots=lots):
                    b = book(L, A)
                    b.step("x", lots, lots, (OLD * A / lots if split else OLD) * (1 + MOVE))
                    return {"loan": b.loan["x"] == (L if split else L * lots / A)}
                with self.subTest(split=split, lots=lots):
                    prove([OLD > 0, A > 0, L > 0, K >= 1.25, K <= 100] + TENTH, step)

    def test_proof_only_the_guess_depends_on_the_opening_guess(self):
        # Two books that differ in nothing but the guess stay apart by the guess alone
        def step():
            one, two = book(L + G, A, guess=G), book(L + K, A, guess=K)
            one.step("x", A, B, PX)
            two.step("x", A, B, PX)
            return {"the rest is the same": one.loan["x"] - one.guess["x"] == two.loan["x"] - two.guess["x"]}
        prove(POSITIVE + [A > 0, B >= 0, L >= 0, G > 0], step)

    def test_a_balance_that_returns_from_zero_is_a_first_sight(self):
        # 1799's balance went to 0, then came back in a table whose "previous balance"
        # was already 544: it showed 48,400% on 2026-11-24.
        b, fresh = fd.MarginBook(0.6), fd.MarginBook(0.6)
        for prev, bal in ((0, 10), (10, 0), (544, 545)):
            b.step("1799", prev, bal, 30.0)
        fresh.step("1799", 544, 545, 30.0)
        self.assertEqual(b.state("1799"), fresh.state("1799"))
        self.assertIsNone(b.ratio("1799"))

    session = st.tuples(cents(1000, 9000), st.integers(0, 400), st.sampled_from([1, 1, 1, 1, 0.2, 3]))

    @given(st.lists(session, min_size=1, max_size=140), st.integers(0, 400), st.sampled_from([1.1, 1.3, 2.5]))
    def test_a_ratio_is_shown_only_once_the_guess_is_half_the_loan_at_most(self, sessions, prev, init):
        b, sure = fd.MarginBook(0.6, init_ratio=init), None
        for i, (px, bal, restated) in enumerate(sessions):
            b.step("x", round(prev * restated), bal, px)
            prev = bal
            if b.ratio("x") is not None:
                self.assertLessEqual(b.guess["x"], b.loan["x"] * fd.MAX_GUESSED_SHARE)
                self.assertTrue(b.guess["x"] == 0 or i >= fd.MARGIN_WARMUP)
                sure = True
            self.assertFalse(bal == 0 and b.ratio("x") is not None)
        if sure is None and len(sessions) > 1:
            self.assertGreater(b.guess["x"] + b.wait["x"] + (bal == 0), 0)

    @given(st.lists(session, min_size=2, max_size=40), st.lists(session, max_size=80), st.integers(0, 400), st.integers(0, 40), st.booleans())
    def test_the_evening_patch_gives_what_a_full_build_would(self, main, warm, prev, moved, reread):
        # The nightly build sees every session but the last one's margin; the patch adds it
        def rows(sessions, prev):
            out = []
            for px, bal, restated in sessions:
                out.append((px, round(prev * restated), bal))
                prev = bal
            return out, prev
        warm, prev = rows(warm, prev)
        main, _ = rows(main, prev)
        cal, wcal = [iso(i) for i in range(len(main))], [iso(i - len(warm)) for i in range(len(warm))]
        exchange = [(cal[0], "TPEx")] + ([(cal[moved], "TWSE")] if 0 < moved < len(cal) else [])

        def build(rows):
            market = {d: ({"x": [px] * 4 + [1]}, {}, {"x": [a, b]} if b is not None else {}) for d, (px, a, b) in zip(cal, rows)}
            with patch.object(pages, "fetch_page", return_value=None), patch.object(files, "load_previous", return_value={}):
                return fs.build_stock("x", "x", cal, market, False, True, exchange=exchange,
                                      margin_warmup=(wcal, {d: ({"x": px}, {"x": [a, b]}) for d, (px, a, b) in zip(wcal, warm)}))
        full, evening = build(main), build(main[:-1] + [(main[-1][0], None, None)])
        if reread:                                       # through the file, as --margin-only reads it
            evening = json.loads(json.dumps(evening))
        fs.patch_margin(evening, {"x": list(main[-1][1:])})
        self.assertEqual(evening["daily"], full["daily"])
        self.assertFalse(fs.patch_margin(evening, {"x": list(main[-1][1:])}))        # twice changes nothing
        self.assertEqual(full["exchange"], exchange[-1][1])

    @given(st.lists(st.tuples(st.booleans(), st.booleans()), min_size=1, max_size=30))
    def test_a_stock_is_financed_by_the_exchange_it_is_on_that_day(self, days):
        # 21 stocks moved from TPEx to TWSE and one the other way; all were labelled, and financed, TPEx
        listed = {}
        for i, (twse, tpex) in enumerate(days):
            fs.note_exchanges(listed, iso(i), {"x": 1} if twse else {}, {"x": 1} if tpex else {})
        for i, (twse, tpex) in enumerate(days):
            if twse or tpex:
                self.assertEqual(fs.exchange_on(listed["x"], iso(i)), "TPEx" if tpex else "TWSE")
        self.assertTrue(all(a[1] != b[1] for v in listed.values() for a, b in zip(v, v[1:])))

    @given(st.integers(1, 9), st.booleans())
    def test_the_whole_build_follows_a_stock_across_exchanges(self, moved, back):
        cal, first, second = [iso(i) for i in range(10)], *(("TWSE", "TPEx") if back else ("TPEx", "TWSE"))
        on = lambda ymd: first if ymd < cal[moved].replace("-", "") else second  # noqa: E731
        q, m = {"6589": [50, 50, 50, 50, 9]}, {"6589": [0, 10]}
        here = lambda ex, table: lambda ymd, *a, **k: table if on(ymd) == ex else {}  # noqa: E731
        with cache() as (d, _), patch.object(files, "OUT_DIR", os.path.join(d, "stocks")), patch.object(fs, "LOCK", os.path.join(d, "lock")), \
                patch.object(sys, "argv", ["x", "--rebuild", "--stocks", "6589", "--start", cal[0][:7]]), patch.object(fs, "read_watchlist", lambda *a: []), \
                patch.object(fd, "fetch_index_month", lambda ym, *a: {c: 1 for c in cal if c[:7].replace("-", "") == ym}), \
                patch.object(tables, "fetch_quotes_day", lambda ymd, *a, **k: (here("TWSE", q)(ymd), {})), patch.object(tables, "fetch_t86_day", lambda *a: {}), \
                patch.object(tables, "fetch_tpex_day", lambda ymd, *a: (here("TPEx", q)(ymd), {}, {}, here("TPEx", m)(ymd))), \
                patch.object(tables, "fetch_margin_all_day", here("TWSE", m)), patch.object(tables, "fetch_valuations", lambda *a: {}), \
                patch.object(pages, "fetch_page", return_value=None), redirect_stdout(StringIO()):
            fs.main()
            s = files.load_previous("6589")
        self.assertEqual(s["exchange"], second)
        # each day opens a new position of 10 lots, so its ratio is one over that day's financing rate
        self.assertEqual([r["marginRatio"] for r in s["daily"][:moved]][:1], [round(100 / fd.FINANCING_RATE[first], 2)])
        b = fd.MarginBook(0.5)
        for c in cal:
            b.step("6589", 0, 10, 50, fd.FINANCING_RATE[on(c.replace("-", ""))])
        self.assertEqual(s["daily"][-1]["marginRatio"], b.ratio("6589"))


# --------------------------------------------------------------------------
# Splits
# --------------------------------------------------------------------------

M, C, N, REF, OPEN = z3.Reals("move close n reference opening")
UNROUNDED = patch.object(tables, "round", lambda x, d=None: round(x) if d is None else x, create=True)


def resumed(close, opened, reference=None, closed=None):
    """What infer_splits reads out of a last close and the first session after it, or None."""
    ev = tables.infer_splits([{"date": "2024-01-02", "open": close, "close": close},
                              {"date": "2024-01-10", "open": opened, "close": opened if closed is None else closed}],
                             [], reference=reference and (lambda d: reference))
    return ev[0] if ev else None


class Splits(unittest.TestCase):
    """An N:1 split reopens at close / N x (1 + move), the move within ±10% of the reference."""

    def test_proof_with_a_reference_price_any_split_is_found_with_the_ratio_it_gives(self):
        # Any ratio _ratio accepts, from 1.4 up, wherever it opens. Which ones it
        # accepts, and undoing the price tick, is left to the tests after this one.
        for reverse in (False, True):
            def go(reverse=reverse):
                ref = C * N if reverse else C / N
                with UNROUNDED, patch.object(tables, "_ratio", lambda before, ref: before / ref):
                    ev = resumed(C, ref * (1 + M), ref)
                return {"found": z3.BoolVal(bool(ev)), **({"close / reference": ev["ratio"] * ref == C} if ev else {}),
                        "not an estimate": z3.BoolVal(not (ev or {}).get("estimated"))}
            with self.subTest(reverse=reverse):
                prove([C > 0, N >= 1.4, N <= 1000, M >= z3.Q(-1, 10), M <= z3.Q(1, 10)], go)

    @given(st.integers(3, 50), st.booleans(), cents(100, 200000), st.booleans(), st.sampled_from([-0.1, 0, 0.1]))
    def test_a_ratio_in_halves_is_exact_though_the_reference_is_published_to_a_tick(self, halves, reverse, before, ticked, move):
        # 8932: 169.50 / 2 is 84.75, published as 84.80
        ratio = 2 / halves if reverse else halves / 2
        ref = round(before / ratio, 2)
        if ticked:
            tick = next(t for top, t in tables.PRICE_TICKS if ref < top)
            ref = round(round(ref / tick) * tick, 2)
        assume(ref >= 5)                                  # under that a cent is too much of the price to tell halves apart
        self.assertEqual(resumed(before, ref * (1 + move), ref)["ratio"], round(ratio, 6))

    @given(cents(100, 200000), st.floats(1.25, 100), st.booleans())
    def test_a_split_is_a_whole_or_half_ratio_or_it_is_none(self, before, ratio, reverse):
        ref = round(before * ratio if reverse else before / ratio, 2)
        assume(ref >= 0.5)
        tick, got = next(t for top, t in tables.PRICE_TICKS if ref < top), tables._ratio(before, ref)
        if got is None:                                   # no half number gives this reference price
            n = before / ref if before > ref else ref / before
            for h in {max(3, int(n * 2)), int(n * 2) + 1}:
                self.assertNotAlmostEqual(before * h / 2 if reverse else before * 2 / h, ref, delta=0.0049)
        else:
            n = (got if got > 1 else 1 / got) * 2
            self.assertAlmostEqual(n, round(n), places=6)
            self.assertLessEqual(abs(before / got - ref), (0.005 if tick == 0.01 else tick / 2 + 0.005) + 1e-6)

    def test_a_price_that_moved_without_trades_is_not_a_split(self):
        # Live on 2026-12-24 for an hour as splits of 1.36:1 and the like. With no trade the
        # reference follows the quotes, up to 10% a session; an ETF on a foreign index follows that.
        for code, before, opened, ref in (
                ("00643K", 3.19, 4.16, 4.03), ("00643K", 4.49, 2.32, 2.37), ("00643K", 2.37, 3.16, 3.09), ("3073", 13.4, 21.3, 19.4),
                ("4415", 5.95, 14.75, 16.35), ("4415", 2.04, 1.22, 1.35), ("5205", 13.95, 9.23, 10.25), ("5205", 21.7, 14.5, 14.85),
                ("6103", 30.5, 40.9, 39.7), ("6131", 13.35, 3.42, 3.8), ("6236", 29.3, 21.75, 23.1)):
            self.assertIsNone(resumed(before, opened, ref), code)

    def test_proof_with_an_unmoved_reference_price_no_opening_makes_a_split(self):
        # 00863B's stray print, 00672L's day without limits
        def go():
            return {"no event": z3.BoolVal(resumed(C, OPEN, REF) is None)}
        self.assertGreaterEqual(prove([C > 0, OPEN > 0, REF > 0, REF < C * 1.25, C < REF * 1.25], go), 2)

    def test_proof_an_ordinary_session_is_never_a_split(self):
        def go():
            return {"no event": z3.BoolVal(resumed(C, C * (1 + M)) is None)}
        prove([C > 0, M >= z3.Q(-101, 1000), M <= z3.Q(1, 10)], go)

    def estimate(self, n, reverse, off, lo):
        def go():
            with UNROUNDED, patch.object(tables, "_ratio", lambda before, ref: before / ref):
                ev = resumed(C, (C * n if reverse else C / n) * (1 + M))
            if not ev:
                return {"seen": z3.BoolVal(False)}
            k = 1 / ev["ratio"] if reverse else ev["ratio"]
            return {"whole number": z3.And(k >= n - off, k <= n + off), "says so": z3.BoolVal(ev.get("estimated") is True)}
        prove([C > 0, M > lo, M <= z3.Q(1, 10)], go)

    def test_proof_without_one_it_is_an_estimate_exact_up_to_4_to_1_and_off_by_one_up_to_13(self):
        # Until the reference can be fetched. Opening near limit-down is where the whole number slips.
        for n in range(2, 14):
            for reverse in (False, True):
                with self.subTest(n=n, reverse=reverse):
                    self.estimate(n, reverse, off=n > 4, lo=z3.Q(-1, 11))

    def test_the_splits_that_were_stored_wrong(self):
        # last close, first open, first close, reference price as published, ratio
        for code, before, opened, closed, ref, ratio in (
                ("3086", 325, 35.75, 35.75, 32.5, 10), ("5278", 319.5, 34.5, 34.5, 31.95, 10), ("5904", 720, 79.2, 79.2, 72, 10),
                ("6548", 312, 34.3, 34.3, 31.2, 10), ("6548", 90.6, 35.5, 36.65, 36.25, 2.5), ("8932", 199.5, 89.8, 89.8, 99.8, 2), ("8101", 1.9, 10.45, 10.45, 9.5, 0.2)):
            self.assertAlmostEqual(resumed(before, opened, ref, closed)["ratio"], ratio, places=6, msg=code)
        self.assertIsNone(resumed(43.69, 22.76, 43.69, 44.77))        # 00863B
        self.assertIsNone(resumed(43.69, 22.76, None, 44.77))         # and without a reference: it closed where it was
        self.assertIsNone(resumed(1.61, 3.0, 1.61, 2.98))             # 00672L
        self.assertEqual(resumed(100, 45)["ratio"], 2)                # 2:1 opening limit-down

    @given(st.integers(0, 6), st.booleans())
    def test_sessions_without_a_price_do_not_hide_a_split(self, gap, volume_only):
        empty = [{"date": iso(1 + i), "open": None, "close": None} for i in range(gap)]
        first = {"date": iso(9), "open": None if volume_only else 101.0, "close": 100.5}
        ev = tables.infer_splits([{"date": iso(0), "open": 199, "close": 199.5}, *empty, first], [], reference=lambda d: 99.75)
        self.assertEqual([(e["date"], e["ratio"]) for e in ev], [(iso(9), 2.0)])

    @given(st.integers(1, 9), st.integers(0, 5), st.sampled_from([0.6, 0.32, 4.0]), st.sampled_from([0.93, 1.0, 1.09]))
    def test_a_listed_event_is_counted_once_whenever_trading_resumes(self, listed, later, ratio, move):
        # 5345's 減資 was dated 2019-09-30, a typhoon closure; trading resumed on 10-01
        ref = 3.93 / ratio
        daily = [{"date": iso(0), "open": 4.09, "close": 3.93}, {"date": iso(listed + later), "open": ref * move, "close": ref}]
        ev = fs.adjust_events(daily, [], [{"date": iso(listed), "ratio": ratio}], reference=lambda d: ref)
        self.assertEqual([e["ratio"] for e in ev], [ratio])

    @given(st.sampled_from(["TWSE", "TPEx"]), st.sampled_from([None, 9.4]), st.sampled_from([None, 9.5]), st.booleans())
    def test_a_reference_price_comes_from_the_stocks_own_exchange(self, exchange, quoted, limits, offline):
        # TWSE marked 8101's row X on 2024-11-19: its price limits still gave 9.50
        replies = {"MI_INDEX_REF": quoted, "TWT84U": limits, "TPEX_QUOTES_REF": 31.2}
        asked = []

        def fetch(name, path, params, key, rebuild_only, **kw):
            asked.append((name, rebuild_only))
            return {"rows": {"1": replies[name]} if replies[name] else {}}
        with patch.object(fd, "fetch", fetch), patch.object(tables, "_tpex", {"failed_days": 0, "offline": offline}):
            got = tables.fetch_reference("20241119", "1", exchange)
        self.assertEqual(got, 31.2 if exchange == "TPEx" else quoted or limits)
        self.assertEqual(asked, [("TPEX_QUOTES_REF", offline)] if exchange == "TPEx" else
                         [("MI_INDEX_REF", False)] + ([] if quoted else [("TWT84U", False)]))

    @given(st.integers(1, 9), st.integers(1, 9))
    def test_a_build_asks_the_exchange_of_the_day(self, moved, split):
        cal, asked = [iso(i) for i in range(10)], []
        market = {d: ({"x": [px, px, px, px, 1]}, {}, {}) for i, d in enumerate(cal) for px in [100 if i < split else 10]}
        with patch.object(pages, "fetch_page", return_value=None), patch.object(files, "load_previous", return_value={}):
            s = fs.build_stock("x", "x", cal, market, False, True, exchange=[(cal[0], "TPEx"), (cal[moved], "TWSE")],
                               reference=lambda *a: asked.append(a) or 10)
        self.assertEqual(asked, [(cal[split], "x", "TWSE" if split >= moved else "TPEx")])
        self.assertEqual([(e["date"], e["ratio"]) for e in s["adjustments"]], [(cal[split], 10.0)])

    @given(cents(100, 10 ** 6), st.integers(-3000, 3000), st.sampled_from(["6548", "00863B"]))
    def test_both_exchanges_reference_tables_read_back(self, ref, diff, code):
        close = round(ref + diff / 100, 2)
        tpex = tables.slim_tpex_reference({"tables": [{"fields": ["代號", "名稱", "收盤 ", "漲跌", "開盤 "],
                                                       "data": [[code, "x", f"{close:,.2f}", f"{diff / 100:+.2f}", "1"], ["1", "x", "---", "---", "---"]]}]})
        self.assertEqual(tpex["rows"], {code: ref})
        twse = tables.slim_limits({"fields": ["證券代號", "證券名稱", "漲停價", "開盤競價基準", "跌停價", "開盤競價基準", "收盤價"],
                                   "data": [[code, "x", "1", f"{ref:,.2f}", "1", "9.99", "9.99"], ["1", "x", "--", "--", "--", "--", "--"]]})
        self.assertEqual(twse["rows"], {code: ref})


# --------------------------------------------------------------------------
# Corrections
# --------------------------------------------------------------------------

class Corrections(unittest.TestCase):
    def test_proof_every_series_of_up_to_five_closes(self):
        thr, px = z3.Real("threshold"), z3.Reals("a b c d e")
        for n in range(1, 6):
            for tol in (0, 0.03):
                def go(n=n, tol=tol):
                    claims, last = {"runs": z3.BoolVal(True)}, 0
                    for i, e in enumerate(export.detect_episodes([{"date": iso(k), "close": px[k]} for k in range(n)], thr, "close", tol)):
                        end = n - 1 if e["recoverIdx"] is None else e["recoverIdx"]
                        claims |= {f"{i} order": z3.BoolVal(last <= e["peakIdx"] < e["troughIdx"] <= end and (e["recoverIdx"] is None or e["troughIdx"] < end)),
                                   f"{i} depth": e["troughVal"] <= e["peakVal"] * (1 - thr),
                                   f"{i} trough": z3.And([px[k] >= e["troughVal"] for k in range(e["peakIdx"], end + 1)]),
                                   f"{i} peak": z3.And([px[k] <= e["peakVal"] for k in range(last, end)])}
                        last = end
                    return claims
                prove([p > 0 for p in px[:n]] + [thr > tol, thr < 0.5], go)

    @given(st.lists(st.tuples(st.integers(40, 160), st.integers(0, 15)), min_size=1, max_size=40), st.sampled_from([0.05, 0.07, 0.1, 0.15]), st.sampled_from([0, 0.03, 0.05, 0.4]))
    def test_a_tolerance_at_or_above_the_threshold_is_ignored(self, bars, thr, tol):
        rows = [{"date": iso(i), "high": lo + up, "low": lo, "close": lo} for i, (lo, up) in enumerate(bars)]
        eps = export.detect_episodes(rows, thr, "intraday", tol)
        if tol >= thr:
            self.assertEqual(eps, export.detect_episodes(rows, thr, "intraday"))
        for e in eps:
            if e["recoverIdx"] is not None:
                self.assertGreater(rows[e["recoverIdx"]]["high"], e["peakVal"] * (1 - thr))

    @given(st.lists(cents(5000, 15000), min_size=1, max_size=60))
    def test_outside_a_correction_the_index_is_under_7_percent_from_its_highest_close(self, closes):
        d = export.drawdown([{"date": iso(i), "close": c} for i, c in enumerate(closes)])
        self.assertEqual(d["peak"], max(closes))
        self.assertLessEqual(d["trough"], closes[-1])
        if not d["in_correction"]:
            self.assertGreater(d["from_peak_pct"], -100 * export.DD_THRESHOLD - 0.01)


# --------------------------------------------------------------------------
# Dates, calendars, numerals: small enough to try them all
# --------------------------------------------------------------------------

class Dates(unittest.TestCase):
    def test_every_day_from_2004_to_2035_reads_back_from_every_format(self):
        d = date(2004, 1, 1)
        while d.year < 2036:
            y, md = d.year - 1911, (d.month, d.day)
            for raw in (f"{y}/{md[0]:02d}/{md[1]:02d}", f"{y}.{md[0]}.{md[1]}", f"{y}年{md[0]:02d}月{md[1]:02d}日", f"{d:%Y/%m/%d}", f"{d:%Y%m%d}"):
                self.assertEqual(fd.parse_twse_date(raw), d.isoformat(), raw)
            self.assertEqual(mops.roc_date(f"{y}{md[0]:02d}{md[1]:02d}"), d.isoformat())
            d += DAY

    def test_every_day_the_shareholder_and_futures_windows_are_right(self):
        for i in range(366 * 9):
            d = DAY0 + i * DAY
            sat = date.fromisoformat(pages.holders_fresh_since(d))
            self.assertTrue(sat.weekday() == 5 and 0 <= (d - sat).days <= 6, d)
            first = fd.taifex_earliest(d)
            self.assertTrue(1095 - 2 <= (d - first).days <= 1096, d)

    def test_every_start_month_the_warmup_joins_on_without_a_gap(self):
        for y in range(2015, 2031):
            for m in range(1, 13):
                start = f"{y}-{m:02d}"
                first = f"{y - 1 - (m == 1)}-{(m - 2) % 12 + 1:02d}"          # 13 months before
                self.assertEqual(fs.warmup_months(start) + fd.month_range(start, f"{y + 1}-{m:02d}"), fd.month_range(first, f"{y + 1}-{m:02d}"))

    def test_every_weekday_an_unpublished_day_is_asked_again_by_three_later_runs(self):
        for i in range(366):
            d = DAY0 + i * DAY
            if d.weekday() > 4:
                continue
            asked = 0
            for k in range(1, 12):
                if (d + k * DAY).weekday() < 5:            # the cron runs Monday to Friday
                    with cache(d + k * DAY):
                        asked += fd.is_stale(f"{d:%Y%m%d}", {"_empty": True})
            self.assertGreaterEqual(asked, 3, d)

    def test_every_disposition_interval_from_1_to_99_minutes(self):
        one = "一二三四五六七八九"
        for n in range(1, 100):
            tens, ones = divmod(n, 10)
            cn = ("" if n < 10 else "十" if tens == 1 else one[tens - 1] + "十") + (one[ones - 1] if ones else "")
            for tok in (cn, str(n), str(n).translate(str.maketrans("0123456789", "０１２３４５６７８９"))):
                self.assertEqual(tables._parse_punish_interval(f"約每{tok}分鐘撮合一次"), n)

    @given(st.lists(st.integers(1, 12), min_size=1, max_size=12), st.lists(st.integers(0, 14), max_size=5))
    def test_delisted_means_more_than_six_missed_sessions_however_long_the_holidays(self, gaps, missed):
        cal = [iso(sum(gaps[:i])) for i in range(len(gaps) + 1)]
        for m in range(len(cal)):
            self.assertEqual(files.is_delisted(cal, cal[-1 - m]), m > files.DELISTED_AFTER_SESSIONS)
        self.assertFalse(files.is_delisted(cal, None))
        # The picker's rule for a file without the flag comes to the same
        ends = {"1000": 0, **{str(1001 + i): min(m, len(cal) - 1) for i, m in enumerate(missed)}}
        stock = lambda c: {"end": cal[-1 - ends[c]], "daily": [{"date": d, "close": 1} for d in cal[:len(cal) - ends[c]]]}  # noqa: E731
        with cache() as (d, _), patch.object(files, "OUT_DIR", d), patch.object(files, "built_codes", lambda: sorted(ends)), patch.object(files, "load_previous", stock):
            listed = {e["code"]: e.get("delisted", False) for e in files.write_index([])}
        self.assertEqual(listed, {c: m > files.DELISTED_AFTER_SESSIONS for c, m in ends.items()})


# --------------------------------------------------------------------------
# Caches
# --------------------------------------------------------------------------

class Caches(unittest.TestCase):
    REPLY = st.sampled_from([({"stat": "OK", "data": [1]}, "data"), ({"stat": "很抱歉，沒有符合條件的資料!"}, "none"), ({"stat": "查無資料"}, "none"),
                             ({"stat": "系統忙碌"}, "error"), ({"stat": "很抱歉，目前線上人數過多，請您稍候再試"}, "error"), ({}, "error")])

    @given(REPLY, st.sampled_from(["202611", "20261102"]))
    def test_a_passing_error_is_retried_and_never_cached(self, reply, key):
        body, kind = reply
        with cache(date(2026, 12, 24)) as (_, get), redirect_stderr(StringIO()):
            get.side_effect = [Resp(body)] * (fd.MAX_RETRIES if kind == "error" else 1) + [Resp({"stat": "OK", "data": [1]})]
            first = fd.fetch("X", "x", {}, key)
            second = fd.fetch("X", "x", {}, key)
        self.assertEqual(first is None, kind == "error")
        self.assertEqual(bool(second.get("_empty")), kind == "none")
        self.assertEqual(get.call_count, fd.MAX_RETRIES + 1 if kind == "error" else 1)

    @given(st.sampled_from([5, 13, 24]), st.sampled_from(['{"stat": "OK"}', '{"stat": "O', "[]", ""]))
    def test_a_cache_file_is_deleted_only_for_what_is_in_it(self, errno, text):
        with cache() as (d, _):
            path = os.path.join(d, "a.json")
            fd.write_atomic(path, text)
            with patch.object(fd, "open", side_effect=OSError(errno, "x"), create=True):
                self.assertIsNone(fd.read_cache(path))
            self.assertTrue(os.path.exists(path))
            self.assertEqual(fd.read_cache(path), {"stat": "OK"} if text.endswith("}") else None)
            self.assertEqual(os.path.exists(path), text.endswith("}"))

    @given(st.integers(30, 60), st.booleans())
    def test_futures_months_outlive_the_retention_window(self, months_ago, held):
        y, m = divmod(2026 * 12 + 11 - months_ago, 12)
        ym, rows = f"{y}{m + 1:02d}", {f"{y}-{m + 1:02d}-01": {"foreign": 1}}
        old = date(y, m + 1, 28) + timedelta(days=4) <= fd.taifex_earliest(date(2026, 12, 24))
        with cache() as (_, _get), patch.object(fd, "_taifex_get", side_effect=OSError("down")), redirect_stderr(StringIO()):
            if held:                                    # last fetched before the month ended
                fd.write_atomic(fd._cache_path(fd.TAIFEX_ENDPOINT, ym), json.dumps({"rows": rows, "_fetchedOn": f"{y}-{m + 1:02d}-20"}))
            got = fd.fetch_futures_month(ym, today=date(2026, 12, 24))
            asked = fd._taifex_get.call_count
        self.assertEqual(got, rows if held else {})
        if old:
            self.assertEqual(asked, 0)


# --------------------------------------------------------------------------
# Text and small formats
# --------------------------------------------------------------------------

class Text(unittest.TestCase):
    cell = st.one_of(st.none(), st.integers(0, 10 ** 6))
    broker = st.fixed_dictionaries({"name": st.text(max_size=5), "buy": cell, "sell": cell, "net": cell, "pct": cell})

    @given(st.fixed_dictionaries({"updated": st.just("2024-01-02"), "buy": st.lists(broker, max_size=4),
                                  "sell": st.lists(broker, max_size=4), "totalBuy": cell, "totalSell": cell}))
    def test_broker_tables_survive_compacting(self, b):
        self.assertEqual(pages.expand_brokers(b["updated"], json.loads(json.dumps(pages.compact_brokers(b)))), b)

    @given(st.text(max_size=80), st.integers(1, 40))
    def test_squeeze_is_stable_and_within_its_limit(self, s, limit):
        out = mops.squeeze(s, limit)
        self.assertLessEqual(len(out), limit)
        self.assertEqual(mops.squeeze(out, limit), out)

    @given(st.integers(-10 ** 9, 10 ** 9), st.integers(0, 4))
    def test_numbers_read_back_through_commas(self, n, d):
        self.assertEqual(fd.parse_num(f"{n / 10 ** d:,.{d}f}"), n / 10 ** d)

    @given(st.one_of(st.text(alphabet="0123456789.-+()eE_, naif", max_size=12), st.sampled_from(["nan", "inf", "-Infinity", "1_000", "(-5)", "(5)", "1e3", "٣"])))
    def test_parse_num_is_a_finite_plain_number_or_none(self, s):
        v = fd.parse_num(s)
        if v is not None:
            self.assertTrue(math.isfinite(v))
            self.assertFalse(set(s.lower()) & set("_naife"))
        if s.strip().startswith("(") and v is not None:
            self.assertLessEqual(v, 0)

    def test_every_time_of_day_reads_back_and_nothing_else_does(self):
        for n in range(86400):
            h, m, s = n // 3600, n // 60 % 60, n % 60
            want = f"{h:02d}:{m:02d}:{s:02d}"
            if n >= 60:                                 # the feed drops leading zeros
                self.assertEqual(mops.clock(str(h * 10000 + m * 100 + s)), want)
            self.assertEqual(mops.clock(f"{h}:{m:02d}:{s:02d}"), want)
            if not s:
                self.assertEqual(mops.clock(f"{h}:{m:02d}"), want)
        for bad in ("240000", "126000", "120060", "999999", "25:00", "8:60", "12", "", None, "8:3", "1:2:3:4"):
            self.assertIsNone(mops.clock(bad), bad)

    @given(st.lists(st.sampled_from(["</", "<", "/", "script", "SCRIPT", "ScRiPt", ">", " ", "a"]), max_size=12).map("".join))
    def test_inlined_js_never_closes_its_tag_and_means_the_same(self, js):
        out = bundle.safe(js)
        self.assertNotIn("</script", out.lower())
        self.assertEqual(out.replace("<\\/", "</"), js)

    @given(st.lists(st.sampled_from([5, -5, 0, None]), min_size=1, max_size=6), st.integers(0, 200), st.sampled_from([5, -5]))
    def test_a_streak_is_as_long_as_it_is(self, before, n, v):
        rows = [{"date": iso(i), "close": 10.0, "volume": 1, "foreign": x, "trust": x} for i, x in enumerate(before + [0] + [v] * n)]
        got = screener.summarize({"code": "1101", "daily": rows})
        self.assertEqual((got["fStreak"], got["tStreak"]), (n if v > 0 else -n,) * 2)


# --------------------------------------------------------------------------
# One rule, two languages
# --------------------------------------------------------------------------

JS = """
const root = process.argv[1], C = require(root + "/web/js/conditions-core.js"), B = require(root + "/web/js/backtest.js");
const { capSeries } = require(root + "/pipeline/conditions.js");
const cal = s => new Map(s.daily.map((r, i) => [r.date, i]));
let text = ""; process.stdin.on("data", d => text += d).on("end", () => console.log(JSON.stringify(JSON.parse(text).map(s => ({
  events: C.shareEvents(s).map(e => [new Date(e.t).toISOString().slice(0, 10), e.ratio]),
  cap: Array.from(capSeries(s, s.daily, cal(s), s.daily.length)).pop(), rows: B.restore(s, true) })))));
"""


DETECT = """
const { detectEpisodes } = require(process.argv[1] + "/web/js/detect.js");
let text = ""; process.stdin.on("data", d => text += d).on("end", () => console.log(JSON.stringify(JSON.parse(text).map(([rows, th, mode, tol]) =>
  detectEpisodes(rows, th, mode, { tol }).map(e => [e.peakIdx, e.troughIdx, e.recoverIdx, e.endReason])))));
"""


class TwoLanguages(unittest.TestCase):
    def test_the_page_and_the_export_find_the_same_corrections(self):
        rnd, cases = random.Random(20261224), [[[{"date": iso(i), "high": h, "low": 40, "close": 40} for i, h in enumerate((43, 44))], 0.05, "intraday", 0]]
        for _ in range(3000):
            bars = [(rnd.randint(40, 160), rnd.randint(0, 15)) for _ in range(rnd.randint(1, 60))]
            cases.append([[{"date": iso(i), "high": lo + up, "low": lo, "close": lo + up // 2} for i, (lo, up) in enumerate(bars)],
                          rnd.choice([0.05, 0.07, 0.1, 0.15]), rnd.choice(["intraday", "close"]), rnd.choice([0, 0.01, 0.03, 0.05, 0.3])])
        r = subprocess.run([os.environ.get("NODE", "node"), "-e", DETECT, ROOT], input=json.dumps(cases), capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stderr)
        for case, js in zip(cases, json.loads(r.stdout)):
            self.assertEqual([[e["peakIdx"], e["troughIdx"], e["recoverIdx"], e["endReason"]] for e in export.detect_episodes(*case)], js)
        self.assertEqual(len(json.loads(r.stdout)[0]), 2)          # 43/40 then 44/40: one ends, the next starts

    @staticmethod
    def stock(rnd):
        px, daily, n = 50.0, [], rnd.randint(2, 61)
        for i in range(n):
            px = round(px * rnd.uniform(0.92, 1.08), 2)
            daily.append({"date": iso(i * 3), "open": px, "high": round(px * 1.02, 2), "low": round(px * 0.98, 2), "close": px, "volume": rnd.randint(0, 9999),
                          **{k: rnd.choice([None, rnd.randint(-999, 999)]) for k in ("foreign", "trust", "dealer", "mainForce", "marginBalance", "marginChange")}})
        when = lambda: iso(rnd.randint(1, 3 * n - 3))  # noqa: E731
        return {"code": "1", "daily": daily, "start": daily[0]["date"], "end": daily[-1]["date"],
                "adjustments": [{"date": when(), "ratio": rnd.choice([0.4, 2, 10]), **rnd.choice([{}, {"sharesRatio": 0.5}])} for _ in range(rnd.randint(0, 2))],
                "dividends": [{"date": when(), "ratio": 1.03, **rnd.choice([{"kind": "息"}, {"kind": "權"}, {"kind": "權息", "sharesRatio": 1.05}, {"kind": "息", "sharesRatio": 1}])}
                              for _ in range(rnd.randint(0, 2))],
                "holders": [{"date": iso(i * 7), **rnd.choice([{"lots": 5000 + i}, {"holders": 100, "avgLots": 50.5}, {}])} for i in range(3 * (n - 1) // 7 + 1)]}

    def test_screener_and_backtest_agree_on_300_random_stocks(self):
        rnd = random.Random(20261224)
        stocks = [self.stock(rnd) for _ in range(300)]
        r = subprocess.run([os.environ.get("NODE", "node"), "-e", JS, ROOT], input=json.dumps(stocks), capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stderr)
        for s, js in zip(stocks, json.loads(r.stdout)):
            self.assertEqual(sorted([d, float(x)] for d, x in files.share_events(s)), sorted([d, float(x)] for d, x in js["events"]))
            lots = files.latest_lots(s)
            self.assertEqual(lots is None, js["cap"] is None, s)
            if lots:
                self.assertAlmostEqual(js["cap"] / (lots * 1000 * s["daily"][-1]["close"]), 1, places=9)
            for a, b in zip(screener.restored_tail(s), js["rows"]):
                for k in screener.PRICE + screener.LOT_FIELDS:
                    self.assertTrue(a[k] is b[k] is None or abs(a[k] - b[k]) <= (6e-5 if k in screener.PRICE else 0.5001), (k, a[k], b[k]))


class DisposalAndBreadthInvariants(unittest.TestCase):

    @given(st.integers(0, 30), st.integers(0, 30), st.integers(0, 30))
    def test_business_days_between_is_additive_and_skips_weekends(self, a, b, c):
        d1, d2, d3 = sorted([iso(a), iso(b), iso(c)])
        self.assertEqual(disposal.business_days_between(d2, d1), 0 if d1 < d2 else 0)
        self.assertEqual(
            disposal.business_days_between(d1, d2) + disposal.business_days_between(d2, d3),
            disposal.business_days_between(d1, d3),
        )
        # Fri -> Sun is 0 business days; Fri -> Mon is 1
        self.assertEqual(disposal.business_days_between("2026-12-11", "2026-12-13"), 0)
        self.assertEqual(disposal.business_days_between("2026-12-11", "2026-12-14"), 1)

    @given(st.lists(st.tuples(cents(1000, 50000), st.integers(-10, 10)), min_size=1, max_size=40))
    def test_breadth_counts_and_median_invariants(self, pairs):
        prev = {str(1100 + i): p for i, (p, _) in enumerate(pairs)}
        quotes = {}
        for i, (p, mv) in enumerate(pairs):
            code = str(1100 + i)
            c = round(p * (1 + mv / 100.0), 2)
            quotes[code] = [c, c, c, c, 100]
        quotes["0050"] = [50, 55, 50, 55, 1000]  # ETF excluded
        prev["0050"] = 50.0
        br = fd.compute_breadth_day(quotes, {}, prev)
        self.assertEqual(br["advancing"] + br["declining"] + br["flat"], len(pairs))
        self.assertLessEqual(br["limitUp"], br["advancing"])
        self.assertLessEqual(br["limitDown"], br["declining"])
        chgs = [(quotes[c][3] / prev[c] - 1) * 100 for c in prev if c != "0050"]
        self.assertGreaterEqual(br["medianChgPct"], round(min(chgs), 2) - 0.01)
        self.assertLessEqual(br["medianChgPct"], round(max(chgs), 2) + 0.01)


if __name__ == "__main__":
    unittest.main(verbosity=2)
