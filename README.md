# 台股籌碼透鏡 · 台股大盤修正波段與個股籌碼

**線上版：<https://tw-stock-flow.pages.dev>**

追蹤台股資金流向與籌碼結構的靜態儀表板，共五頁：

- **大盤今日**（`index.html`）：加權指數、成交金額、三大法人、融資餘額與維持率、外資台指期淨未平倉（期交所），及近半年 K 線籌碼圖。
- **修正波段**（`drawdown.html`）：2017 年以來加權指數的修正波段（峰谷法），疊加成交金額、三大法人、融資與維持率（由大盤今日「距收盤歷史高點」進入）。
- **個股籌碼**（`stock.html`）：全上市櫃股票與 ETF 的日 / 週 K、三大法人、融資、集保大戶、市值分級、近 2 個月月營收與重大訊息（可切換張 / 億 / 佔均量 %）；觀察清單與成交值前 450 名另含主力、主力集中度與券商分點 60 日流向追蹤。
- **籌碼排行**（`screener.html`）：全市場最新交易日籌碼排行（連買連賣、5/20 日買賣超、買賣超金額、主力、融資、大戶、量比），支援市值分級、多條件篩選、排序與 CSV 匯出。
- **全市場回測**（`backtest.html`）：條件回測（任選法人、融資、股價、成交量、股東人數、大戶持股條件與市值分級，看之後 5 / 20 / 60 日的上漲機率與報酬、逐年表現與顯著性排行；可切換 10 / 5 / 3 年回測期間與單一個股篩選）。

資料全取自證交所、櫃買中心、期交所等公開來源；**不使用模擬資料**，缺漏一律 `null` 留白，抓不到即報錯。本專案僅呈現歷史籌碼變化，不構成投資建議。

![儀表板截圖](docs/screenshot.png)

```
pipeline/fetch_data.py            → web/data/taiex-daily.{json,js} → web/index.html, web/drawdown.html
pipeline/fetch_stocks.py          → web/data/stocks/*.js           → web/stock.html
pipeline/screener.py              → web/data/screener.js           → web/screener.html
pipeline/build_market_backtest.js → web/data/market-backtest*.js   → web/backtest.html
pipeline/fetch_announcements.py   → web/data/raw/mops/*.json, web/data/stocks/mops/*.js → web/stock.html, export_daily.py
pipeline/export_daily.py          → $DAILY_DATA_DIR/market/*.json  → 每日簡報 app（私有 repo）
```

> 程式碼與註解一律使用英文，介面與本文件使用中文。

## 快速開始

```bash
pip install -r requirements.txt   # requests；--export 另需 jsonschema
./run.sh                          # 增量抓取資料並啟動 http://localhost:3001
./run.sh --no-fetch               # 跳過抓取，直接預覽現有資料
./run.sh deploy                   # 發佈到 Cloudflare Pages（需先 wrangler login）
```

- 原始回應快取在 `web/data/raw/`（首次全量抓取大盤約 110 分鐘、個股約 3 小時；之後每日增量僅數分鐘）。
- `web/index.html` 可直接以 `file://` 開啟；`python3 pipeline/bundle.py` 可打包單檔離線 HTML 至 `dist/`。
- `./run.sh deploy` 先以 `scripts/optimize_site.js` 處理暫存副本：資料檔改為欄位壓縮（逐檔解回比對一致才採用）、回測表依期間與市值規模切檔按需載入、頁面引用的檔案改用含內容雜湊的檔名（`h/`）長期快取。`web/` 本身不變；此步驟失敗時改以原始檔部署。
- `web/data/stocks/` 不進 git，新 clone 需先執行 `python3 pipeline/fetch_stocks.py` 才會產生個股資料。

## 每日更新與雲端排程

### 更新腳本

`scripts/daily_update.sh` 依序抓大盤、個股、MOPS 公告（月營收與重大訊息）並重建全市場回測，含檔案鎖、日誌輪替（`fetch.log`）與失敗通知。`./run.sh` 啟動前也跑它。排程由下方 GitHub Actions 執行，抓完資料再另外部署；本機要做同樣的事（含部署）：

```sh
scripts/daily_update.sh --bundle --deploy                          # 19:00 與週六 12:00（full）
scripts/daily_update.sh --margin-only --bundle --deploy --export   # 21:00（margin）
```

旗標：`--bundle`（重打包）、`--deploy`（部署，可用 `CF_PAGES_PROJECT` 覆寫專案名）、`--export`（輸出每日摘要至私有 `daily-data` repo）、`--margin-only`（20:45 融資公布後補抓並重建全市場回測）、`--start YYYY-MM`、`--quiet`。

### GitHub Actions + Cloudflare R2 + Worker Cron

`.github/workflows/update.yml` 透過 `workflow_dispatch`（`full` / `margin`）執行，`scripts/r2_sync.sh` 以 `rclone copy`（不刪檔）將 `web/data/` 同步至 R2 bucket `tw-stock-flow-bucket`。

推送到 main 後，`.github/workflows/ci.yml` 自動部署：`deploy` job 與 `test` job 同時開始，先還原 `web/data/` 快取、從 R2 補差異（`r2_sync.sh pull --site`，只讀不回寫）並整理好檔案，測試通過才上傳（`DEPLOY_GATE`）。

CI 不等進行中的 `update.yml`，兩邊靠 `scripts/ci.sh` 避免互相蓋掉：`update.yml` 部署前先換成 main 上最新且測試通過的程式；資料推上 R2 後，若期間 CI 也在 main 跑過，就再觸發一次 `ci.yml`，以新程式加新資料重新部署。找不到測試通過的程式時 `update.yml` 自己不部署，資料照樣推上 R2，改由 `ci.yml` 測試通過後發布。

為避開 GitHub Actions `schedule` 尖峰延遲與漏跑，排程由 `worker/` 內的 Cloudflare Worker Cron Trigger（`tw-stock-flow-cron`，週一至五 UTC 11:00 / 13:00，即台北 19:00 / 21:00；另於週六台北 12:00 跑一次 `full`，更新每週集保股權分散開放資料並重算全市場回測）呼叫 GitHub API 觸發 `workflow_dispatch`：

```bash
cd worker
npx wrangler deploy
npx wrangler secret put GITHUB_TOKEN   # fine-grained PAT，僅需本 repo 的 Actions: Read and write
```

- 本機 `.env`：`CLOUDFLARE_ACCOUNT_ID`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`（選用 `DAILY_DATA_DIR`）
- Actions Secrets：上述三項加上 `CLOUDFLARE_API_TOKEN`、`DAILY_DATA_TOKEN`

### 每日摘要匯出（`--export`）

`pipeline/export_daily.py` 離線讀取管線產出（含 `pipeline/fetch_announcements.py` 抓取的 MOPS 重大訊息與月營收），輸出 `market/<as_of>.json` 與 `market/latest.json` 至私有 `daily-data` repo，並以該 repo 的 `tools/validate.py` 驗證後自動 commit / push（失敗只記警告，不影響部署）。

```bash
DAILY_DATA_DIR=~/daily-data python3 pipeline/export_daily.py           # 最新交易日
DAILY_DATA_DIR=~/daily-data python3 pipeline/export_daily.py --days 7  # 回補近 7 個交易日
```

- 涵蓋欄位：`taiex`、`institutional`、`margin`、`futures`、`drawdown`、`watchlist`、`screener_highlights`、`announcements`、`staleness_days`。
- `watchlist` 合併 `config/stocks.txt` 與 `portfolio/latest.json` 中的台股持股；持股僅寫入私有摘要，不影響公開站台。

## 資料來源與核心規則

| 類別 | 來源 | 頻率 | 起始日 |
|---|---|---|---|
| 大盤指數、成交、法人、融資與維持率 | TWSE（`MI_5MINS_HIST`、`FMTQIK`、`BFI82U`、`MI_MARGN`） | 月 / 日 | `2017-01-03` |
| 外資台指期淨未平倉 | 期交所（TAIFEX；下載頁被擋時改用 OpenAPI 補最近一日） | 日（近 3 年） | `2023-11-13`（滾動保留近 3 年） |
| 個股行情、法人、融資 | TWSE（`MI_INDEX`、`T86`、`MI_MARGN`）、TPEx（`otc`、`dailyTrade`、`margin/balance`） | 日（全市場） | `2017-01-03`（維持率以 2016 年前置暖機；估計貸款仍有過半來自期初假設者留空） |
| 個股估值（本益比、淨值比、殖利率） | TWSE（`BWIBBU_d`）、TPEx（`peQryDate`） | 日（全市場） | `2017-01-03` |
| 注意股、處置股 | TWSE（`announcement/notice`、`punish`）、TPEx（`bulletin/attention`、`disposal`） | 日（按月快取，每日重抓當月） | `2017-01-03` |
| 除權息、分割與減資 | TWSE（`TWT49U`、`TWT49UDetail`、分割 / 減資）、TPEx（`exDailyQ`、`revivt`）；其餘分割以當日公布的參考價還原（TWSE `MI_INDEX` / `TWT84U`、TPEx `otc`） | 日（全市場） | `2017-01` 起 |
| 集保股東與大戶（>400 / >1000 張） | [臺灣集中保管結算所（TDCC 開放資料 `1-5`）](https://opendata.tdcc.com.tw/getOD.ashx?id=1-5) | 週（全市場單檔 CSV，增量留存） | `2023-09-08`（既有歷史週檔保留，每週六增量併入） |
| 主力與券商分點前 15 名 | [富邦 e-Broker](https://fubon-ebrokerdj.fbs.com.tw/) | 日（觀察清單 + 前 450 名） | 近 12 個月（舊快取保留最早至 `2024-11-01`；5/20 日表僅最新交易日） |
| 重大訊息、月營收 | 證交所 / 櫃買中心 OpenAPI（`t187ap04`、`t187ap05`） | 每日併入 | 月營收近 2 個月、重訊近 60 天 |

- **修正波段**（`web/js/detect.js`）：預設 7% 門檻、收盤價、嚴格收復前高才算一波結束（頁面可即時調整）。提供大盤融資維持率（130% 追繳線）與排除 ETF 視角。
- **個股與排行**（`fetch_stocks.py` / `screener.py`）：單位一律為張；自動依上市櫃事件還原分割與減資 K 線，回測與排行報酬另還原除權息。支援 `--start`、`--refresh-top`（重排 `config/top450.txt`）、`--watchlist-only`、`--stocks 2454` 等選項。
- **全市場條件回測**（`pipeline/conditions.js` → `market-backtest.js`）：預先計算 1,215 組條件組合（法人、融資、股價、成交量、股東人數、大戶持股），各再分 5 種市值規模；涵蓋 2017 年以來所有曾掛牌之上市櫃普通股（含已下市股，消除存活者偏差），報酬已還原分割、減資與除權息。事件為條件開始成立日；只納入 20 日均成交值 ≥ 2,000 萬、股價 ≥ 10 元的股票；超額報酬扣除同日全體平均，t 值以日曆時間組合（Newey-West）計算。10 / 5 / 3 年回測期間各自計算；10 年留在 `market-backtest.js`，其餘寫成 `market-backtest-5y.js`、`-3y.js`，切換時才載入。個股・篩選在瀏覽器裡用同一套規則（`web/js/conditions-core.js`）算出單一股票的事件，比較對象是 `market-backtest-pool.js` 的每日全市場平均報酬。

## 帳號與自選（Google 登入）

`stock.html` 支援 Google 登入以跨裝置同步個人自選（支援多群組折疊、群組顏色、拖曳排序群組與個股、跨群組拖曳移動；不影響站方追蹤清單與分點抓取）。後端為 Cloudflare Pages Functions（`functions/api/[route].js` → `server/account.mjs`）+ D1，未設定時頁面自動隱藏登入功能。

1. 在 Google Cloud Console 建立 Web OAuth 用戶端 ID，設定「已授權的 JavaScript 來源」（如 `https://tw-stock-flow.pages.dev`）並發布同意畫面。
2. 建立 D1：`npx wrangler d1 create tw-stock-atlas`（資料表於首次請求自動建立）。
3. 在 Cloudflare Pages 設定綁定 D1（變數名 `DB`）與環境變數 `GOOGLE_CLIENT_ID`。
4. 執行 `./run.sh deploy`。本機測試：`npx wrangler pages dev web --d1 DB=local --binding GOOGLE_CLIENT_ID=<ID>`。

## 測試

```bash
npm install   # jsdom + echarts + fast-check（未安裝時相關測試會 SKIP）
.venv/bin/pip install -r tests/requirements.txt   # hypothesis + z3，性質測試與證明用（未安裝時 SKIP）
mkdir -p web/data/raw && cp -r tests/fixtures/raw/. web/data/raw/  # 新 clone 跑 Python 測試前先複製快取範例
npm test      # 執行全部 JS / Python 測試；node tests/js/run.js <keyword> 可篩選套件
```

涵蓋波段偵測（`detect`）、回測與全市場彙總（`backtest`、`market`、`conditions`）、部署與排程（`deploy`、`cron`、`ci`）、離線打包（`bundle`）、部署最佳化前後頁面一致（`optimize`）、帳號 API（`account`）、五個頁面的 jsdom 渲染測試，以及 Python 抓取 / MOPS / 每日匯出測試（`tests/py/`）與真實資料驗證（`scripts/verify.js`）。修過的 bug 都有對應的性質測試（`prop`），系統隱含的不變量、證明與已知限制見 [`tests/INVARIANTS.md`](tests/INVARIANTS.md)。

## 目錄結構

```
web/               靜態網站與部署根目錄（五頁 HTML、css/、js/、data/）
pipeline/          Python 資料管線（大盤、個股、排行、MOPS、每日匯出、離線打包）與全市場回測腳本
config/            stocks.txt（觀察清單）、top450.txt（成交值前 450 名）
functions/api/     Cloudflare Pages Functions 動態路由（實作於 server/account.mjs）
worker/            Cloudflare Worker Cron Trigger（呼叫 GitHub workflow_dispatch）
scripts/           daily_update.sh（排程更新）、ci.sh（CI 與資料更新的部署協調）、optimize_site.js（部署前的載入最佳化）、r2_sync.sh（R2 同步）、verify.js（資料驗證）
tests/             JS（tests/js/）與 Python（tests/py/）測試套件
run.sh             本機啟動與部署入口
```
