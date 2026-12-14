"""Tests for scripts/install_ci_tools.sh.

The script runs against a fake `sudo` and `sleep` on PATH, so every case checks
the apt-get calls it makes, in order, and the exit code. A fake `sudo` counts
failed installs and clears the lists when asked, so a stale index and a truly
broken mirror are both covered.
"""

from __future__ import annotations

import os
import pathlib
import stat
import subprocess
import tempfile
import unittest

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "scripts" / "install_ci_tools.sh"

FAKE_SUDO = """#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_LOG"
case "$1" in
  rm)
    exit 0
    ;;
  apt-get)
    if [ "$2" = "update" ]; then
      count="$(cat "$FAKE_UPDATE_COUNT" 2>/dev/null || echo 0)"
      printf '%s\\n' "$((count + 1))" > "$FAKE_UPDATE_COUNT"
      if [ "$count" -lt "${FAKE_UPDATE_FAILURES:-0}" ]; then
        exit 100
      fi
    fi
    if [ "$2" = "install" ]; then
      count="$(cat "$FAKE_COUNT" 2>/dev/null || echo 0)"
      printf '%s\\n' "$((count + 1))" > "$FAKE_COUNT"
      if [ "$count" -lt "${FAKE_FAILURES:-0}" ]; then
        exit 100
      fi
    fi
    ;;
esac
exit 0
"""

FAKE_SLEEP = """#!/usr/bin/env bash
printf 'sleep %s\\n' "$*" >> "$FAKE_LOG"
"""


class InstallCiToolsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.temp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.log = self.root / "log"
        self.count = self.root / "count"
        self.update_count = self.root / "update-count"
        self.log.write_text("")
        self.write_fake("sudo", FAKE_SUDO)
        self.write_fake("sleep", FAKE_SLEEP)
        self.env = {
            "PATH": f"{self.bin}{os.pathsep}{os.environ['PATH']}",
            "FAKE_LOG": str(self.log),
            "FAKE_COUNT": str(self.count),
            "FAKE_UPDATE_COUNT": str(self.update_count),
            "FAKE_FAILURES": "0",
        }

    def tearDown(self) -> None:
        self.temp.cleanup()

    def write_fake(self, name: str, source: str) -> None:
        path = self.bin / name
        path.write_text(source)
        path.chmod(path.stat().st_mode | stat.S_IXUSR)

    def run_script(
        self, *packages: str, failures: int = 0, update_failures: int = 0
    ) -> subprocess.CompletedProcess[str]:
        env = dict(self.env)
        env["FAKE_FAILURES"] = str(failures)
        env["FAKE_UPDATE_FAILURES"] = str(update_failures)
        return subprocess.run(
            [str(SCRIPT), *packages],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )

    def calls(self) -> list[str]:
        return [line for line in self.log.read_text().splitlines() if line]

    def test_a_present_tool_makes_no_calls(self) -> None:
        result = self.run_script("bash")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.calls(), [])

    def test_no_arguments_is_a_usage_error(self) -> None:
        result = subprocess.run(
            [str(SCRIPT)],
            env=self.env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("usage:", result.stderr)
        self.assertEqual(self.calls(), [])

    def test_a_missing_tool_is_installed_after_one_update(self) -> None:
        result = self.run_script("junket-missing-tool")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            self.calls(),
            [
                "sh -c rm -f /etc/apt/sources.list.d/*microsoft* /etc/apt/sources.list.d/*azure-cli*",
                "apt-get update -o Acquire::Retries=3",
                "apt-get install -y -o Acquire::Retries=3 junket-missing-tool",
            ],
        )

    def test_a_failed_install_clears_the_lists_and_retries(self) -> None:
        result = self.run_script("junket-missing-tool", failures=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            self.calls(),
            [
                "sh -c rm -f /etc/apt/sources.list.d/*microsoft* /etc/apt/sources.list.d/*azure-cli*",
                "apt-get update -o Acquire::Retries=3",
                "apt-get install -y -o Acquire::Retries=3 junket-missing-tool",
                "sleep 5",
                "rm -rf /var/lib/apt/lists",
                "apt-get update -o Acquire::Retries=3",
                "apt-get install -y -o Acquire::Retries=3 junket-missing-tool",
            ],
        )

    def test_a_failed_update_retries_the_pair(self) -> None:
        result = self.run_script("junket-missing-tool", update_failures=1)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(
            self.calls(),
            [
                "sh -c rm -f /etc/apt/sources.list.d/*microsoft* /etc/apt/sources.list.d/*azure-cli*",
                "apt-get update -o Acquire::Retries=3",
                "sleep 5",
                "rm -rf /var/lib/apt/lists",
                "apt-get update -o Acquire::Retries=3",
                "apt-get install -y -o Acquire::Retries=3 junket-missing-tool",
            ],
        )

    def test_a_broken_mirror_fails_after_the_last_attempt(self) -> None:
        result = self.run_script("junket-missing-tool", failures=3)
        self.assertEqual(result.returncode, 1)
        calls = self.calls()
        self.assertEqual(calls.count("apt-get install -y -o Acquire::Retries=3 junket-missing-tool"), 3)
        self.assertEqual(calls.count("rm -rf /var/lib/apt/lists"), 2)
        self.assertEqual(
            calls.count("sh -c rm -f /etc/apt/sources.list.d/*microsoft* /etc/apt/sources.list.d/*azure-cli*"),
            1,
        )
        # No sleep after the last attempt, so a broken mirror costs no extra time.
        self.assertEqual(calls.count("sleep 5"), 1)
        self.assertEqual(calls.count("sleep 10"), 1)
        self.assertEqual(calls[-1], "apt-get install -y -o Acquire::Retries=3 junket-missing-tool")

    def test_every_missing_tool_goes_in_one_install(self) -> None:
        result = self.run_script("junket-missing-one", "junket-missing-two")
        self.assertEqual(result.returncode, 0, result.stderr)
        installs = [line for line in self.calls() if line.startswith("apt-get install")]
        self.assertEqual(
            installs,
            ["apt-get install -y -o Acquire::Retries=3 junket-missing-one junket-missing-two"],
        )


if __name__ == "__main__":
    unittest.main()
