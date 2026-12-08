"""Checks scripts/ci-diff-base.sh, which names the commit CI's change detectors
diff HEAD against.

A pull request's merge commit has the base branch as its first parent, so the
script prints HEAD^1. A merge queue commit can sit on the pull requests queued
before it, or on the other commits of a rebased pull request, so for a
merge_group event the script reads the queue's base from the event and fetches
it instead.
"""

from __future__ import annotations

import json
import os
import pathlib
import subprocess
import tempfile
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "scripts" / "ci-diff-base.sh"


def isolated_env(home: pathlib.Path, **extra: str) -> dict[str, str]:
    """git without the user's or the system's config or any GIT_* variable."""
    return {
        "PATH": os.environ["PATH"],
        "HOME": str(home),
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_AUTHOR_NAME": "test",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "test",
        "GIT_COMMITTER_EMAIL": "test@example.com",
        **extra,
    }


class CiDiffBaseTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name)
        self.home = self.root / "home"
        self.home.mkdir()
        self.origin = self.root / "origin"
        self.origin.mkdir()
        self.git(self.origin, "init", "-q", "-b", "main")
        (self.origin / "base.txt").write_text("base\n", encoding="utf-8")
        self.commit(self.origin, "base")
        self.base = self.rev(self.origin, "HEAD")
        self.commit(self.origin, "tip")
        self.tip = self.rev(self.origin, "HEAD")
        self.checkout = self.root / "checkout"
        # Like actions/checkout with fetch-depth 1: HEAD has no first parent.
        subprocess.run(
            ["git", "clone", "-q", "--depth=1", self.origin.as_uri(), str(self.checkout)],
            check=True,
            env=isolated_env(self.home),
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def git(self, repo: pathlib.Path, *args: str) -> str:
        return subprocess.run(
            ["git", "-C", str(repo), *args],
            check=True,
            capture_output=True,
            text=True,
            env=isolated_env(self.home),
        ).stdout

    def rev(self, repo: pathlib.Path, name: str) -> str:
        return self.git(repo, "rev-parse", name).strip()

    def commit(self, repo: pathlib.Path, message: str) -> None:
        self.git(repo, "add", "-A")
        self.git(repo, "commit", "-q", "--allow-empty", "-m", message)

    def run_script(self, event_name: str, payload: dict | None = None) -> subprocess.CompletedProcess[str]:
        env = isolated_env(self.home, GITHUB_EVENT_NAME=event_name)
        if payload is not None:
            event_path = self.root / "event.json"
            event_path.write_text(json.dumps(payload), encoding="utf-8")
            env["GITHUB_EVENT_PATH"] = str(event_path)
        return subprocess.run(
            ["bash", str(SCRIPT)],
            cwd=self.checkout,
            env=env,
            capture_output=True,
            text=True,
        )

    def test_a_pull_request_diffs_against_its_first_parent(self) -> None:
        (self.checkout / "change.txt").write_text("change\n", encoding="utf-8")
        self.commit(self.checkout, "pull request")

        result = self.run_script("pull_request")

        self.assertEqual(0, result.returncode, result.stderr)
        self.assertEqual(self.tip + "\n", result.stdout)

    def test_a_revision_without_a_first_parent_fails(self) -> None:
        result = self.run_script("pull_request")

        self.assertNotEqual(0, result.returncode)
        self.assertEqual("", result.stdout)
        self.assertIn("HEAD has no first parent", result.stderr)

    def test_a_merge_group_event_prints_the_queue_base(self) -> None:
        result = self.run_script("merge_group", {"merge_group": {"base_sha": self.base}})

        self.assertEqual(0, result.returncode, result.stderr)
        self.assertEqual(self.base + "\n", result.stdout)

    def test_a_merge_group_event_without_a_usable_base_fails(self) -> None:
        for payload in (
            {},
            {"merge_group": {}},
            {"merge_group": {"base_sha": "main"}},
            {"merge_group": {"base_sha": None}},
            {"merge_group": {"base_sha": self.base + "\n"}},
            {"merge_group": {"base_sha": " " + self.base}},
        ):
            with self.subTest(payload=payload):
                result = self.run_script("merge_group", payload)
                self.assertNotEqual(0, result.returncode)
                self.assertEqual("", result.stdout)
                self.assertIn("no base_sha", result.stderr)

    def test_a_merge_group_event_without_its_event_path_fails(self) -> None:
        result = self.run_script("merge_group")

        self.assertNotEqual(0, result.returncode)
        self.assertEqual("", result.stdout)
        self.assertIn("GITHUB_EVENT_PATH is not set", result.stderr)

    def test_a_base_the_remote_does_not_have_fails(self) -> None:
        result = self.run_script("merge_group", {"merge_group": {"base_sha": "0" * 40}})

        self.assertNotEqual(0, result.returncode)
        self.assertEqual("", result.stdout)


if __name__ == "__main__":
    unittest.main()
