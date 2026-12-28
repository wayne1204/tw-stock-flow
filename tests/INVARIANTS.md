# Properties and invariants

Four suites, all run by `npm test` (`node tests/js/run.js prop` for these alone):

| | past bug fixes, as properties | invariants |
|---|---|---|
| JavaScript | `js/prop-fixes.test.js`, `js/prop-pages.test.js` | `js/prop-invariants.test.js` |
| Python | `py/prop_fixes_test.py` | `py/prop_invariants_test.py` |

Every invariant below holds and is asserted. To record a defect that is not fixed yet, pin its
smallest case with `P.counterexample` (`js/prop.js`): that test passes while the defect is there
and goes red the day it is gone.

Inputs are the same on every run. To look for new failures: `PROP_SEED=random PROP_SCALE=20` (JS),
`HYPOTHESIS_PROFILE=explore` (Python).

## Known limits

| | |
|---|---|
| A split's ratio is an estimate until its reference price has been fetched | Marked 依價格推算 on the page and replaced by a later run. Exact up to 4:1, off by one up to 13:1, further off above that (14:1 opening limit-down reads as 16:1); 2.5:1 is not recognised at all |
| A split no exchange table lists is taken only at a whole or half ratio | All 28 known are. A reference price that drifted to exactly such a ratio without trades would pass |
| Limit prices use the stock tick table | An ETF's finer ticks can make a price just inside its limit read as locked. ETFs are not in the market backtest |
| A stock's margin loan is estimated, not published | On the TWSE stocks together it is within 2.4% (median) of the published total, 12% on 1 day in 20 |

## Once false

Each was assumed by the code, refuted, and then fixed. The invariant is now a test.

| Now holds | What broke it |
|---|---|
| A split is found and its ratio exact (`infer_splits`, with the reference price) | Stored wrong: 3086, 5278, 5904, 6548 (10:1 as 9:1) and 8101 (1:5 as 1:6). Never found: 6548 2022-09-05 (2.5:1) and 8932 2026-03-09 (2:1, reopened limit-down) |
| Only a moved reference price makes a split | 00863B 2020-03-09, one stray opening print, stored as 2:1; 00672L 2020-03-20, a 反分割 of ratio 1 |
| and only by a whole or half ratio (`_ratio`) | Without trades the reference follows the quotes: 5205 2020-07-02, 13.95 → 10.25, stored as 1.36:1. Eleven such events on 00643K, 3073, 4415, 5205, 6103, 6131, 6236 |
| A listed event is applied once (`adjust_events`) | 5345: dated 2019-09-30, a typhoon closure, and inferred again on 10-01 |
| A stock is labelled and financed by the exchange it is on that day (`exchange_on`) | 21 stocks that moved from TPEx to TWSE stayed TPEx, their maintenance ratio about a fifth too high; 6423 moved the other way |
| Today's position starts from yesterday's (`MarginBook`) | 1799 back from a balance of 0: 48,400%. Restated balances: 1530 on 2020-12-07, 341 lots → 92 → 342 |
| A ratio is shown only when at most half its loan is the opening guess | After 60 sessions 60% of stocks were still over half; hence the year of warm-up |
| The evening margin patch gives what a full build would (`patch_margin`) | It had no warm-up; the file now carries the book as it was before the last session |
| A locked limit is seen, at any price (`lockedUp`, `lockedDown`) | +9.48% after a close of 91.8 or 927: 2337, 2360, 6144, 6576, 6640. The old ±9.5% cut-off also took prices a tick or more inside the limit |
| Delisted means more than six missed *sessions* | Calendar days counted Lunar New Year |
| A passing error is retried and never cached (`fetch`) | A busy reply for a closed month was stored as "no data" for good |
| A cache file is deleted only for its contents (`read_cache`) | Too many open files deleted a good one |
| Futures months outlive TAIFEX's three years | One last fetched before it ended returned `{}` |
| The session that ends a correction can start the next; a tolerance is under the threshold (`detect.js`, `export_daily.py`) | High/low 43/40 then 44/40. No change to the index since 2017, at any setting on the page |
| A traded session keeps a volume above 0; averages count sessions with a figure; packing is lossless for any number | 1 lot before a 0.4 reduction; a missing session divided by 5; 16-digit figures |
| Small formats | `capText(9999.9)` 10,000 億; `sgn` +0.00; `parse_num` nan and (-5); `clock` 8:30; `bundle.safe` `</SCRIPT>`; streaks stopped at 61 |

## Proved

**Z3 on the pipeline's own functions.** `prove()` runs the real code on unknowns and follows every
path. Prices and lots are exact reals; float rounding is not covered.

| Claim | Requires |
|---|---|
| `MarginBook`: a loan is never negative, and is above 0 exactly when lots are; the guess is part of it | any published previous balance |
| Repaying keeps the average cost; borrowing moves it towards today's price | previous balance = yesterday's lots |
| A split keeps the loan; a restated balance keeps the average cost | lots change by 1.25 or more, price within ±10% |
| Two different opening guesses differ in the guess alone | previous balance = yesterday's lots |
| The ratio does not depend on the unit of price; a new position starts at 1 / financing rate | |
| `infer_splits`: any ratio `_ratio` accepts, from 1.4 up, is found, and is last close / reference price | reference price, opening within ±10% |
| No opening, however wild, makes a split | reference price within 1.25 of the last close |
| An ordinary ±10% session is never a split | |
| Without a reference price: exact up to 4:1, off by one up to 13:1, and says it is an estimate | opening above −1/11 |
| `detect_episodes`: order, depth, trough and peak are right | **bounded**: every series of up to 5 closes, tolerance 0 or 3%, any threshold above it |

The margin claims cover one session from any state, so by induction any history.

**Every case tried**

- Backtest: cell id ↔ states (6,075); limit prices equal the exchanges' rule for every price from NT$0.10 to 20,000; look-back windows for every day of 2024–2032; size tiers match in the browser and the backtest.
- `tCnt` (Uint16) holds 2,184 stocks when no halt defers an exit; there are 2,126 today.
- Dates: every day of 2004–2035 in each exchange format; TDCC and TAIFEX windows; warm-up months join without a gap; an unpublished day is asked again by at least three later runs; 1–99 minute intervals.
- Constants written in more than one place agree: delisting sessions, TDCC lag window, 130% line, margin base, group colours and limit, version and changelog, drawdown threshold.

**Random inputs only (evidence, not proof):** the market table's totals, Newey-West, quantiles,
Spearman, weekly bars, packing, undoing the price tick in a split ratio (exact for whole and half ratios), 今日焦點, stored groups, sign-in tokens, US cards, and
Python/JavaScript agreement on restored prices, share events and market cap.

## Bug fixes

Each test name starts with its commit.

| Commit | Property |
|---|---|
| dbf00b0 | A gap prints as —; a partial fetch never shrinks the series |
| a1711ad | Each desk row counts once |
| ecbd4ce | A month is final only if fetched after it ended |
| f18021b | `newhigh` exactly when the old peak was cleared |
| 17cf00b, 037cf8f | Both TPEx layouts; only rows that add up; an unknown layout is no data |
| 5d77b7c | Every page ships, whatever has been built |
| 9fb556f | Offline after three failures in a row, per family |
| cf3aac5, 34d8969 | A split is found with or without a halt, and restores to the unsplit series; no reference price from an X row |
| ede2d3e | Atomic writes; a truncated cache is dropped; `esc` leaves no markup |
| 6b454d5 | Only a day with every desk at 0 is unpublished |
| ee3f0eb | `first_seen` is the first day seen |
| 747b79e | One bucket name everywhere |
| 1b1cb44 | Weekdays, Friday included, get both runs; cron days are names |
| 0b7e40e | Missing quotes name exactly the exchanges without a table |
| d85a1f2 | 融資 % needs a base of 100 lots |
| 99f79e2, 5fbde8b | Preset chips and the empty-table note, by random clicks |
| 009a34a | A swipe keeps the window inside the data and its width |
| 6a5b205 | A stock's promotion day does not move the tier it lands in |
| da4563e | Links survive a round trip; old six-part links still work |
| 49f24b2 | Entries and exits one could have traded; delisted holdings settle; dividends move prices, not lots; a change of tier is not an onset |
| a252319 | An ex-date on a closure day applies once |
| 1d835ed | Market cap uses `sharesRatio`; baselines carry no t |
| afff036 | An empty event detail is asked again |
| 05bbd15 | `--build-only` needs only the standard library |
| ed304d3 | A broker store is never lost; TDCC merge preserves history & bad replies wipe nothing; empty stores wipe nothing |
| 2b5ed9b, c524405 | Notices merge, dispositions keep the latest, a glitch never replaces a month; every interval from 1 to 99 |
| f06f2fb | Disposition bands are disjoint and cover exactly the disposed sessions |
| 665904f | A warmed-up history has a ratio from its first session |
| d9046c6 | US bars stay valid; the day's change is never taken from the chart's start |
| de1f39b | Packed files decode to the same data; `_headers` stays within 100 rules |
| 3a3f9b4 | A deploy uploads only once the latest attempt of `test` passed |

Without a property: a656882, 7e43abc, c8a0c79 and the title spacing in 009a34a (layout, needs a
real browser); 153907c (chart hit area, same); 43541bc (a CI timeout, replaced by 3a3f9b4); 7b31555
(its fix is itself a test, `bundle.test.js`).
