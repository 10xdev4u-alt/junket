#!/usr/bin/env python3
"""Print the CHANGELOG section for a release tag.

The release workflow attaches this text to the GitHub release, so the notes a
person reads come from the same file a reviewer reads in the pull request. A tag
carries a leading ``v`` and the CHANGELOG heading does not; the section runs from
its ``## <version>`` heading to the next one. The ``<!-- release:start -->`` and
``<!-- release:end -->`` markers are stripped, because they only exist to tell
this script where the hand-written notes are.
"""

from __future__ import annotations

import pathlib
import sys

MARKERS = {"<!-- release:start -->", "<!-- release:end -->"}


def section(changelog: str, version: str) -> str | None:
    """Return the body of the ``## version`` section, or None when absent."""
    captured: list[str] = []
    found = False
    for line in changelog.splitlines():
        if line.startswith("## "):
            if found:
                break
            if line[3:].strip() == version:
                found = True
            continue
        if found:
            if line.strip() in MARKERS:
                continue
            captured.append(line)
    if not found:
        return None
    return "\n".join(captured).strip("\n")


def main(argv: list[str]) -> int:
    if len(argv) not in (2, 3):
        print("usage: release_notes.py <tag> [CHANGELOG.md]", file=sys.stderr)
        return 2
    tag = argv[1]
    version = tag[1:] if tag.startswith("v") else tag
    path = pathlib.Path(argv[2] if len(argv) == 3 else "CHANGELOG.md")
    try:
        changelog = path.read_text(encoding="utf-8")
    except OSError as error:
        print(f"release_notes: cannot read {path}: {error}", file=sys.stderr)
        return 1
    body = section(changelog, version)
    if body is None:
        print(f"release_notes: no '## {version}' section in {path}", file=sys.stderr)
        return 1
    print(body)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
