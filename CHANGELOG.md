# Changelog

Each release is a git tag. Dates are the day of the release's last change.

## v1.10.2 — 2026-12-29

- Update indices, stock prices, K-bars and the heatmap live during market hours, and open 大盤今日 / 個股籌碼 on a given day with `?date=`
- Polish the UI with a neutral dark theme, a compact 籌碼排行, a simpler heatmap toolbar, and no opening pop-up
- Make the heatmap and breadth chart easier to read: group tiny stocks into 其他 N 檔, match sector averages to the selected period, and split out 漲停 / 跌停 with single ±6% tails

## v1.10.1 — 2026-12-29

- Declutter mobile layouts across all 7 pages with progressive disclosure, compact controls, and mobile-default collapsed KPI detail sheet (`31e854c`)
- Add dynamic `/stock/:code` SEO routing via Cloudflare Pages Function (`functions/stock/[code].js`) with per-stock `<title>`, meta description, canonical URL, Open Graph/Twitter tags, `<base href="/">` injection, and graceful fallback
- Add dynamic `/sitemap.xml` (`functions/sitemap.xml.js`), `web/robots.txt`, structured JSON-LD + targeted SEO keywords across all 7 pages, and `TWF.stockUrl` / `TWF.stockCodeFromLocation` helpers preserving `file://` and localhost hash compatibility

## v1.10.0 — 2026-12-28

- Rebrand site to 台股籌碼透鏡 with a unified optical-lens icon across all 7 pages and an institutional quant opening pop-up modal on 大盤今日
- Migrate weekly shareholder distribution from `norway.twsthr.info` to official TDCC Open Data `1-5` CSV with immutable weekly snapshots and history-preserving incremental merge, removing all legacy TWSTHR scraping code
- Add 市場脈動 (`market.html`), standalone 櫃買指數 (`tpex.html`), sector heatmap, disposal forecast, full credit / SBL / day-trade metrics, institutional split & futures OI, cross-page watchlist, and 15:30 `--market-only` cron refresh
- Rework dashboard layout for faster loads, decouple CI deploys from data runs, add Hypothesis / Z3 property & invariant tests, and harden split / margin / price-limit handling plus TAIFEX OpenAPI fallback

## v1.9.3 — 2026-12-23

- Add live US index futures & semiconductor cards (`ES=F`, `NQ=F`, `SOXX`, `TSM`) to 大盤今日 via `/api/us-market` Pages Function proxy, with clickable 1D / 1H ECharts candlestick drawers and CLS-free skeleton loading
- Overhaul light-theme surfaces, borders, text, data colors, and dark-theme alert badges / hierarchy to meet WCAG AA contrast across all 5 pages, consolidating shared tokens into `common.css`
- Improve accessibility and mobile polish: unified `:focus-visible` rings, keyboard-sortable `<th>` buttons on 籌碼排行 and 全市場回測, 24px/44px touch targets, `dvh` scroll bounds, `prefers-reduced-motion`, `<main>` landmarks and skip links
- Upgrade ECharts to `6.1.0` (with SRI hashes and `outerBoundsMode: 'none'` stacked grid alignment) and jsdom to `31.3.0` (`npm audit`: 0 vulnerabilities), and add ESLint 10 + Ruff lint/syntax checks to `npm run lint` and CI

## v1.9.2 — 2026-12-23

- Fetch TWSE and TPEx daily PE / PB / dividend yield and monthly 注意 / 處置 alerts back to 2017 in parallel across two exchange threads, with per-family TPEx circuit breakers
- Add valuation columns, 低本益比 / 高殖利率 presets, PE < 15 and 注意／處置 / 排除處置 filters, and notice / disposition tags to 籌碼排行
- Replace the 自營商 KPI card on 個股籌碼 with a 成交量 · 估值 card, add header alert badges, an optional PE panel, and merged disposition bands on daily and weekly K charts

## v1.9.1 — 2026-12-22

- Adjust backtests and 籌碼排行 for dividends, delisted stocks since 2017 and adaptive Newey-West lags, with rolling quintiles and `--margin-only` rebuilds
- Drag 自選 stocks across groups, drag group headers to reorder, and assign group colors
- Show the latest 2 months of 月營收 and recent 重大訊息 on 個股籌碼, and route `./run.sh` fetches through `daily_update.sh`

## v1.9.0 — 2026-12-21: 市值分級與條件回測擴充

- Add 大型 / 中型 / 小型 / 微型 market-cap tiers: market cap on 個股籌碼, a size filter on 籌碼排行, and per-tier baselines in 條件回測
- Add a 10 / 5 / 3-year look-back window, a 成交量 condition, and a single-stock filter to 條件回測
- Sort 條件回測's ranking by 事件, 上漲機率, 平均超額, 正超額年數 or t
- Extend stock history back to 2017
- Show 自選 groups on 個股籌碼 as foldable sections

## v1.8.6 — 2026-12-18

- Remove the 單因子分析 section from 全市場回測 (`backtest.html`), keeping 條件回測 as the sole focus of the page

## v1.8.5 — 2026-12-18

- Click any broker row on 個股籌碼 to inspect its 60-day daily & cumulative net flow chart, and display top-15 主力集中度 %
- Add 日/週 K period switch, toggleable sub-panels (主力 / 融資 / 維持率 / 集保), custom search autocomplete popover, localStorage unit persistence, and keyboard shortcuts (`/`, `←`/`→`, `[`/`]`) to 個股籌碼

## v1.8.4 — 2026-12-18

- Add quick range buttons (3M / 6M / 1Y / 3Y / 全部) and optional 今日籌碼焦點 (market breadth and top foreign/trust buying and selling) to 大盤今日
- Add sticky table headers, multi-condition chip filters, 5-day return column, localStorage unit persistence, `#codes=` list view, and CSV export to 籌碼排行
- Add in-page section jump, new-only & sort filters with a direct link to 籌碼排行, and horizon/direction/expand controls on the significance ranking in 全市場回測

## v1.8.3 — 2026-12-18

- Align 修正波段 phone layout with the bottom tab bar, responsive context strips, folded footer notes, and a back link to 大盤今日
- Give subplot titles breathing room above top Y-axis ticks on both the market and stock charts
- Share horizontal touch-swipe panning with the stock K chart on phones

## v1.8.2 — 2026-12-18

- Find ETFs from the 籌碼排行 search whatever 類型 is set to, and say which ranking or filter hides a match, with one tap to show it
- Mark the mean as a dot on 條件回測's 報酬分布, and drop the info cards from 單因子分析
- Show the version in the deploy footer, and move GitHub Actions to their Node 24 releases

## v1.8.1 — 2026-12-18

- Redesign the phone layout: tabs in a bottom bar, compact headers, folded notes, and denser cards so more data fits on screen
- Add a sticky bar to 個股籌碼 on phones with the close and section links, and show buy and sell brokers side by side
- Show 籌碼排行 presets as group tabs, highlight the ranked column, and highlight the chosen 條件回測 preset

## v1.8.0 — 2026-12-18: 條件回測

- Add 條件回測 to 全市場回測: pick 法人, 融資, 股價, 股東人數 and 大戶持股 conditions and read the up-probability and 5 / 20 / 60-day returns against all stocks, by year, with today's matches
- Rank every condition combination by significance, so one lucky combination reads against the rest
- Show 籌碼排行 holdings as a % of total issued lots, and 大戶持股 % on the stock page
- Measure 融資 % changes only from a base of 100 lots or more

## v1.7.1 — 2026-12-17

- Support multiple named 自選股 groups in the stock sidebar and account API (add, rename, switch, delete)
- Remove the 修正波段 tab from the top navigation; 修正波段 is now entered from the 大盤今日「距收盤歷史高點」tile
- Add 買超金額 / 賣超金額 presets (and 今日主力) to 籌碼排行

## v1.7.0 — 2026-12-17: MOPS filings and the daily update on GitHub Actions

- Switch the stock page's 法人 and 主力 net buying between 張, 億 and 佔均量 % to compare across stocks
- Add MOPS material news and monthly revenue to the daily export (`announcements`), refreshed on every `--export` run and by a new `--mops-only` morning run
- Follow every TW stock held in the export's watchlist, read from Portfolio-Tracker's `portfolio/latest.json`; holdings stay out of the public site
- Run the daily update on GitHub Actions with `web/data` in R2, dispatched by a Cloudflare Worker cron on weekdays plus a Saturday full run
- Warn when an exchange's quotes are missing after a run, so a stale stock page no longer passes silently

## v1.6.0 — 2026-11-24: 籌碼排行 and the daily export

- Add a 籌碼排行 page ranking every stock's latest chips
- Add MAs and a weekly K switch to the home chart, and swipe to pan it on phones
- Extend the market margin maintenance ratio back to 2017
- Add `update_data.sh --export`, writing each day's market summary as JSON to the daily-data repo
- Fix splits that resume trading the next session, and TAIFEX days listed with every desk at 0

## v1.5.1 — 2026-11-17

- Show how many stocks sit under the 130% margin call line in the 維持率 tile, with the ex-ETF balance beside 融資餘額
- Click a session on the home chart to read every tile as of that day

## v1.5.0 — 2026-11-11: 大盤今日 home page

- Add a 大盤今日 home page with the latest session and a half-year K + chip chart; 修正波段 moves to `drawdown.html`
- Fetch 外資台指期淨未平倉 from TAIFEX (about 3 years kept)
- Add `update_data.sh --margin-only` to patch in the evening's margin without a full rebuild

## v1.4.0 — 2026-11-04: Backtests and margin maintenance ratios

**Breaking.** `fetch_stocks.py` drops `--months` for `--start YYYY-MM`, anchoring history at 2022-01

- Add a factor backtest panel to the stock page and a whole-market 全市場回測 page (IC, quintile returns)
- Add the market margin maintenance ratio (融資維持率), with an 含/排除 ETF toggle
- Estimate each stock's maintenance ratio from its daily margin balance changes
- Add a 240-day moving average to the stock K chart

## v1.3.1 — 2026-10-25

- Track the top 200 stocks by trading value for broker data
- Split the repo into `web/`, `pipeline/`, `config/`, `scripts/` and `tests/`, rename it TW Stock Flow, and use its `.venv`
- Stamp the deploy time and commit into both page footers

## v1.3.0 — 2026-10-23: Broker tracking and K-chart navigation

- Track the top 100 stocks with a year of broker history
- Pick dates from the stock K chart, add an MA legend, and drag or × to reorder and remove 自選 stocks
- Keep the K chart continuous across splits and capital reductions
- Show 修正波段明細 as compact cards on phones

## v1.2.2 — 2026-10-22

- Add TPEx (上櫃) stocks, and stop retrying TPEx for the whole run once it drops connections
- Add Google sign-in with a per-user 自選 list in a left column
- Default the stock page to 24 months and the index chart to the latest year, and always ship `stock.html`

## v1.2.1 — 2026-10-18

- Cover every TWSE-listed stock, with a search box
- Make the 大盤 / 個股 switch a prominent tab bar
- Keep per-stock data out of git

## v1.2.0 — 2026-10-18: Single-stock chip page

- Add the single-stock chip monitor page: K chart, 法人 per desk, margin, 主力 and broker tables
- Add a light/dark theme toggle to both pages

## v1.1.0 — 2026-10-18: Margin flow panels

- Add 融資增減 panels, a 三大法人 合計 option and a start-day picker to the flow charts
- Keep an episode's price, volume, flows and margin on one screen, and select it by clicking its overlay path
- Default the index chart to K 線 and 收復認定 to 嚴格; drop the 波段切分 rebound rule

## v1.0.0 — 2026-10-17: Live on Cloudflare Pages

- Deploy the dashboard to Cloudflare Pages
- Refresh the data daily with the `update_data.sh` cron wrapper

## v0.1.1 — 2026-08-17

- Add the `run.sh` launcher and trim the README

## v0.1.0 — 2026-08-01: TAIEX drawdown atlas

- Chart every correction wave since 2017 with turnover, 法人 flows and margin balance
- Add the underwater drawdown curve, the normalized episode overlay, and a ranking of the open correction against past ones
- Treat only genuine closes as recoveries, and refetch a month cached before it ended
