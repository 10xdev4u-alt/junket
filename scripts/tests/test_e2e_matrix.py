from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from scripts import e2e_matrix

# A marked suite that writes the file junket reads: nothing to report.
CLEAN = """// e2e-matrix
import { test } from "./e2e-part";

test("writes a project setting", () => {
  writeFileSync(join(root, ".junket.json"), JSON.stringify({ context: false }));
});
"""

# A marked suite that still writes the name no build reads, on line 5, with no
# marker: the guard reports it.
STALE = """// e2e-matrix
import { test } from "./e2e-part";

test("writes a project setting", () => {
  writeFileSync(join(root, ".fx.json"), JSON.stringify({ context: false }));
});
"""


def marked_with(*lines: str) -> str:
    return "// e2e-matrix\n" + "\n".join(lines) + "\n"


class StaleLegacyNamesTest(unittest.TestCase):
    def test_a_plain_legacy_name_is_reported_by_line(self):
        self.assertEqual(
            e2e_matrix.stale_legacy_names(marked_with("", 'writeFileSync(join(root, ".fx.json"), bytes);')),
            [3],
        )

    def test_a_marker_on_the_line_excuses_it(self):
        text = marked_with(
            '// legacy-file: nothing reads it, so the run must leave it alone.',
            'writeFileSync(join(root, ".fx.json"), bytes);',
        )
        self.assertEqual(e2e_matrix.stale_legacy_names(text), [])

    def test_a_marker_on_the_line_above_excuses_it(self):
        text = marked_with(
            '// legacy-file: the inert bytes are the assertion.',
            'expect(readFileSync(join(root, ".fx.json"), "utf8")).toBe(bytes);',
        )
        self.assertEqual(e2e_matrix.stale_legacy_names(text), [])

    def test_the_marked_name_is_never_reported(self):
        text = marked_with('writeFileSync(join(root, ".junket.json"), bytes);')
        self.assertEqual(e2e_matrix.stale_legacy_names(text), [])

    def test_each_unmarked_line_is_reported(self):
        text = marked_with(
            'writeFileSync(join(root, ".fx.json"), one);',
            'writeFileSync(join(root, ".fx.json"), two);',
        )
        self.assertEqual(e2e_matrix.stale_legacy_names(text), [2, 3])


class MainTest(unittest.TestCase):
    def run_main(
        self,
        files: dict[str, str],
        out_of_matrix: dict[str, str] | None = None,
    ) -> tuple[int, str, str]:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, text in files.items():
                (root / name).write_text(text, encoding="utf-8")
            stdout, stderr = io.StringIO(), io.StringIO()
            with mock.patch.object(e2e_matrix, "FILES", root), mock.patch.object(
                e2e_matrix, "OUT_OF_MATRIX", out_of_matrix or {}
            ), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                code = e2e_matrix.main()
            return code, stdout.getvalue(), stderr.getvalue()

    def test_prints_only_the_marked_files(self):
        code, stdout, stderr = self.run_main({"clean.test.ts": CLEAN})
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(stdout), ["clean.test.ts"])
        self.assertEqual(stderr, "")

    def test_reports_a_stale_name_and_prints_no_matrix(self):
        code, stdout, stderr = self.run_main({"stale.test.ts": STALE})
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("stale.test.ts:5", stderr)
        self.assertIn(".junket.json", stderr)

    def test_no_marked_file_fails(self):
        code, stdout, stderr = self.run_main({"plain.test.ts": 'test("x", () => {});\n'})
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("// e2e-matrix", stderr)

    def test_a_suite_with_no_marker_and_no_reason_fails(self):
        code, stdout, stderr = self.run_main(
            {"clean.test.ts": CLEAN, "plain.test.ts": 'test("x", () => {});\n'}
        )
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("tests/e2e/plain.test.ts", stderr)
        self.assertIn("OUT_OF_MATRIX", stderr)

    def test_a_suite_that_says_why_it_stays_out_is_allowed(self):
        code, stdout, stderr = self.run_main(
            {"clean.test.ts": CLEAN, "plain.test.ts": 'test("x", () => {});\n'},
            {"plain.test.ts": "tests the host route (D-20)"},
        )
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(stdout), ["clean.test.ts"])
        self.assertEqual(stderr, "")

    def test_a_listed_suite_that_opts_in_must_leave_the_list(self):
        code, stdout, stderr = self.run_main(
            {"clean.test.ts": CLEAN}, {"clean.test.ts": "tests the host route (D-20)"}
        )
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("clean.test.ts", stderr)
        self.assertIn("OUT_OF_MATRIX", stderr)

    def test_a_listed_suite_that_is_gone_must_leave_the_list(self):
        code, stdout, stderr = self.run_main(
            {"clean.test.ts": CLEAN}, {"gone.test.ts": "tests the host route (D-20)"}
        )
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("gone.test.ts", stderr)


if __name__ == "__main__":
    unittest.main()
