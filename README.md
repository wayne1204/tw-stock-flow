# 台股籌碼透鏡 · 台股大盤與個股籌碼分析

**線上版：<https://tw-stock-flow.pages.dev>**

追蹤台股資金流向與籌碼結構的靜態儀表板（5 個主分頁 + 2 個獨立詳情頁）：

- **大盤今日**（`index.html`）：美股期指與半導體即時報價、加權／櫃買指數、全市場漲跌幅分布、三大法人、融資融券與維持率、三大法人台指期淨未平倉、借券當沖與處置預警摘要。
- **市場脈動**（`market.html`）：官方產業流向（可展開成分股）、全市場三層產業熱力圖（可縮放與鑽取）、強弱勢股、信用與當沖、自營自行／避險與法人期現貨、注意處置預警與出關倒數。
- **個股籌碼**（`stock.html`）：全上市櫃股票與 ETF 日／週 K、三大法人（含自營拆分）、融資／融券／借券／當沖、外資持股、集保大戶、注意處置標記、MOPS 月營收與重訊；觀察清單與成交值前 450 名另含主力與券商分點 60 日追蹤。
- **籌碼排行**（`screener.html`）：全市場最新籌碼排行（法人連買賣、買賣金額、主力、信用、大戶、估值、警戒／處置標記），支援自選篩選、市值分級與 CSV 匯出。
- **全市場回測**（`backtest.html`）：1,215 組籌碼與價量條件回測（10 / 5 / 3 年期間、5 種市值規模、單股篩選）。
- **獨立詳情頁**：**櫃買指數**（`tpex.html`，由大盤今日「櫃買指數 · TPEx」進入）、**修正波段**（`drawdown.html`，由「距收盤歷史高點」進入）。

資料全取自證交所、櫃買中心、期交所、集保結算所等公開來源；**不使用模擬資料**，缺漏一律 `null` 留白。本專案僅呈現歷史籌碼變化，不構成投資建議。

![儀表板截圖](docs/screenshot.png)

```
pipeline/fetch_data.py            → web/data/taiex-daily.{json,js}  → index.html, tpex.html, drawdown.html, market.html
pipeline/fetch_stocks.py          → web/data/stocks/*.js, margin-call.js → stock.html, index.html
pipeline/screener.py              → web/data/screener.js            → screener.html, index.html, market.html
pipeline/market_pulse.py          → web/data/market-pulse.js        → market.html, index.html
pipeline/build_market_backtest.js → web/data/market-backtest*.js    → backtest.html
pipeline/fetch_announcements.py   → web/data/stocks/mops/*.js       → stock.html, export_daily.py
pipeline/export_daily.py          → $DAILY_DATA_DIR/market/*.json   → 每日簡報（私有 repo）
```

> 程式碼與註解一律使用英文，介面與本文件使用中文。

## 快速開始

```bash
pip install -r requirements.txt   # requests；--export 另需 jsonschema
./run.sh                          # 增量抓取資料並啟動 http://localhost:3001
./run.sh --no-fetch               # 跳過抓取，直接預覽現有資料
./run.sh deploy                   # 發佈到 Cloudflare Pages（需先 wrangler login）
```

- 原始回應快取在 `web/data/raw/`（首次全量抓取大盤約 110 分鐘、個股約 3 小時；每日增量僅數分鐘）。
- `web/index.html` 可直接以 `file://` 開啟；`python3 pipeline/bundle.py` 可打包單檔離線 HTML 至 `dist/`。
- `./run.sh deploy` 透過 `scripts/optimize_site.js` 壓縮欄位、按需切分回測表並雜湊命名靜態資產（`h/`）做長期快取；`web/` 本身不變，失敗則回退原始檔部署。
- `web/data/stocks/`、`screener.js`、`market-pulse.js` 不進 git，新 clone 需先執行 `python3 pipeline/fetch_stocks.py`。

## 每日更新與雲端排程

### 更新腳本

`scripts/daily_update.sh` 含檔案鎖、日誌輪替（`fetch.log`）與失敗通知，本機與雲端共用同一入口：

```sh
scripts/daily_update.sh --market-only --bundle --deploy            # 15:30（market：大盤＋MOPS）
scripts/daily_update.sh --bundle --deploy                          # 19:00 與週六 12:00（full）
scripts/daily_update.sh --margin-only --bundle --deploy --export   # 21:00（margin：融資／借券／外資持股＋回測＋匯出）
```

旗標：`--market-only`、`--margin-only`、`--no-backtest`、`--bundle`、`--deploy`（`CF_PAGES_PROJECT` 可覆寫專案名）、`--export`、`--start YYYY-MM`、`--quiet`。

### 各項 API 盤後公布時間（台北時間 UTC+8）

| 波段 / 時間 | 資料項目 | 上游來源 / 端點 | 負責腳本 |
|---|---|---|---|
| **第一波：大盤**<br>14:00–15:30（15:30 抓） | 加權日 K / 成交量 / 官方類股成交 | TWSE `MI_5MINS_HIST`、`FMTQIK`、`BFIAMU` | `fetch_data.py` / `exchange_tables.py` |
| | 櫃買指數（收盤 / 成交 / OHLC） | TPEx `tradingIndex`、`openapi/v1/tpex_index` | `exchange_tables.py` |
| | 三大法人大盤總額（含自營自行 / 避險） | TWSE `BFI82U`（~14:50–15:15） | `fetch_data.py` |
| | 三大法人台指期未平倉（多 / 空 / 淨） | TAIFEX `futContractsDateDown` / OpenAPI（~14:45–15:15） | `fetch_data.py` |
| **第二波：個股**<br>15:30–18:45（19:00 抓） | 上市 / 上櫃個股收盤與本益比殖利率 | TWSE `MI_INDEX`、`BWIBBU_d`；TPEx `dailyQuotes`、`peratio` | `exchange_tables.py` |
| | 上市 / 上櫃個股三大法人買賣超 | TWSE `T86`（~15:30–16:15）；TPEx `3insti/dailyTrade`（~16:00–17:30） | `exchange_tables.py` |
| | 上市 / 上櫃當日沖銷統計 | TWSE `TWTB4U`、TPEx `intraday/stat`（~17:00–18:00） | `exchange_tables.py` |
| | 注意股 / 處置股 / 全額交割 | TWSE `notice`、`punish`、`TWT85U`；TPEx 對應表、`tpex_cmode`（~18:10） | `exchange_tables.py` |
| | 富邦券商分點日報 & 5 / 20 日明細 | MoneyDJ `DJ_ZCO`、`DJ_ZCO_DAYS`（~18:00–18:30） | `stock_pages.py` |
| **第三波：信用與外資**<br>20:30–22:30（21:00 抓） | 上市 / 上櫃融資融券餘額 | TWSE `MI_MARGN`、TPEx `margin/balance`（~20:30–21:00） | `fetch_data.py` / `exchange_tables.py` |
| | 上市 / 上櫃借券賣出餘額 | TWSE `TWT93U`、TPEx `margin/sbl`（20:30 初版、22:30 二次更新） | `exchange_tables.py` |
| | 上市 / 上櫃外資持股比率 | TWSE `MI_QFIIS`、TPEx `qfii`（~20:30–21:30） | `exchange_tables.py` |
| **週 / 不定期 / 即時** | 集保大戶股權分散（>400 / >1000 張） | TDCC 開放資料 `1-5`（週五盤後、**週六**更新，增量留存） | `stock_pages.py` |
| | MOPS 重訊、月營收與公司產業別 | TWSE / TPEx OpenAPI `t187ap04`、`t187ap05`、`t187ap03` | `fetch_announcements.py` / `exchange_tables.py` |
| | 美股期指與半導體（ES / NQ / SOXX / TSM） | Yahoo Finance（前端每 15 秒即時打 `/api/us-market`，不走 Cron） | `server/us-market.mjs` |

### GitHub Actions + Cloudflare R2 + Worker Cron

- `.github/workflows/update.yml` 接受 `workflow_dispatch`（`market` / `full` / `margin`），透過 `scripts/r2_sync.sh`（`rclone copy`，不刪檔）將 `web/data/` 同步至 R2 bucket `tw-stock-flow-bucket`。
- 推送到 `main` 後，`.github/workflows/ci.yml` 平行跑 `test` 與 `deploy`（從 R2 只讀拉取站台資料，等 `test` 通過才上傳）。`scripts/ci.sh` 協調 `ci.yml` 與 `update.yml`，確保新程式與新資料不互相覆寫。
- Cloudflare Worker Cron（`worker/`，`tw-stock-flow-cron`）固定於週一至五 UTC `07:30` / `11:00` / `13:00`（台北 **15:30 `market` / 19:00 `full` / 21:00 `margin`**）與週六 UTC `04:00`（台北 **12:00 `full`**，更新每週 TDCC 開放資料並重算回測）觸發 `workflow_dispatch`：

```bash
cd worker && npx wrangler deploy && npx wrangler secret put GITHUB_TOKEN
```

- 本機 `.env`：`CLOUDFLARE_ACCOUNT_ID`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`（選用 `DAILY_DATA_DIR`）；Actions Secrets 另加 `CLOUDFLARE_API_TOKEN`、`DAILY_DATA_TOKEN`。

### 每日摘要匯出（`--export`）

`pipeline/export_daily.py` 離線整合大盤、法人、信用、期貨、波段、觀察清單、籌碼焦點與 MOPS 公告，輸出 `market/<as_of>.json` 與 `market/latest.json` 至私有 `daily-data` repo，經其 `tools/validate.py` 驗證後自動 commit / push（失敗僅記警告）。

## 核心計算規則

- **修正波段**（`web/js/detect.js`）：峰谷法，預設 7% 門檻、收盤價、嚴格收復前高；支援 130% 大盤融資維持率與排除 ETF 視角（2017 起算）。
- **除權息與分割還原**（`pipeline/exchange_tables.py`）：依 TWSE `TWT49U` / `TWT84U`、TPEx `exDailyQ` / `revivt` 與公布參考價還原分割減資 K 線，回測與排行報酬另還原除權息。
- **注意處置預警**（`pipeline/disposal.py`）：依交易所累計注意規則試算「明日再注意即處置」警戒（連 3 含第 1 款、連 5、10 日 6 次、30 日 12 次），並計算處置出關剩餘營業日與全額交割狀態。
- **全市場條件回測**（`pipeline/conditions.js`）：涵蓋 2017 年起全部上市櫃普通股（含已下市，消除存活者偏差），僅納入 20 日均成交值 ≥ 2,000 萬、股價 ≥ 10 元標的，以日曆時間組合（Newey-West）計算超額報酬與 t 值。

## 帳號與自選（Google 登入）

透過 `web/js/watchlist.js` 與 Cloudflare Pages Functions（`functions/api/[route].js` → `server/account.mjs`）+ D1，跨 `stock.html`、`screener.html`、`market.html` 同步個人自選與群組篩選（未設定時自動隱藏）。

1. 於 Google Cloud Console 建立 Web OAuth 用戶端 ID 並設定已授權來源。
2. 建立 D1：`npx wrangler d1 create tw-stock-atlas`（資料表於首次請求自動建立）。
3. 於 Cloudflare Pages 綁定 D1（變數名 `DB`）與環境變數 `GOOGLE_CLIENT_ID`，再執行 `./run.sh deploy`。

## 測試

```bash
npm install && .venv/bin/pip install -r tests/requirements.txt
mkdir -p web/data/raw && cp -r tests/fixtures/raw/. web/data/raw/
RUFF_REQUIRED=1 npm run lint && npm test   # node tests/js/run.js <keyword> 可篩選套件
```

涵蓋波段偵測、回測、部署／排程／R2 同步、離線打包、最佳化前後一致、帳號與美股 API、全部 7 頁 jsdom 測試、Python 管線與資料驗證（`scripts/verify.js`），以及 `fast-check` / `hypothesis` / `z3` 性質測試（不變量詳見 [`tests/INVARIANTS.md`](tests/INVARIANTS.md)）。

## 目錄結構

```
web/               靜態網站根目錄（7 頁 HTML、css/、js/、data/）
pipeline/          Python 資料管線與全市場回測建置腳本
config/            stocks.txt（觀察清單）、top450.txt（成交值前 450 名）
functions/api/     Cloudflare Pages Functions 路由
server/            Pages Functions 實作（account.mjs、us-market.mjs）
worker/            Cloudflare Worker Cron Trigger（觸發 update.yml）
scripts/           daily_update.sh、ci.sh、optimize_site.js、r2_sync.sh、lint.js、verify.js
tests/             JS（tests/js/）與 Python（tests/py/）測試套件
run.sh             本機啟動與部署入口
```
