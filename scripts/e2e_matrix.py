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

A suite can also stay out for a reason no port can change: it tests the host
route D-20 keeps for embeddings, or a mode a configured connection refuses.
Those are named in `OUT_OF_MATRIX` with one line of why. Every file under
`tests/e2e` is therefore either in the matrix or accounted for, so a new suite
cannot quietly never run in CI.

The script also guards the project settings file's name. Junket reads
`.junket.json` (`src/core/config/config_runtime.zig:1064`), and a suite that
still writes `.fx.json` puts a project setting into a file nothing reads, so
its case passes or fails for the wrong reason. A file whose subject *is* that
inert behavior says so with a marker on its line, or on the line above it:

    // legacy-file: nothing reads .fx.json, so the run must leave it alone.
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
# The project settings file junket reads. A test that means a project setting
# writes this name.
PROJECT_FILE = ".junket.json"
# The name no build reads any more. A test that names it must mark why.
LEGACY_FILE = ".fx.json"
LEGACY_MARKER = re.compile(r"//\s*legacy-file:")

# The suites that cannot join the matrix, with the reason in one line each.
# Every file under tests/e2e is either marked `// e2e-matrix` or named here: a
# new suite with neither would never run in CI, and nothing would say so.
OUT_OF_MATRIX = {
    "acp.test.ts": "not ported yet: what remains drives the host route (D-20) or a team, subscription, or fast-mode surface a connection has no equivalent of (D-25); the configured families run in acp-configured.test.ts",
    "auth-refresh.test.ts": "tests the saved fx_login refresh, which a connection has no issuer for (D-25)",
    "gateway-stream-lifecycle.test.ts": "tests the host route's stream lifecycle, which no user reaches (D-20)",
    "provider-compaction.test.ts": "tests provider compaction, a host-route reply block (D-20)",
    "tui-tool-story.test.ts": "tests the host route's provider tool story (D-20)",
    "ultrafast-fake-gateway.test.ts": "tests fast mode, which a configured connection refuses (D-20)",
}


def stale_legacy_names(text: str) -> list[int]:
    """The 1-based lines that name the legacy project file without a marker.

    The marker may sit on the line itself or on the line above it, so a long
    line does not have to carry a comment as well.
    """
    lines = text.splitlines()

    def marked(line: str) -> bool:
        return LEGACY_MARKER.search(line) is not None

    return [
        number
        for number, line in enumerate(lines, start=1)
        if LEGACY_FILE in line
        and not marked(line)
        and not (number > 1 and marked(lines[number - 2]))
    ]


def matrix_files() -> dict[Path, str]:
    """The marked files, by path, with their text read once each."""
    files: dict[Path, str] = {}
    for path in sorted(FILES.glob("*.test.ts")):
        text = path.read_text(encoding="utf-8")
        if MARKER.search(text):
            files[path] = text
    return files


def unaccounted_files(files: dict[Path, str]) -> list[str]:
    """The suites that neither opt into the matrix nor say why they stay out."""
    marked = {path.name for path in files}
    return [
        path.name
        for path in sorted(FILES.glob("*.test.ts"))
        if path.name not in marked and path.name not in OUT_OF_MATRIX
    ]


def stale_out_of_matrix(files: dict[Path, str]) -> list[str]:
    """The OUT_OF_MATRIX entries that no longer describe a file left out."""
    marked = {path.name for path in files}
    return [
        name
        for name in sorted(OUT_OF_MATRIX)
        if name in marked or not (FILES / name).is_file()
    ]


def main() -> int:
    files = matrix_files()
    if not files:
        print(
            "No file under tests/e2e opts into the matrix with '// e2e-matrix'.",
            file=sys.stderr,
        )
        return 1
    unaccounted = unaccounted_files(files)
    if unaccounted:
        print(
            "These suites neither opt into the matrix with '// e2e-matrix' nor say "
            "in OUT_OF_MATRIX why they cannot run on a configured connection:",
            file=sys.stderr,
        )
        for name in unaccounted:
            print(f"  tests/e2e/{name}", file=sys.stderr)
        return 1
    stale_accounts = stale_out_of_matrix(files)
    if stale_accounts:
        print(
            "OUT_OF_MATRIX names suites that now opt into the matrix or no longer "
            "exist. Take them off the list:",
            file=sys.stderr,
        )
        for name in stale_accounts:
            print(f"  {name}", file=sys.stderr)
        return 1
    stale = [
        f"tests/e2e/{path.name}:{number}"
        for path, text in files.items()
        for number in stale_legacy_names(text)
    ]
    if stale:
        print(
            f"These matrix files name the legacy project file {LEGACY_FILE}, which no "
            f"build reads. Write {PROJECT_FILE} for a project setting, or mark the line "
            "with '// legacy-file:' when the inert name is the test's subject:",
            file=sys.stderr,
        )
        for place in stale:
            print(f"  {place}", file=sys.stderr)
        return 1
    print(json.dumps(sorted(path.name for path in files)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
