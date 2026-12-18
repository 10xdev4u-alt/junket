"""Keep ACP extension keys in the one namespace the server reads.

The ACP server reads its extensions only at `_meta.fx` (`src/acp/types.zig`):
`fxMetaField` looks for `_meta.fx.<key>` and nothing else. A test that writes
`_meta.junket` sends a key the server never reads, so the behavior it asserts
cannot happen and the case proves nothing.

This check names every such key under `tests/`, with its file and line.

Usage:
  python3 -m scripts.check_acp_meta_namespace
"""

from __future__ import annotations

import pathlib
import re
import sys

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
TESTS = REPO_ROOT / "tests"
STALE_KEY = re.compile(r"_meta\s*:\s*\{\s*junket\s*:")
STALE_MEMBER = re.compile(r"_meta\.junket\b")


def stale_lines(path: pathlib.Path) -> list[int]:
    """The lines of one test file that write or read `_meta.junket`."""
    lines = path.read_text().splitlines()
    return [
        number
        for number, line in enumerate(lines, 1)
        if STALE_KEY.search(line) or STALE_MEMBER.search(line)
    ]


def main() -> int:
    findings = []
    for path in sorted(TESTS.rglob("*.ts")):
        for number in stale_lines(path):
            findings.append(f"{path.relative_to(REPO_ROOT)}:{number}")
    if not findings:
        return 0
    print(
        "ACP extensions are read only at `_meta.fx` (src/acp/types.zig).",
        file=sys.stderr,
    )
    print(
        "These tests use `_meta.junket`, a key the server never sees:",
        file=sys.stderr,
    )
    for finding in findings:
        print(f"  {finding}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
