"""Tests for scripts/release_notes.py."""

from __future__ import annotations

import pathlib
import sys
import tempfile
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import release_notes  # noqa: E402


CHANGELOG = """# Junket

## 0.2.0

<!-- release:start -->

The newer release.

### Changed

- One thing.

<!-- release:end -->

## 0.1.0

**The first release.**

### Known limits

- A limit.
"""


class SectionTests(unittest.TestCase):
    def test_returns_the_body_of_the_named_section(self) -> None:
        self.assertEqual(
            release_notes.section(CHANGELOG, "0.1.0"),
            "**The first release.**\n\n### Known limits\n\n- A limit.",
        )

    def test_strips_the_release_markers(self) -> None:
        self.assertEqual(
            release_notes.section(CHANGELOG, "0.2.0"),
            "The newer release.\n\n### Changed\n\n- One thing.",
        )

    def test_a_missing_version_is_none(self) -> None:
        self.assertIsNone(release_notes.section(CHANGELOG, "9.9.9"))

    def test_the_last_section_runs_to_the_end_of_the_file(self) -> None:
        self.assertEqual(
            release_notes.section("## 0.1.0\n\nlast\n", "0.1.0"),
            "last",
        )


class MainTests(unittest.TestCase):
    def run_with(self, *args: str) -> tuple[int, str, str]:
        import contextlib
        import io

        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            code = release_notes.main(["release_notes.py", *args])
        return code, stdout.getvalue(), stderr.getvalue()

    def test_a_tag_reads_the_version_without_its_leading_v(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "CHANGELOG.md"
            path.write_text(CHANGELOG, encoding="utf-8")
            code, out, _ = self.run_with("v0.1.0", str(path))
        self.assertEqual(code, 0)
        self.assertTrue(out.startswith("**The first release.**"))

    def test_a_missing_section_fails(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            path = pathlib.Path(temp) / "CHANGELOG.md"
            path.write_text(CHANGELOG, encoding="utf-8")
            code, out, err = self.run_with("v9.9.9", str(path))
        self.assertEqual(code, 1)
        self.assertEqual(out, "")
        self.assertIn("no '## 9.9.9' section", err)


if __name__ == "__main__":
    unittest.main()
