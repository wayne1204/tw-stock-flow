#!/usr/bin/env node
/**
 * Repository lint & syntax check runner (`npm run lint`).
 *
 * Runs:
 *   1. `node --check` on every JS/MJS source file
 *   2. ESLint (`eslint.config.mjs`) across JS/MJS sources
 *   3. `python3 -m py_compile` on every Python source file
 *   4. `ruff check` on pipeline/ and tests/py/ (required when RUFF_REQUIRED=1 or installed)
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");

function walk(dir, exts, out = []) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) return out;
  for (const ent of fs.readdirSync(full, { withFileTypes: true })) {
    const rel = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === "data" || ent.name === "__pycache__" || ent.name === "node_modules") continue;
      walk(rel, exts, out);
    } else if (exts.some(ext => ent.name.endsWith(ext))) {
      out.push(rel);
    }
  }
  return out;
}

function run(label, cmd, args) {
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: "inherit" });
  if (r.error) {
    console.error(`[FAIL] ${label}: ${r.error.message}`);
    process.exit(1);
  }
  if (r.status !== 0) {
    console.error(`[FAIL] ${label} (exit ${r.status})`);
    process.exit(r.status || 1);
  }
  console.log(`[PASS] ${label}`);
}

const jsFiles = [
  ...walk("web/js", [".js"]),
  ...walk("server", [".mjs", ".js"]),
  ...walk("functions", [".js"]),
  ...walk("worker/src", [".mjs", ".js"]),
  ...walk("pipeline", [".js"]),
  ...walk("scripts", [".js"]),
  ...walk("tests/js", [".js"]),
  "eslint.config.mjs",
].sort();

for (const f of jsFiles) {
  const r = spawnSync(process.execPath, ["--check", f], { cwd: ROOT, stdio: "inherit" });
  if (r.status !== 0) {
    console.error(`[FAIL] node --check ${f}`);
    process.exit(r.status || 1);
  }
}
console.log(`[PASS] node --check (${jsFiles.length} JS/MJS files)`);

const eslintBin = path.join(ROOT, "node_modules", ".bin", "eslint");
if (fs.existsSync(eslintBin)) {
  run("eslint", eslintBin, ["."]);
} else {
  console.error("[FAIL] eslint not installed — run `npm install`");
  process.exit(1);
}

const pyFiles = [
  ...walk("pipeline", [".py"]),
  ...walk("tests/py", [".py"]),
].sort();

const venvPy = path.join(ROOT, ".venv", "bin", "python");
const python = fs.existsSync(venvPy) ? venvPy : "python3";
run(`py_compile (${pyFiles.length} Python files)`, python, ["-m", "py_compile", ...pyFiles]);

const ruffCheck = spawnSync("ruff", ["--version"], { cwd: ROOT, stdio: "pipe" });
const uvxCheck = ruffCheck.error || ruffCheck.status !== 0
  ? spawnSync("uvx", ["--version"], { cwd: ROOT, stdio: "pipe" })
  : null;
if (!ruffCheck.error && ruffCheck.status === 0) {
  run("ruff check", "ruff", ["check", "pipeline", "tests/py"]);
} else if (uvxCheck && !uvxCheck.error && uvxCheck.status === 0) {
  run("ruff check (via uvx)", "uvx", ["ruff", "check", "pipeline", "tests/py"]);
} else if (process.env.RUFF_REQUIRED === "1") {
  console.error("[FAIL] ruff not found (RUFF_REQUIRED=1)");
  process.exit(1);
} else {
  console.log("[SKIP] ruff not installed locally (enforced in CI via pip install ruff)");
}
