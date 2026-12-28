#!/usr/bin/env node
/**
 * Make a staged copy of web/ fast to load. Run by run.sh deploy:
 *
 *   node scripts/optimize_site.js <stage dir>
 *
 *   - data files packed by column (web/js/pack.js): about half the bytes
 *   - backtest.html's table cut by look-back window and size tier, the page
 *     opening on the cells it shows first
 *   - the home page's 今日焦點 picked here instead of shipping every stock's row
 *   - everything a page names in its HTML copied to h/ under a name holding
 *     its content hash, which the browser may then keep for good (_headers);
 *     the HTML itself is always revalidated, so a deploy shows at once
 *
 * Nothing under web/ changes, and the pages read both forms: ./run.sh,
 * file:// and the bundle use the plain files. Every packed file is decoded and
 * compared with its source first; one that does not come back identical ships
 * as it was. Files are rewritten in place, so a run that fails leaves a stage
 * not to be trusted: run.sh then stages the plain files again and ships those.
 */
"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const { Worker, isMainThread, parentPort, workerData } = require("worker_threads");
const Pack = require("../web/js/pack.js");
const Core = require("../web/js/conditions-core.js");
const Focus = require("../web/js/focus.js");

const PAGES = ["index.html", "market.html", "tpex.html", "drawdown.html", "stock.html", "screener.html", "backtest.html"];
// One rule per file, never /h/*: Pages answers for a file it does not have with
// index.html and status 200. In the seconds a deploy takes to spread, a wildcard
// has browsers keep that page as the script for a year. Pages reads 100 rules at
// most; a file past them is only revalidated.
const headersOf = files => files.slice(0, 100)
  .map(f => `/${f}\n  Cache-Control: public, max-age=31536000, immutable\n`).join("");
// In those same seconds a page can name files its server does not have yet: get
// them past the cache and load the page again, once a minute at most per page.
// index.html run as a script is a load error under Pages' nosniff, else a SyntaxError.
const RETRY = "<script>(function(){var bad=[];addEventListener('error',function(e){" +
  "var k='twf-retry:'+location.pathname,u=e.target&&(e.target.src||e.target.href)||e.error&&e.error.name==='SyntaxError'&&e.filename;" +
  "if(document.readyState!=='loading'||!u||u.indexOf('/h/')<0||bad.push(u)>1)return;" +
  "try{if(Date.now()-sessionStorage.getItem(k)<6e4)return;sessionStorage.setItem(k,Date.now())}catch(x){return}" +
  "setTimeout(function(){Promise.all(bad.map(function(b){return fetch(b,{cache:'reload'}).catch(function(){})}))" +
  ".then(function(){location.reload()})},2000)},true)})()</script>";
const CDN = "https://cdn.jsdelivr.net";

const read = f => fs.readFileSync(f, "utf8");
const hashOf = s => crypto.createHash("sha256").update(s).digest("hex").slice(0, 12);

/** Same values, same key order, nulls and -0 included. */
function same(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && same(a[k], b[k]));
}
/** JSON for `packed` when `unpack` gives back `source` exactly, else null. */
function proven(packed, unpack, source) {
  if (!packed) return null;
  const json = JSON.stringify(packed);
  return same(unpack(JSON.parse(json)), source) ? json : null;
}

/** `head` + JSON + ";" → [head, value]; the shape every data file is written in. */
function assignment(src, mark) {
  const at = src.indexOf(mark);
  if (at < 0) throw new Error(`no ${mark}`);
  const from = at + mark.length;
  return [src.slice(0, from), JSON.parse(src.slice(from).trim().replace(/;$/, ""))];
}

// ── Data files ────────────────────────────────────────────
const KINDS = {
  stock:   { mark: "]=", pack: Pack.packStock,   open: Pack.stock,   call: "stock" },
  brokers: { mark: "]=", pack: Pack.packBrokers, open: Pack.brokers, call: "brokers" },
  taiex:   { mark: "window.TAIEX_DATA=", pack: Pack.packRows, open: Pack.rows, call: "rows" },
  screener: { mark: "window.SCREENER=", pack: Pack.packTable, open: Pack.table, call: "table" }
};
/** The packed source, or the source itself when it would not survive or shrink. */
function packSource(src, kind) {
  const { mark, pack, open, call } = KINDS[kind];
  let head, value;
  let json;
  try {
    [head, value] = assignment(src, mark);
    json = proven(pack(value), open, value);
  } catch { return src; }
  const out = json && `${head}TWPack.${call}(${json});\n`;
  return out && out.length < src.length ? out : src;
}
function packFiles(jobs) {
  const sum = { files: 0, kept: 0, before: 0, after: 0 };
  for (const [file, kind] of jobs) {
    const src = read(file), out = packSource(src, kind);
    if (out !== src) fs.writeFileSync(file, out); else sum.kept++;
    sum.files++; sum.before += src.length; sum.after += out.length;
  }
  return sum;
}
async function packAll(stage) {
  const list = (dir, kind) => {
    const d = path.join(stage, dir);
    return fs.existsSync(d) ? fs.readdirSync(d).filter(f => f.endsWith(".js") && f !== "index.js")
      .map(f => [path.join(d, f), kind]) : [];
  };
  const jobs = [...list("data/stocks", "stock"), ...list("data/stocks/brokers", "brokers")];
  const n = Math.min(os.availableParallelism(), 8, Math.ceil(jobs.length / 50));
  const parts = n < 2 ? [packFiles(jobs)]
    : await Promise.all(Array.from({ length: n }, (_, k) => new Promise((resolve, reject) => {
        const w = new Worker(__filename, { workerData: jobs.filter((_, i) => i % n === k) });
        w.once("message", resolve); w.once("error", reject);
        w.once("exit", code => { if (code) reject(new Error(`worker exited with ${code}`)); });
      })));
  return parts.reduce((a, b) => { for (const k in a) a[k] += b[k]; return a; }, { files: 0, kept: 0, before: 0, after: 0 });
}

// ── backtest.html's table ─────────────────────────────────
/**
 * {main, files: {path: source}} from market-backtest.js's payload, or null
 * when it is not in the form expected. `tableOf(range)` reads one of the other
 * windows' tables.
 */
function splitBacktest(M, tableOf) {
  const D = M && M.conditions;
  const last = D && D.dims && D.dims[D.dims.length - 1];
  if (!D || !Array.isArray(D.cells) || !Array.isArray(D.ranges) || !last || last.key !== "size") return null;
  if (!same(D.dims.map(d => d.states.length), Core.SIZES)) return null;    // built by other rules
  const NT = last.states.length, files = {};
  const listOf = (cells, tier) => cells.map((c, id) => [id, c]).filter(([id, c]) => c && id % NT === tier);
  const ranges = [];
  for (const [k, r] of D.ranges.entries()) {
    const t = k === 0 ? D : tableOf(r);
    if (!t || !Array.isArray(t.cells)) return null;
    const tiers = [];
    for (let tier = 0; tier < NT; tier++) {
      const list = listOf(t.cells, tier);
      if (!list.length) { tiers.push(null); continue; }       // no events at all: nothing to load
      const json = proven(Pack.packCells(list), Pack.cells, list);
      if (!json) return null;
      const file = `h/data/bt/${r.key}-${tier}.${hashOf(json)}.js`;
      files[file] = `(window.MARKET_BACKTEST_TIERS=window.MARKET_BACKTEST_TIERS||{})[${JSON.stringify(file)}]=${json};\n`;
      tiers.push(file);
    }
    const { file: _file, ...meta } = r;
    ranges.push({ ...meta, weeklyBase: t.weeklyBase, weeklyBases: t.weeklyBases, tiers });
  }
  // What the page draws before any tier is loaded: every 不限 cell's ranking
  // figures, and the presets (it opens on the first) with their baseline whole
  const all = listOf(D.cells, 0), brief = Pack.packBrief(all, Core.MIN_N);
  const wanted = all.map(([id, c]) => [id, { events: c.events, h: c.h.map(s =>
    ({ n: s.n, up: s.up, ex: s.ex, t: s.t, pos: Pack.posYears(s.years, Core.MIN_N) })) }]);
  if (!proven(brief, Pack.brief, wanted)) return null;
  const ids = new Set([0, ...Core.PRESETS.map(([, o]) => Core.cellId(D.dims.map(d => o[d.key] || 0)))]);
  const opening = all.filter(([id]) => ids.has(id));
  const openingPacked = Pack.packCells(opening);
  if (!D.cells[0] || !proven(openingPacked, Pack.cells, opening)) return null;
  const { cells: _cells, weeklyBase: _wb, weeklyBases: _wbs, ...rest } = D;
  return { main: { ...M, conditions: { ...rest, ranges, brief, opening: openingPacked } }, files };
}

// ── The whole stage ───────────────────────────────────────
async function optimize(stage, log = () => {}) {
  const at = p => path.join(stage, p), exists = p => fs.existsSync(at(p));
  const write = (p, s) => { fs.mkdirSync(path.dirname(at(p)), { recursive: true }); fs.writeFileSync(at(p), s); };
  const mb = n => (n / 1e6).toFixed(1) + " MB";

  const sum = await packAll(stage);
  log(`  packed ${sum.files - sum.kept} of ${sum.files} stock files: ${mb(sum.before)} -> ${mb(sum.after)}`);

  // What to ship in place of a file the HTML names: [name, source]
  const instead = {}, kept = [];
  if (exists("data/taiex-daily.js")) instead["data/taiex-daily.js"] = ["data/taiex-daily.js", packSource(read(at("data/taiex-daily.js")), "taiex")];
  if (exists("data/market-backtest.js")) {
    const [, M] = assignment(read(at("data/market-backtest.js")), "window.MARKET_BACKTEST=");
    const cut = splitBacktest(M, r => r.file && exists(r.file) ? assignment(read(at(r.file)), "]=")[1] : null);
    if (cut) {
      for (const [p, s] of Object.entries(cut.files)) { write(p, s); kept.push(p); }
      instead["data/market-backtest.js"] = ["data/market-backtest.js", `window.MARKET_BACKTEST=${JSON.stringify(cut.main)};\n`];
    }
    log(cut ? `  cut the backtest table into ${Object.keys(cut.files).length} files` : "  WARNING: backtest table not in the expected form; shipped whole");
  }
  // Only the home page: screener.html needs the rows themselves
  const home = {};
  if (exists("data/screener.js")) {
    const focus = Focus.pick(assignment(read(at("data/screener.js")), "window.SCREENER=")[1]);
    instead["data/screener.js"] = ["data/screener.js", packSource(read(at("data/screener.js")), "screener")];
    if (focus) home["data/screener.js"] = ["data/focus.js", `window.SCREENER_FOCUS=${JSON.stringify(focus)};\n`];
  }

  const named = new Map();
  const hashed = (p, page) => {
    const [name, src] = (page === "index.html" && home[p]) || instead[p] || (exists(p) ? [p, read(at(p))] : []);
    if (!name) return p;                       // an optional file that was never built
    const ext = path.extname(name), out = `h/${name.slice(0, -ext.length)}.${hashOf(src)}${ext}`;
    if (!named.has(out)) { write(out, src); named.set(out, true); }
    return out;
  };
  const html = {};
  for (const page of PAGES) {
    if (!exists(page)) continue;
    html[page] = read(at(page))
      .replace(/<script src="((?!https?:)[^"]+)"><\/script>/g, (_, p) => `<script src="${hashed(p, page)}"></script>`)
      .replace(/<link rel="stylesheet" href="((?!https?:)[^"]+)">/g, (_, p) => `<link rel="stylesheet" href="${hashed(p, page)}">`);
    if (html[page].includes(`src="${CDN}`))
      html[page] = html[page].replace("<title>", () => `<link rel="preconnect" href="${CDN}" crossorigin>\n<title>`);
  }
  write("_headers", headersOf([...named.keys(), ...kept]));
  // After the charset, which has to come first
  for (const [page, s] of Object.entries(html)) write(page, s.replace(/<meta charset="utf-8">/i, m => `${m}\n${RETRY}`));
  log(`  ${named.size} page files under content-hashed names`);
}

if (!isMainThread && workerData) parentPort.postMessage(packFiles(workerData));
else if (require.main === module) {
  const stage = process.argv[2];
  if (!stage || !fs.existsSync(path.join(stage, "index.html"))) {
    console.error("usage: node scripts/optimize_site.js <staged copy of web/>");
    process.exit(2);
  }
  optimize(stage, console.log).catch(e => { console.error(`optimize_site: ${e.stack || e}`); process.exit(1); });
}

module.exports = { optimize, packSource, splitBacktest, same };
