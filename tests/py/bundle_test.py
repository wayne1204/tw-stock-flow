#!/usr/bin/env python3
"""
Unit tests for pipeline/bundle.py (single-file offline HTML builder).

Uses only Python stdlib + tempfile so this suite runs anywhere without .venv or
network access.
"""

import io
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "pipeline"))

import bundle  # noqa: E402


class BundleTests(unittest.TestCase):
    def test_safe_escapes_closing_script_tags(self):
        self.assertEqual(bundle.safe("var x = '</script><script>';"), r"var x = '<\/script><script>';")
        self.assertEqual(bundle.safe("no closing tag"), "no closing tag")

    def _run_build(self, html, files, *, echarts_src="/* echarts-stub */"):
        with tempfile.TemporaryDirectory() as tmp:
            web_dir = os.path.join(tmp, "web")
            dist_dir = os.path.join(tmp, "dist")
            os.makedirs(web_dir, exist_ok=True)
            with open(os.path.join(web_dir, "index.html"), "w", encoding="utf-8") as f:
                f.write(html)
            for rel, content in files.items():
                p = os.path.join(web_dir, rel)
                os.makedirs(os.path.dirname(p), exist_ok=True)
                with open(p, "w", encoding="utf-8") as f:
                    f.write(content)
            with mock.patch.object(bundle, "WEB", web_dir), \
                 mock.patch.object(bundle, "DIST", dist_dir), \
                 mock.patch.object(bundle, "echarts_source", return_value=(echarts_src, "stub")):
                buf = io.StringIO()
                with redirect_stdout(buf):
                    bundle.build("index.html", "out.html")
                with open(os.path.join(dist_dir, "out.html"), "r", encoding="utf-8") as f:
                    return f.read(), buf.getvalue()

    def test_inlines_echarts_scripts_styles_and_skips_missing_optional(self):
        html = (
            '<!doctype html><html><head>'
            '<script src="https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js" integrity="sha384-abc"></script>'
            '<link rel="stylesheet" href="css/common.css">'
            '</head><body>'
            '<script src="data/taiex-daily.js"></script>'
            '<script src="data/margin-call.js"></script>'
            '<script src="data/screener.js"></script>'
            '<script src="js/app.js"></script>'
            '</body></html>'
        )
        out, log = self._run_build(html, {
            "css/common.css": "body{color:#111}",
            "data/taiex-daily.js": "window.TAIEX_DATA=[{close:100}];",
            "js/app.js": "var tag='</script>';console.log(tag);",
        })
        self.assertNotIn("<script src=", out)
        self.assertNotIn('<link rel="stylesheet"', out)
        self.assertIn("<script>/* echarts-stub */</script>", out)
        self.assertIn("<style>body{color:#111}</style>", out)
        self.assertIn("window.TAIEX_DATA=[{close:100}];", out)
        self.assertIn(r"var tag='<\/script>';console.log(tag);", out)
        self.assertIn("skipped data/margin-call.js", log)
        self.assertIn("skipped data/screener.js", log)

    def test_fails_when_required_script_is_missing(self):
        html = (
            '<script src="https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js"></script>'
            '<script src="js/missing.js"></script>'
        )
        with self.assertRaises(SystemExit) as ctx:
            self._run_build(html, {})
        self.assertIn("js/missing.js", str(ctx.exception))

    def test_fails_when_echarts_cdn_tag_is_missing(self):
        html = '<html><body><script src="js/app.js"></script></body></html>'
        with self.assertRaises(SystemExit) as ctx:
            self._run_build(html, {"js/app.js": "1;"})
        self.assertIn("ECharts CDN tag", str(ctx.exception))

    def test_fails_when_stylesheet_is_missing(self):
        html = (
            '<script src="https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js"></script>'
            '<link rel="stylesheet" href="css/missing.css">'
        )
        with self.assertRaises(SystemExit) as ctx:
            self._run_build(html, {})
        self.assertIn("css/missing.css", str(ctx.exception))

    def test_vendor_cache_is_versioned_by_cdn_url(self):
        with tempfile.TemporaryDirectory() as tmp:
            vendor_dir = os.path.join(tmp, "vendor")
            os.makedirs(vendor_dir, exist_ok=True)
            # An unversioned legacy v5 cache must NOT satisfy a v6 URL.
            with open(os.path.join(vendor_dir, "echarts.min.js"), "w", encoding="utf-8") as f:
                f.write("/* legacy v5 */")
            with open(os.path.join(vendor_dir, "echarts-6.1.0.min.js"), "w", encoding="utf-8") as f:
                f.write("/* cached v6.1.0 */")
            with mock.patch.object(bundle, "ROOT", tmp), \
                 mock.patch.object(bundle, "VENDOR", vendor_dir):
                src, origin = bundle.echarts_source(
                    "https://cdn.jsdelivr.net/npm/echarts@6.1.0/dist/echarts.min.js"
                )
            self.assertEqual(src, "/* cached v6.1.0 */")
            self.assertEqual(origin, "vendor cache")


if __name__ == "__main__":
    unittest.main(verbosity=2)
