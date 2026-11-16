/**
 * Assemble a page for jsdom: everything it loads is inlined, so no network or
 * subresource loading is needed.
 *
 *   - ECharts from node_modules in place of the CDN tag
 *   - `data`: { "data/x.js": source | "" } replaces those <script src> tags
 *     (an empty string drops the script, as when the file was never built)
 *   - every other local <script src> and <link rel="stylesheet"> from web/
 *   - the renderer switched to svg: jsdom has no canvas
 *
 * Shared by the page suites; each prepends its own canvas / layout stub.
 */
"use strict";

const fs = require("fs");
const path = require("path");

const WEB = path.join(__dirname, "..", "..", "web");
const read = p => fs.readFileSync(path.join(WEB, p), "utf8");

function inlinePage(html, data = {}) {
  // Function replacements throughout: the sources are full of `$`.
  html = html.replace(/<script src="https:\/\/cdn[^"]*"[^>]*><\/script>/,
    () => `<script>${fs.readFileSync(require.resolve("echarts/dist/echarts.min.js"), "utf8")}</script>`);
  html = html.replace(/<script src="((?!https?:)[^"]+)"><\/script>/g,
    (_, src) => src in data ? (data[src] ? `<script>${data[src]}</script>` : "")
                            : `<script>${read(src)}</script>`);
  html = html.replace(/<link rel="stylesheet" href="((?!https?:)[^"]+)">/g,
    (_, href) => `<style>${read(href)}</style>`);
  return html.replace(/renderer:'canvas'/g, "renderer:'svg'");
}

module.exports = { WEB, read, inlinePage };
