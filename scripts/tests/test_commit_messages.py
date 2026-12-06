"""Tests for scripts/commit_messages.sh on small git repositories."""

from __future__ import annotations

import os
import pathlib
import subprocess
import tempfile
import unittest


REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT_PATH = REPO_ROOT / "scripts" / "commit_messages.sh"


class CheckCommitMessagesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temp.name)
        # A global git config would sign these commits with the developer's key
        # and read their name, so the test supplies its own identity instead.
        self.env = {
            "PATH": os.environ["PATH"],
            "HOME": self.temp.name,
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
            "LC_ALL": "C",
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }
        self.git("init", "-q")
        self.base = self.commit("chore: start the repository")

    def tearDown(self) -> None:
        self.temp.cleanup()

    def git(self, *args: str) -> str:
        result = subprocess.run(
            ["git", *args],
            cwd=self.root,
            env=self.env,
            check=True,
            capture_output=True,
        )
        return result.stdout.decode().strip()

    def commit(self, subject: str, body: str | None = None) -> str:
        message = subject if body is None else f"{subject}\n\n{body}"
        self.git("commit", "-q", "--allow-empty", "-m", message)
        return self.git("rev-parse", "HEAD")

    def check(self, **env: str) -> tuple[int, str]:
        result = subprocess.run(
            ["sh", str(SCRIPT_PATH), f"{self.base}..HEAD"],
            cwd=self.root,
            env={**self.env, **env},
            capture_output=True,
        )
        return result.returncode, (result.stdout + result.stderr).decode("utf-8", "replace")

    def test_no_commits_on_the_branch_passes(self) -> None:
        code, output = self.check()
        self.assertEqual(0, code, output)
        self.assertIn("No commits", output)

    def test_a_conventional_subject_passes(self) -> None:
        for subject in (
            "feat: carry the lease URL",
            "fix(configured-provider): keep the pair together",
            "ci!: stop running the upstream pipeline",
            "revert: undo a bad import",
        ):
            with self.subTest(subject=subject):
                self.commit(subject)
                code, output = self.check()
                self.assertEqual(0, code, output)

    def test_a_subject_with_no_type_fails(self) -> None:
        self.commit("add a lease URL")
        code, output = self.check()
        self.assertEqual(1, code, output)
        self.assertIn("names no type", output)

    def test_a_type_outside_the_list_fails_the_way_it_did_on_a_real_commit(self) -> None:
        # This is the subject a real commit on this repository had before the
        # check existed: a plausible word that is not a type.
        self.commit("model: UrlFollowsToken: carry the lease URL with the token in ConfiguredAuth")
        code, output = self.check()
        self.assertEqual(1, code, output)
        self.assertIn("names no type", output)

    def test_a_subject_over_72_bytes_fails(self) -> None:
        subject = "docs: " + "x" * 66  # 72 bytes
        self.commit(subject)
        code, output = self.check()
        self.assertEqual(0, code, output)

        self.commit("docs: " + "x" * 67)  # 73 bytes
        code, output = self.check()
        self.assertEqual(1, code, output)
        self.assertIn("over the 72 limit", output)

    def test_a_subject_that_ends_with_a_period_fails(self) -> None:
        self.commit("docs: describe the fork.")
        code, output = self.check()
        self.assertEqual(1, code, output)
        self.assertIn("ends with a period", output)

    def test_an_attribution_trailer_fails(self) -> None:
        self.commit("docs: describe the fork", "Co-Authored-By: Someone <someone@example.com>")
        code, output = self.check()
        self.assertEqual(1, code, output)
        self.assertIn("attribution trailer", output)

    def test_a_generated_with_footer_fails(self) -> None:
        self.commit("docs: describe the fork", "Generated with a tool")
        code, output = self.check()
        self.assertEqual(1, code, output)
        self.assertIn("generated with", output)

    def test_a_robot_footer_fails(self) -> None:
        self.commit("docs: describe the fork", "\N{ROBOT FACE} Generated with a tool")
        code, output = self.check()
        self.assertEqual(1, code, output)
        self.assertIn("robot footer", output)

    def test_a_body_line_that_mentions_generation_without_claiming_it_passes(self) -> None:
        # The rule is about the claim, not the words: this commit's own message
        # has to be able to describe the rule it is adding.
        self.commit(
            "docs: describe the fork",
            'It refuses a line that begins with "Generated with", and a trailer that claims co-authorship.',
        )
        code, output = self.check()
        self.assertEqual(0, code, output)

    def test_the_ci_environment_variables_select_the_range(self) -> None:
        self.commit("nope")
        result = subprocess.run(
            ["sh", str(SCRIPT_PATH)],
            cwd=self.root,
            env={**self.env, "BASE_SHA": self.base, "HEAD_SHA": "HEAD"},
            capture_output=True,
        )
        self.assertEqual(1, result.returncode, result.stdout + result.stderr)

    def test_every_problem_on_the_branch_is_reported(self) -> None:
        self.commit("nope one")
        self.commit("nope two")
        code, output = self.check()
        self.assertEqual(1, code, output)
        self.assertIn("nope one", output)
        self.assertIn("nope two", output)
        self.assertIn("2 problem(s)", output)


if __name__ == "__main__":
    unittest.main()
