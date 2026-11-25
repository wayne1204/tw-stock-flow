# TW Stock Flow · 台股大盤修正波段與個股籌碼

**線上版：<https://tw-stock-flow.pages.dev>**

追蹤台股的資金流向，分五頁：

- **大盤今日**（`index.html`）：最新交易日的加權指數、成交金額、三大法人買賣超、融資餘額 / 維持率、
  外資台指期淨未平倉（期交所，近 3 年），下方是近半年的 K 線與籌碼圖。
- **修正波段**（`drawdown.html`）：自 2017 年以來加權指數的每一次修正波段（峰谷法偵測），疊上成交金額、
  三大法人買賣超、融資餘額與大盤融資維持率。
- **個股籌碼**（`stock.html`）：所有上市櫃股票與 ETF 的日 K、三大法人、融資、股東結構；
  觀察清單與成交值前 200 名另有主力買賣超與券商分點。
- **籌碼排行**（`screener.html`）：全部上市櫃股票最新交易日的籌碼排成一張可排序的表：外資 / 投信連買連賣、
  近 5 / 20 日買賣超、主力、融資增減與維持率、大戶持股變化、量比。
- **全市場回測**（`backtest.html`）：個股頁回測面板的籌碼因子，彙總到全部上市櫃股票：
  個股 IC 分布、五分位平均報酬、逐月的橫斷面 IC。

資料全部來自證交所、櫃買中心等公開來源；**不使用任何模擬資料**，抓不到就報錯、網頁拒絕渲染。

![儀表板截圖](docs/screenshot.png)

```
pipeline/fetch_data.py     →   web/data/taiex-daily.{json,js}   →   web/index.html, web/drawdown.html
pipeline/fetch_stocks.py   →   web/data/stocks/*.js             →   web/stock.html
pipeline/screener.py       →   web/data/screener.js             →   web/screener.html
pipeline/build_market_backtest.js → web/data/market-backtest.js →   web/backtest.html
pipeline/fetch_announcements.py → web/data/raw/mops/*.json  →   export_daily.py
pipeline/export_daily.py   →   $DAILY_DATA_DIR/market/*.json    →   每日簡報 app（私有 repo）
```

> 程式碼與註解一律使用英文，介面與本文件使用中文。

## 快速開始

```bash
./run.sh                 # 增量抓取資料，再起本機伺服器 http://localhost:3001
./run.sh --no-fetch      # 跳過抓取，直接用現有資料
./run.sh deploy          # 發佈到 Cloudflare Pages（需先 wrangler login）
```

首次抓取約 110 分鐘（三大法人與融資只能逐日查詢，需遵守 rate limit）；之後原始回應都快取在
`web/data/raw/`，每天只補新交易日，數秒完成。`web/index.html` 也可直接以 `file://` 開啟。
`python3 pipeline/bundle.py` 會產生內嵌 ECharts 與資料的單檔離線版 `dist/taiex-today-standalone.html`（大盤今日）與 `dist/taiex-atlas-standalone.html`（修正波段）。

### 每日更新（cron）

`scripts/update_data.sh` 負責加鎖、日誌輪替（`fetch.log`）與失敗通知；證交所約 19:00 發佈籌碼資料：

```cron
0 20 * * 1-5 /path/to/tw-stock-flow/scripts/update_data.sh --bundle --deploy --quiet
0 21 * * 1-5 /path/to/tw-stock-flow/scripts/update_data.sh --margin-only --bundle --deploy --export --quiet
10 8 * * 1-5 /path/to/tw-stock-flow/scripts/update_data.sh --mops-only --export --quiet
```

只在融資公布後（約 20:45）的那一次加 `--export`，每日摘要一天只 commit 一份完整的資料。
早上 08:10 那行只補 MOPS 重大訊息與月營收（證交所開放資料一早更新前一日的重訊），趕在 08:30 的晨間簡報之前；
不抓大盤與個股，只重寫同一個 `as_of` 的摘要。

旗標：`--bundle` 重打包、`--commit` 資料有變才 commit、`--deploy` 發佈、`--export` 輸出每日摘要（見下方「每日摘要匯出」）、
`--margin-only` 只補當晚的融資（約 20:45 公布）、`--mops-only` 略過大盤與個股抓取（搭配 `--export` 只更新公告）、`--start YYYY-MM` 限縮抓取範圍。個股更新成功後會接著以 node 重建全市場回測（`NODE` 可指定路徑）。
部署只上傳 `web/` 底下頁面用到的檔案（五個頁面、`css/`、`js/`、`data/` 輸出）；
專案名稱可用 `CF_PAGES_PROJECT` 覆寫。

每日更新只在執行 cron 的那台機器（或下方的 GitHub Actions）上跑；兩者都沒跑，網站就停在上一次的資料。最新交易日落後超過 4 天時，
各頁標題下方會顯示「最新資料為 N 天前」。快取與輸出檔一律先寫暫存檔再改名，中途被中斷不會留下壞檔；
讀到損壞的快取會刪除並重抓。Python 只需要 `requests`；`--export` 另需 `jsonschema`（`pip install -r requirements.txt`）。

### 雲端執行（GitHub Actions + R2）

`.github/workflows/update.yml` 在 GitHub Actions 上跑同樣兩次排程（UTC 12:00 / 13:00 = 台北 20:00 / 21:00，
也可手動 `workflow_dispatch` 選 `full` 或 `margin`）。管線的全部狀態都在 `web/data/`，存放在 Cloudflare R2
bucket `tw-stock-flow-data`：先 `scripts/data_sync.sh pull`，再跑 `update_data.sh`，最後 `push`（抓取中途失敗也會 push，
保住已抓到的快取）。`data_sync.sh` 兩個方向都用 `rclone copy`，從不刪除任何一端的檔案；`check` 比對兩邊。
憑證讀環境變數，本機則從 `.env` 讀 `CLOUDFLARE_ACCOUNT_ID`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`。
Actions secrets：`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`DAILY_DATA_TOKEN`。

### 每日摘要匯出（`--export`）

`pipeline/export_daily.py` 把最新交易日濃縮成一份 JSON，寫進私有 repo `wayne1204/daily-data`，給每日簡報 app 讀取。
只讀管線已產生的檔案（`taiex-daily.json`、`screener.js`、`stocks/*.js`、`raw/mops/*.json`），**不另外連網**；`.js` 檔去掉賦值外殼後以 JSON 解析，不執行。

追蹤的股票 = `config/stocks.txt` + **目前持有的台股**。持股從同一個 daily-data clone 的 `portfolio/latest.json`
（Portfolio-Tracker 的匯出，`holdings` 列出全部持股；舊版只有前 10 大 `positions`，此時改用 `positions` + `alerts` 並在 `errors` 註明）讀取，
只取 `market: "TW"`、代號符合個股 / ETF 格式者。**持股只寫進這份私有摘要**：本 repo 與網站都是公開的，
所以持股不進 `config/`、不影響網站的觀察清單或分點抓取。

```bash
DAILY_DATA_DIR=~/daily-data python3 pipeline/export_daily.py   # 或 --out DIR
DAILY_DATA_DIR=~/daily-data python3 pipeline/export_daily.py --days 7   # 補最近 7 個交易日
```

`--days N` 把個股檔截到各該日重算（`screener.js` 只有最新一天），逐日寫 `market/<日期>.json`，`latest.json` 只寫最新一天。

輸出 `market/<as_of>.json` 與 `market/latest.json`（先寫暫存檔再改名）。內容除 `generated_at` 外沒有變化時不重寫，
所以同一天重跑不會產生新 commit。

```
{schema_version: 1, source: "tw-stock-flow", generated_at: "…+08:00", as_of, status: "ok" | "partial", errors: [], data}
```

| `data` 欄位 | 內容 | 單位 |
|---|---|---|
| `taiex` | `close`、`change`、`change_pct`、`turnover_twd` | 點、%、元 |
| `institutional` | `foreign`（外資及陸資 + 外資自營商，與網站相同）、`trust`、`dealer`、`total` 買賣超 | 元 |
| `margin` | `balance`（上市融資餘額，含 ETF）、`change`（較前一交易日）、`maintenance_ratio` | 元、% |
| `futures` | `foreign_net_oi` 外資台指期淨未平倉、`change` | 口 |
| `drawdown` | `in_correction`、`peak_date`、`peak`、`trough`、`from_peak_pct`、`days`（自高點起的交易日數） | 點、% |
| `watchlist` | `config/stocks.txt` 加上持股，每檔的 `held`（是否持有）、`close`、`change_pct`、`foreign_net`、`trust_net`（買賣超金額）、`foreign_streak`（連買 + / 連賣 −）、`margin_change`（融資增減） | 元、天、張 |
| `screener_highlights` | `foreign_buy_streak`、`trust_buy_streak`（連買天數）、`main_force_5d`（主力 5 日買超金額）各前 5 名 | 天、元 |
| `announcements` | 追蹤股票的 MOPS 公告，期間為前一個工作日（`since`）到今天：`news`（重大訊息：`date`、`time`、`subject`、`clause` 符合條款、`event_date`、`detail` 說明前 300 字、`held`）、`revenue`（期間內首次出現的月營收：`period`、`revenue`、`mom_pct`、`yoy_pct`、`ytd_yoy_pct`、`first_seen`、`held`）。尚未抓過為 `null`；超過 3 天沒更新會在 `errors` 註明 | 元、% |
| `staleness_days` | `as_of` 距今的日曆天數（即網站的「最新資料為 N 天前」） | 天 |

- **修正波段**沿用網頁預設：7% 門檻、收盤價、嚴格收復。`detectEpisodes()` 移植為 Python，
  `tests/py/export_test.py` 以 node 執行 `web/js/detect.js`，與移植版在同一批序列上逐波比對，兩邊一改就會發現。
  修正中時峰谷取自進行中的那一波；否則 `peak` 是目前高點，`trough` 是高點以來的最低收盤。
- **個股**數字與籌碼排行相同（`screener.summarize()`，含分割 / 減資換算）；排行沿用籌碼排行的預設篩選
  （排除 ETF、成交值 ≥ 0.5 億、同天數依 5 日買超排序）。
- 個股買賣超金額 = 張數 × 1000 × 當日收盤價，與籌碼排行的「金額」單位相同（估算）；主力 5 日也依金額排序。
- 格式以 daily-data repo 的 `schemas/market.schema.json` 為準（`additionalProperties: false`，加欄位要同步改 schema）。
- **缺漏一律 `null`，絕不轉 `0`**。籌碼於收盤後才陸續公布（法人約 15:00、融資約 20:45），之前執行時缺的欄位為 `null`，
  `status` 為 `"partial"`，`errors` 逐項說明原因（例如 `margin: not yet published …`）。漲跌、增減只和前一交易日比，前一日缺值即為 `null`。

**MOPS 公告**（`pipeline/fetch_announcements.py`）：每次 4 個請求，抓證交所 `t187ap04_L`（上市重大訊息）、`t187ap05_L`（上市月營收）
與櫃買中心 `mopsfin_t187ap04_O`、`mopsfin_t187ap05_O`。這些端點只回最新一批（重訊是最新一日、月營收是最新月份已申報的公司），
所以每次併入 `web/data/raw/mops/news.json`（保留 60 天）與 `revenue.json`（保留 3 個月，記下每筆的 `first_seen`）。
存的是全市場、不篩持股，`raw/` 不進 git、不部署。某一來源失敗只記警告，其他來源照常併入。

`update_data.sh --export` 在抓取（含個股）成功後執行：先抓 MOPS 公告，再在 `DAILY_DATA_DIR` 內 `git pull --rebase`，再寫檔，
以該 repo 的 `tools/validate.py` 驗證 `market/*.json`（不通過就丟棄這次輸出、不 commit），只 `git add market/`，有變才 commit `market: <as_of>`，然後 push；失敗時 rebase 後重試一次。整段在同一個 flock 內，
任何一步失敗只記警告，**不影響**之後的部署。`DAILY_DATA_DIR` 未在環境變數中設定時，從 `.env` 讀取（只讀這一個值），
cron 那行不必另外加；可與其他 exporter 共用同一個 clone。cron 沒有 ssh-agent，該 clone 的 remote 要能免密碼 push；
`GIT_TERMINAL_PROMPT=0` 確保不會卡在帳密提示。

## 資料來源

| 資料 | Endpoint | 查詢單位 |
|---|---|---|
| 加權指數日 K | `TAIEX/MI_5MINS_HIST` | 月 |
| 市場成交資訊 | `afterTrading/FMTQIK` | 月 |
| 三大法人買賣金額 | `fund/BFI82U` | **日** |
| 信用交易統計 | `marginTrading/MI_MARGN` | **日** |
| 個股融資餘額 + 收盤價（維持率用） | `MI_MARGN` ALL + `afterTrading/MI_INDEX` | **日**（2017 起，2022 後與個股頁共用快取） |
| 重大訊息（上市 / 上櫃） | openapi.twse.com.tw `t187ap04_L` / tpex.org.tw `mopsfin_t187ap04_O` | 最新一日（每日併入） |
| 月營收（上市 / 上櫃） | openapi.twse.com.tw `t187ap05_L` / tpex.org.tw `mopsfin_t187ap05_O` | 最新月份（每日併入） |

髒數值（`--`、`X`、空字串）一律轉 `null`，絕不轉 `0`。外資 = 「外資及陸資」+「外資自營商」
（2022 年起拆兩列）。當月與近五日的「無資料」快取會自動重抓。

## 偵測規則

實作於 `web/js/detect.js`，網頁與 `scripts/verify.js` 共用：

1. 追蹤 running peak，回檔跌破門檻即進入修正，持續追蹤最低點。
2. **收復前高才算一波結束**——同一波途中的反彈不另計，所以 2022 年整段熊市只算一波。
3. 到序列結尾仍未收復 → `ongoing`。

門檻（5/7/10/15%）、價格基準（盤中 / 收盤）、收復容差與反彈切分都是頁面上的即時控制項。
預設 7% + 收盤價 + 嚴格收復。

- **谷底後 1M / 3M / 1Y**：自谷底收盤價起算 21 / 63 / 252 個交易日報酬；資料不足顯示「未滿」。
- **融資殺盤幅度** = 區間融資減幅(%) ÷ 指數跌幅(%)。> 1.5 通常代表融資籌碼清洗較徹底。
- **大盤融資維持率** = Σ(上市個股融資張數 × 1000 × 收盤價) ÷ 上市融資金額，自 2017 年起；
  停牌個股以最近收盤價計。每一波另記「維持率低點」（高點 → 谷底間最低值），圖上虛線為 130% 追繳線。
- **排除 ETF**：交易所只公布融資金額總數，ETF 部分以 `MarginBook` 推估（融資張數增加以當日收盤 × 融資成數計入、
  減少按比例償還）後自總額扣除；頁面上可切換，融資圖表、KPI 與波段融資指標一起改變。
- **個股融資維持率（估）**：個股頁以同一推估法算出融資金額（上市 6 成、上櫃 5 成），起點已有餘額者前 60 個交易日不顯示。

本專案只描述已發生的籌碼變化，不構成投資建議。

## 個股籌碼監控（`stock.html`）

**所有上市、上櫃股票與 ETF**（約 2,300 檔）皆可用代號或名稱搜尋，**不做波段 / 回撤分析**，只呈現籌碼。
`config/stocks.txt` 觀察清單與 `config/top200.txt`（成交值前 200 名）裡的股票另外加上主力與券商分點（清單本身不會顯示在頁面上；觀察清單第一檔為預設開啟）。
使用者可用 Google 帳號登入，各自維護自己的**自選**清單（見下方「帳號與自選」）。

| 面板 | 來源 | 頻率 | 涵蓋 |
|---|---|---|---|
| 日 K（含 MA5/20/60）、成交量 | TWSE `afterTrading/MI_INDEX`、TPEx `afterTrading/otc`（全市場） | 日 | 全部 |
| 三大法人買賣超（外資 / 投信 / 自營商） | TWSE `fund/T86`、TPEx `insti/dailyTrade`（全市場） | 日 | 全部 |
| 融資增減、融資餘額 | TWSE `marginTrading/MI_MARGN`（ALL）、TPEx `margin/balance` | 日 | 全部 |
| 股東人數、大戶人數（>400 張，提示框另列 >1000 張） | [神秘金字塔](https://norway.twsthr.info/StockHolders.aspx?stock=2327) | 週 | 全部 |
| 主力買賣超、券商分點買賣超前 15 名（1/5/20 日） | [富邦 e-Broker](https://fubon-ebrokerdj.fbs.com.tw/z/zc/zco/zco_2327.djhtm) | 日 | 觀察清單 + 成交值前 200 |

```bash
python3 pipeline/fetch_stocks.py                   # 全市場（預設自 2022-01 起）+ 追蹤股的分點資料（近 12 個月）
python3 pipeline/fetch_stocks.py --start 2024-01   # 縮短歷史區間
python3 pipeline/fetch_stocks.py --refresh-top     # 先依近 60 日平均成交值重排 config/top200.txt
python3 pipeline/fetch_stocks.py --watchlist-only  # 只建 config/stocks.txt（快）
python3 pipeline/fetch_stocks.py --stocks 2454     # 只建指定股票，含分點資料
echo 2317 >> config/stocks.txt                     # 把股票加入觀察清單（多出主力與分點）
```

- 單位一律為**張**。日 K、法人、融資都是「一天一次全市場查詢」，快取只保留需要的欄位，不論建幾檔股票，
  每天都只有 6 個請求（證交所、櫃買中心各 3 個）。櫃買法人表的欄位名稱重複，依位置取值，
  並逐列驗證外資 + 投信 + 自營商 = 三大法人合計，不符的列捨棄。
- 股東 / 大戶每週更新一次（週六之後第一次執行時重抓全部股票的集保頁，約 2,300 頁、75 分鐘）。
- 主力與分點需要每檔每日一個請求，只對**追蹤股**抓取：`config/stocks.txt`（觀察清單）加上 `config/top200.txt`
  （近 60 日平均成交值前 200 名，排除 ETF；`--refresh-top` 才重排，可手動編輯）。逐日分點表
  （自設區間查詢，過去日永久快取）只回補近 12 個月（`--broker-months`），更早的日子只讀快取。
  主力 = 當日分點表的合計買超 − 合計賣超。每晚每檔 3 個請求：當日分點表與近 5/20 日統計。
- 富邦頁面每個請求間隔 0.8 秒，出錯時自動加倍（上限 3.2 秒），連續 200 個請求成功再減半。新增一檔追蹤股約需 245 個請求（~4 分鐘）。
  同一時間只允許一個 `fetch_stocks.py`，另一個會直接略過。
- **首次建置**（本機沒有 `web/data/raw/` 快取）：上市櫃全部約 3 小時（櫃買中心回應較慢）；之後每晚數分鐘
  （週六後首次含集保頁約 1.5 小時）。
- 頁面上的**日期**欄可檢視任一交易日的籌碼與當日分點；三大法人面板右上可分別開關外資 / 投信 / 自營商 / 合計。
- 預設開啟 2330；`stock.html#2327` 可直接開其他股票。
- 集保股權分散在減資 / 分割當週會出現「1 人持有 100%」的佔位列，一律剔除。
- **還原 K 線**：面額變更（分割）、減資後以參考價恢復交易，之前的價格與成交量依「停止買賣前收盤價 ÷
  恢復買賣參考價」換算，K 線不再斷崖，提示框另列實際成交價。事件取自證交所 `change/TWTB8U`、
  `reducation/TWTAUU`（按月快取）；ETF 分割與上櫃股票不在表內，改由「停牌兩個交易日以上 + 開盤跳空近整數倍」
  偵測，上市者再以當日 `MI_INDEX` 的漲跌價差回推參考價求得精確比例，上櫃者暫為推算值（頁面標註「依價格推算」）。
- `run.sh`、`scripts/update_data.sh` 在 `config/stocks.txt` 存在時自動一併更新；個股抓取失敗只記警告，不影響大盤資料。
- `web/data/stocks/` 不進 git：在執行抓取的機器上產生，`./run.sh deploy` 直接從本機上傳（約 2,500 個檔案、
  數百 MB，單檔最大不到 1 MB，低於 Cloudflare Pages 免費方案的 20,000 檔 / 單檔 25 MiB 上限）。
  追蹤股的逐日分點表另存 `web/data/stocks/brokers/<代號>.js`，個股頁畫完後才載入。
- **下市股票**：建置範圍是最新交易日行情表內的股票；離開行情表的股票不再重建，但資料檔保留，
  索引標記 `delisted`（最後交易日落後最新者超過 10 天），個股頁會註明「不再更新」。新 clone 須先跑一次
  `python3 pipeline/fetch_stocks.py`，頁面才有個股資料。
- 缺漏一律留白：ETF 沒有集保分散頁、新上市股票從掛牌日開始、當日無法人 / 融資列的股票即為斷點。

### 籌碼排行（`screener.html`）

個股檔一檔兩三百 KB，網頁不可能全部載入來排序，所以 `pipeline/screener.py` 把每檔股票濃縮成一列
（`web/data/screener.js`，約 380 KB）：最新交易日的收盤與漲跌、三大法人今日 / 5 日 / 20 日買賣超與連買連賣天數、
融資 5 日增減與維持率、主力 5 日、集保大戶持股比與週增減。全市場建置與 `--margin-only` 之後會自動重寫；
已有個股資料時可單獨執行 `python3 pipeline/screener.py`（約 10 秒）。

- **預設排行**：外資連買；上方按鈕切換外資 / 投信 / 主力 / 融資 / 集保 / 量的排行，選擇會寫進網址（`screener.html#t-buy`）。
  點欄位標題則對全部股票依該欄排序，再點一次反向。
- **買賣超單位**：張、金額（張 × 最新收盤價，估算）、佔前 20 日均量 %（大小型股可比）。
- **篩選**：市場、股票 / ETF、當日成交值下限（預設 ≥ 0.5 億，濾掉成交稀少的股票）、代號或名稱。
- 只列資料到最新交易日的股票；停牌、已下市者不列。視窗跨越分割 / 減資時，之前的張數與價格先換算到現值。
- 只排列已發生的籌碼變化，不是買賣訊號。

### 回測面板

個股頁最下方的「回測」面板（預設收合，展開才計算）是**事件研究**，不是交易策略：對每個籌碼因子，
看它和此股往後報酬的歷史關聯。全部在瀏覽器裡由 `web/js/backtest.js` 計算，用的是頁面已載入的還原 K 線。
因子一律依下表順序列出（不依 IC 排序），全市場回測頁亦同。

| 因子 | 定義（L = 因子累計天數，預設 5） | 頻率 |
|---|---|---|
| 均線位置 | 收盤 ÷ MA20 − 1（可切 MA5 / MA60） | 日 |
| 量能變化 | 當日成交量 ÷ 前 20 日均量 | 日 |
| 外資、投信 | 近 L 日買賣超 ÷ 前 20 日均量 | 日 |
| 融資 | 融資餘額近 L 日增減 % | 日 |
| 主力 | 近 L 日主力買賣超 ÷ 前 20 日均量（僅追蹤股） | 日 |
| 股東人數變化、大戶持股比變化 | 集保總股東人數週增減 %、> 400 張持股比週增減（百分點） | 週 |

- **報酬**：籌碼於收盤後公布，所以從**次一交易日開盤**進場、第 N 個交易日（5 / 20 / 60）收盤出場。
  可切「相對加權指數」：扣除同期加權指數報酬（上櫃股票也用加權指數，櫃買指數未抓取）。
- **統計**：Spearman IC、五分位平均報酬（Q5 − Q1）、Q5 勝率、樣本數。分位以**全樣本**切分，用於描述過去。
- **有效樣本** = n ÷ N（週資料 ÷ N/5）：相鄰區間重疊，n 本身會高估證據強度，因此不提供 p 值。
  有效樣本 < 30 標「樣本少」，< 10 不列數字；不足 120 個交易日的股票不回測。
- 缺資料的日子只從該因子剔除；沒有資料的因子（ETF 無集保、非追蹤股無主力）不列出。
- 刻意**不顯示**今日因子落在哪個分位，也沒有日期區間選擇：面板只描述歷史關聯，不構成投資建議。
- 歷史深度：日資料自 2022-01 起（`--start`）；主力只回補近 12 個月；集保頁本身只有約 3 年。

### 全市場回測（`backtest.html`）

`node pipeline/build_market_backtest.js` 讀取全部 `web/data/stocks/*.js`（不含 00 開頭的 ETF）與
加權指數，以同一個 `backtest.js` 算出 `web/data/market-backtest.js`（約 60 KB，約 2 分鐘、1 GB 記憶體）。
因子累計天數固定 5 日、均線 MA20；頁面可切持有天數與原始 / 相對加權指數。

- **個股 IC 分布**：每檔股票各自的 IC（有效樣本 < 10 的不計），箱形圖畫 10 / 25 / 50 / 75 / 90 百分位與平均。
- **五分位平均報酬**：每檔股票依自身因子值分五等分，各分位往後報酬的全市場平均；每張小圖刻度不同。
- **橫斷面 IC**：每個交易日把所有股票（至少 30 檔）的因子值與往後報酬做排名相關，按月平均成熱圖，
  看關係是否只出現在某段行情。
- 主力只有追蹤股、近 12 個月，數字受那一年的行情影響大；與個股頁相同，只描述歷史，不構成投資建議。
- **樣本限制**：只涵蓋有資料檔的股票，開始蒐集前已下市者不在其中（存活者偏差）；報酬為價格報酬，
  已還原分割與減資，**未還原除權息**。

## 帳號與自選（Google 登入）

`web/stock.html` 右上可用 Google 帳號登入；登入後按標題旁的 ☆ 把股票加入自選，自選顯示在頁首、跨裝置保存，
可拖曳調整順序（手機上長按再拖）。
自選只是個人書籤，**不影響**哪些股票有主力 / 分點資料（那仍由站方的 `config/stocks.txt` 決定）。

後端是 Cloudflare Pages Functions（`functions/api/[route].js` → `server/account.mjs`）加一個 D1 資料庫，
`./run.sh deploy` 會一併部署。伺服器端驗證 Google ID token（簽章、發行者、audience、到期），
session 以 HttpOnly Cookie 保存，資料庫只存 token 的 SHA-256；每位使用者只存 Google 帳號 ID、
email、名稱、頭像網址與自選代號。

一次性設定：

1. **Google OAuth 用戶端**：Google Cloud Console → API 和服務 → 憑證 → 建立 OAuth 用戶端 ID（網頁應用程式）。
   「已授權的 JavaScript 來源」填 `https://tw-stock-flow.pages.dev`（要在預覽網址或本機測試再加
   `https://<branch>.tw-stock-flow.pages.dev`、`http://localhost:8788`），不需要重新導向 URI。
   OAuth 同意畫面設為「外部」並**發布**（測試模式只允許測試使用者登入）。
2. **D1 資料庫**：`npx wrangler d1 create tw-stock-atlas`（資料表會在第一次請求時自動建立）。
3. **Cloudflare Pages 專案設定**（Workers & Pages → `tw-stock-flow` → Settings）：
   - Bindings → Add → D1 database：變數名稱 `DB`，選上一步的資料庫。
   - Variables and Secrets → 新增 `GOOGLE_CLIENT_ID`（第 1 步的用戶端 ID），Production 與 Preview 都加。
4. 重新 `./run.sh deploy`。

沒有設定以上兩項時，`/api/*` 回 503，頁面自動隱藏登入與自選，其他功能照常。
`./run.sh` 的本機伺服器沒有後端，同樣不顯示登入；要在本機測試帳號：

```bash
npx wrangler pages dev web --d1 DB=local --binding GOOGLE_CLIENT_ID=<用戶端 ID>   # http://localhost:8788/stock.html
```

## 測試

```bash
npm install   # 只有 render 測試需要 jsdom + echarts；未安裝時該套件顯示 SKIP
npm test      # 全部；node tests/js/run.js detect 只跑名稱含 detect 的套件
```

| 套件 | 內容 |
|---|---|
| `tests/js/detect.test.js` | 演算法規則，跑在手工序列上 |
| `tests/js/backtest.test.js` | 個股回測：進場規則、IC、五分位、有效樣本、因子定義 |
| `tests/js/market.test.js` | 全市場回測的彙總，以及在 jsdom 中實際執行 `backtest.html` |
| `tests/js/deploy.test.js` | 部署清單涵蓋頁面載入的腳本、頁尾部署戳記、各頁分頁列 |
| `tests/py/fetch_test.py` | 抓取腳本的解析與快取（不連網） |
| `tests/py/stock_fetch_test.py` | 個股抓取的解析（不連網） |
| `tests/py/export_test.py` | 每日摘要：JSON 結構、`null` 處理、寫檔、持股與公告，以及與 `detect.js` 的偵測一致性（需 node） |
| `tests/py/mops_test.py` | MOPS 公告：民國日期與欄位解析、合併與保留期限、單一來源失敗（不連網） |
| `tests/js/stock.test.js` | 在 jsdom 中實際執行 `stock.html`（含模擬 API 的登入 / 自選流程） |
| `tests/js/screener.test.js` | 在 jsdom 中實際執行 `screener.html`（排行、排序、單位、篩選） |
| `tests/js/account.test.js` | 帳號後端：Google token 驗證、session、自選（SQLite 模擬 D1） |
| `tests/js/render.test.js` | 在 jsdom 中實際執行 `drawdown.html` |
| `tests/js/today.test.js` | 在 jsdom 中實際執行 `index.html`（大盤今日卡片、期貨面板） |
| `tests/js/bundle.test.js` | `dist/` 是否落後於來源 |
| `scripts/verify.js` | 真實資料完整性與已知波段比對 |

## 檔案

```
web/                 網站本體（部署根目錄，也可直接 file:// 開啟）
  index.html         大盤今日（CDN 載入 ECharts，以 SRI 雜湊鎖定版本）
  drawdown.html      大盤修正波段
  stock.html         個股籌碼頁
  screener.html      籌碼排行頁
  backtest.html      全市場回測頁
  css/common.css     各頁共用的配色變數與版面（各頁 <style> 只放自己的規則）
  js/common.js       配色、格式化、HTML 跳脫、深淺色切換、資料過期提示（各頁共用）
  js/today.js、drawdown.js、stock.js、screener.js、backtest-page.js   各頁自己的腳本
  js/market-chart.js 大盤 K 線 + 籌碼疊圖（大盤兩頁共用）
  js/detect.js       修正波段偵測（網頁與 verify.js 共用）
  js/backtest.js     籌碼因子回測與除權還原（stock.html、全市場彙總與測試共用）
  data/              抓取輸出：taiex-daily.{json,js}、stocks/、screener.js、market-backtest.js、raw/ 快取
pipeline/            Python 資料管線
  fetch_data.py      大盤抓取（證交所 + 期交所）+ 快取 + 合併
  fetch_stocks.py    個股抓取：建置流程與命令列
  exchange_tables.py 證交所 / 櫃買中心的全市場日表與分割、減資事件
  stock_pages.py     第三方頁面：集保股權分散、富邦分點與主力
  stock_files.py     個股輸出檔的寫入與讀回、索引、維持率 < 130% 統計
  screener.py        籌碼排行：每檔股票濃縮成一列
  fetch_announcements.py  MOPS 重大訊息與月營收（證交所 / 櫃買中心開放資料）
  export_daily.py    每日摘要 JSON（給每日簡報 app，寫入 DAILY_DATA_DIR）
  bundle.py          打包單檔離線 HTML
  build_market_backtest.js  全市場回測彙總（node）
config/              stocks.txt 觀察清單、top200.txt 成交值前 200
functions/api/       Pages Functions：`[route].js` 一個動態路由接 /api/*（實作在 server/account.mjs）
server/              帳號後端
scripts/             update_data.sh（cron 每日更新）、verify.js（資料與演算法驗證）
tests/js/ tests/py/  測試；執行器是 tests/js/run.js，tests/js/page.js 把頁面組成 jsdom 可跑的單檔
requirements.txt     Python 相依（requests）
run.sh               本機抓取 + 伺服器 / deploy
docs/                README 截圖
```
