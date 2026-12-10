"""Print the end-to-end files that join the CI matrix, as one JSON array.

A file opts in with one line of its own:

    // e2e-matrix

The line is a comment, so it changes nothing about how the file runs. It is
also the whole registration: adding a file to the matrix is an edit to that
file alone, and two pull requests that port two files never edit the same line
of the workflow. The old inline list in `.github/workflows/e2e.yml` made every
port conflict with every other port, and resolving one meant a push that
restarted the suite it had already passed.

The workflow runs this script before the matrix job and feeds the output to
`strategy.matrix.file`, so the names in the workflow and the files on disk
cannot drift apart.
"""

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FILES = ROOT / "tests" / "e2e"
# A line that holds only the marker, so prose that mentions it does not opt a
# file in. The trailing comment text is allowed and ignored.
MARKER = re.compile(r"^\s*//\s*e2e-matrix(?:\s.*)?$", re.MULTILINE)


def main() -> int:
    marked = sorted(
        path.name
        for path in FILES.glob("*.test.ts")
        if MARKER.search(path.read_text(encoding="utf-8"))
    )
    if not marked:
        print(
            "No file under tests/e2e opts into the matrix with '// e2e-matrix'.",
            file=sys.stderr,
        )
        return 1
    print(json.dumps(marked))
    return 0


if __name__ == "__main__":
    sys.exit(main())
