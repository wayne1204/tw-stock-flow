/**
 * The deploy-time footer stamp.
 *
 * run.sh deploy replaces <!--DEPLOYED--> in the staged copy of each page with
 * the deploy time and commit. The marker has to exist exactly once per page,
 * or the stamp silently goes missing (or is written twice).
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");
const read = p => fs.readFileSync(path.join(ROOT, p), "utf8");
const count = (s, needle) => s.split(needle).length - 1;
const PAGES = ["index.html", "market.html", "tpex.html", "drawdown.html", "stock.html", "screener.html", "backtest.html"];
const TABS = ["index.html", "market.html", "stock.html", "screener.html", "backtest.html"];

module.exports = {
  name: "deploy — footer marker, shipped scripts, page tabs",

  run(t) {
    for (const page of PAGES) {
      const html = read(path.join("web", page));
      t.eq(`${page} has one <!--DEPLOYED--> marker`, count(html, "<!--DEPLOYED-->"), 1);
      t.ok(`${page} marker sits in the footer`,
        /<footer>[\s\S]*<!--DEPLOYED-->[\s\S]*<\/footer>/.test(html));
      t.ok(`${page} loads the shared stylesheet`, html.includes('<link rel="stylesheet" href="css/common.css">'));
      t.ok(`${page} sets viewport-fit=cover for phone safe areas`, html.includes("viewport-fit=cover"));
      t.ok(`${page} folds footer notes via details.notes`, /<footer>[\s\S]*<details class="notes"/.test(html));
      t.ok(`${page} footer notes document the update schedule and data-dates slot`,
        html.includes("資料更新排程（台北時間）") && html.includes('id="data-dates"'));
    }
    t.ok("the shared stylesheet hides the empty stamp",
      read("web/css/common.css").includes(".deployed:empty{display:none}"));
    const run = read("run.sh");
    // Every local script a page loads must ship, or the deployed page breaks
    // while file:// and ./run.sh keep working. data/stocks/ is added by glob.
    const listed = (run.match(/local files=\(([^)]*)\)/) || [null, ""])[1].split(/\s+/);
    for (const page of PAGES) {
      const html = read(path.join("web", page));
      const srcs = [...html.matchAll(/<script src="([^"]+)"/g),
                    ...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(m => m[1])
        .filter(src => !/^https?:/.test(src) && !src.startsWith("data/stocks/") && src !== "data/market-backtest.js"
          && src !== "data/margin-call.js" && src !== "data/screener.js" && src !== "data/market-pulse.js");
      const missing = srcs.filter(src => !listed.includes(src));
      t.ok(`run.sh deploys every local script and stylesheet ${page} loads`, missing.length === 0,
        missing.length ? `missing: ${missing.join(", ")}` : srcs.join(", "));
    }
    t.ok("run.sh deploys the TAIEX data stock.html loads lazily", listed.includes("data/taiex-daily.js"));
    t.ok("run.sh deploys the market summary once it is built",
      run.includes("files+=(data/market-backtest.js)"));
    t.ok("run.sh deploys the backtest's other look-back windows, which backtest.html loads when picked",
      run.includes("files+=($(cd web && echo data/market-backtest-*.js))") &&
      read("pipeline/build_market_backtest.js").includes("data/market-backtest-${r.key}.js") &&
      // and the pool's daily means for its single-stock view, by the same glob
      read("pipeline/build_market_backtest.js").includes('"data/market-backtest-pool.js"'));
    t.ok("run.sh deploys the per-day broker tables stock.js loads lazily",
      run.includes("files+=($(cd web && echo data/stocks/brokers/*.js))"));
    t.ok("run.sh deploys the per-stock MOPS files stock.js loads lazily",
      run.includes("files+=($(cd web && echo data/stocks/mops/*.js))"));
    // Injected at runtime rather than by a <script src> tag, so checked by name
    // or against the globs run.sh ships.
    const hasBacktestGlob = run.includes("files+=($(cd web && echo data/market-backtest-*.js))");
    const deployedLazy = p => p.startsWith("data/stocks/") || listed.includes(p) ||
      (hasBacktestGlob && /^data\/market-backtest-[^/]+\.js$/.test(p));
    for (const [page, script] of [["stock.html", "js/stock.js"]]) {
      const lazy = [...read(path.join("web", script)).matchAll(/s\.src = [`'](data\/[^`'$]+)/g)].map(m => m[1]);
      t.ok(`${page} lazy data paths are known to the deploy`,
        lazy.every(deployedLazy),
        lazy.join(", "));
    }
    const cronSh = read("scripts/daily_update.sh");
    t.ok("daily_update.sh rebuilds market-backtest after --margin-only and by default on full runs",
      /fetch_stocks\.py --margin-only[\s\S]*?rebuild_backtest/.test(cronSh) &&
      /elif \[\[ -s config\/stocks\.txt \]\][\s\S]*?NO_BACKTEST[\s\S]*?rebuild_backtest/.test(cronSh) &&
      /NO_BACKTEST=0/.test(cronSh) &&
      /rebuild_backtest\(\)[\s\S]*?build_market_backtest\.js/.test(cronSh));
    t.ok("daily_update.sh supports --market-only and skips fetch_stocks.py when set",
      cronSh.includes("--market-only) MARKET_ONLY=1") &&
      /if \(\( MARKET_ONLY \)\); then[\s\S]*?elif \[\[ -s config\/stocks\.txt \]\] && \(\( MARGIN_ONLY \)\)/.test(cronSh));
    const updateYml = read(".github/workflows/update.yml");
    t.ok("update.yml supports market/full/margin runs, skips backtest on weekday auto full runs and passes --margin on market/margin push",
      updateYml.includes("options: [market, full, margin]") &&
      updateYml.includes("flags='--market-only --bundle'") &&
      updateYml.includes("flags='--no-backtest --bundle'") &&
      updateYml.includes("push_flags='--margin'") &&
      updateYml.includes("scripts/r2_sync.sh push $PUSH_FLAGS"));
    const r2Sh = read("scripts/r2_sync.sh");
    t.ok("r2_sync.sh uses local size only under GitHub Actions on weekdays and excludes untouched raw caches on --margin",
      r2Sh.includes('GITHUB_ACTIONS:-') &&
      r2Sh.includes("--exclude 'raw/DJ_ZCO_DAYS/**'") &&
      r2Sh.includes("--exclude 'raw/TDCC/**'") &&
      !r2Sh.includes("TWSTHR") &&
      r2Sh.includes("--exclude '*.corrupt*'"));
    const mopsIdx = cronSh.indexOf("pipeline/fetch_announcements.py");
    const exportIdx = cronSh.indexOf("if (( DO_EXPORT ))");
    const deployIdx = cronSh.indexOf("if (( DO_DEPLOY ))");
    t.ok("daily_update.sh refreshes MOPS filings before export and deploy",
      mopsIdx > 0 && mopsIdx < exportIdx && exportIdx < deployIdx);
    const ciYml = read(".github/workflows/ci.yml");
    const ciMopsIdx = ciYml.indexOf("fetch_announcements.py --build-only");
    const ciDeployIdx = ciYml.indexOf("./run.sh deploy");
    t.ok("ci.yml rebuilds per-stock MOPS files from R2 stores before deploying",
      ciMopsIdx > 0 && ciMopsIdx < ciDeployIdx);
    t.ok("run.sh deploys the screener rows once they are built",
      run.includes("files+=(data/screener.js)"));
    t.ok("run.sh deploys the margin-call tally once it is built",
      run.includes("files+=(data/margin-call.js)"));
    t.ok("run.sh deploys the market-pulse summary once it is built",
      run.includes("files+=(data/market-pulse.js)"));
    t.ok("run.sh deploys js/watchlist.js, js/market.js and js/tpex.js",
      listed.includes("js/watchlist.js") && listed.includes("js/market.js") && listed.includes("js/tpex.js"));
    t.ok("run.sh stamps every staged page",
      run.includes('s|<!--DEPLOYED-->|$stamp|" "$STAGE/index.html" "$STAGE/market.html" "$STAGE/tpex.html" "$STAGE/drawdown.html" "$STAGE/stock.html" "$STAGE/screener.html" "$STAGE/backtest.html"'));
    t.ok("run.sh puts the package.json version in the stamp",
      run.includes("package.json") && run.includes("${version:+v$version · }"));
    for (const page of PAGES) {
      const html = read(path.join("web", page));
      const tabs = (html.match(/<nav class="tabs"[\s\S]*?<\/nav>/) || [""])[0];
      t.ok(`${page} has the app bar: brand, tabs, theme button`,
        /<div class="appbar">\s*<span class="brand">[\s\S]*?<\/nav>\s*<button class="btn" id="btn-theme"/.test(html));
      t.ok(`${page} uses the 台股籌碼透鏡 brand name and lens icon`,
        /<title>[^<]*台股籌碼透鏡<\/title>/.test(html) &&
        html.includes("<span>台股籌碼透鏡</span>") &&
        /<link rel="icon" type="image\/svg\+xml"[^>]*circle cx='14\.5'/.test(html));
      t.eq(`${page} links every top-level tab`, [...tabs.matchAll(/href="([^"]+)"/g)].map(m => m[1]), TABS);
      if (TABS.includes(page)) {
        t.ok(`${page} marks itself current`, tabs.includes(`<a href="${page}" aria-current="page">`));
      }
    }
  }
};
