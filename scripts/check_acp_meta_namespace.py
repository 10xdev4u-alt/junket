"""Keep ACP extension keys in the one namespace the server reads.

The ACP server reads its extensions only at `_meta.fx` (`src/acp/types.zig`):
`fxMetaField` looks for `_meta.fx.<key>` and nothing else. A test that writes
`_meta.junket` sends a key the server never reads, so the behavior it asserts
cannot happen and the case proves nothing.

The key reaches a request however a test builds it: a literal
`_meta: { junket: { steer: true } }` across any number of lines, an object it
attaches later as `_meta: meta`, a member access `_meta.junket`, or a bracket
access `_meta["junket"]`. This check names each one with its file and line. It
reads each file as UTF-8 and skips comments and the contents of strings, so
prose that mentions the old key is not a finding.

An alias is followed one step: `_meta: NAME` reads the nearest declaration of
`NAME` above it. A test that copies the object through a second name is not
covered, and its review still checks the namespace.

Usage:
  python3 -m scripts.check_acp_meta_namespace
"""

from __future__ import annotations

import pathlib
import re
import sys

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
TESTS = REPO_ROOT / "tests"

STALE = "junket"
# A `_meta:` property, whose value is an object literal or a name.
META_PROPERTY = re.compile(r"\b_meta\s*:\s*")
# A `_meta.junket` member access.
META_MEMBER = re.compile(r"_meta\s*\.\s*junket\b")
# A bracket access `_meta["junket"]`, read from the string it names.
BRACKET_BEFORE = re.compile("_meta\\s*\\[\\s*[\"'`]?$")
# A property key named `junket` in an object literal or a declaration.
STALE_KEY = re.compile(rf"\b{STALE}\s*:")
OPENERS = "([{"
CLOSERS = ")]}"


def code_mask(source: str) -> tuple[str, list[tuple[int, str]]]:
    """The source with comments and string contents blanked, and its strings.

    The mask keeps every newline and the length of the source, so an offset in
    it is an offset in the source. A template literal's `${...}` expressions are
    blanked with its text: no test writes ACP metadata inside one, because a
    template there is data the model reads.
    """
    masked = list(source)
    strings: list[tuple[int, str]] = []
    index = 0
    length = len(source)

    def blank(start: int, end: int) -> None:
        for position in range(start, end):
            if masked[position] != "\n":
                masked[position] = " "

    while index < length:
        char = source[index]
        following = source[index + 1] if index + 1 < length else ""
        if char == "/" and following == "/":
            end = source.find("\n", index)
            end = length if end < 0 else end
            blank(index, end)
            index = end
        elif char == "/" and following == "*":
            end = source.find("*/", index + 2)
            end = length if end < 0 else end + 2
            blank(index, end)
            index = end
        elif char in "\"'`":
            quote = char
            end = index + 1
            while end < length:
                if source[end] == "\\":
                    end += 2
                    continue
                if source[end] == quote:
                    break
                end += 1
            strings.append((index + 1, source[index + 1:min(end, length)]))
            blank(index + 1, min(end, length))
            index = min(end + 1, length)
        else:
            index += 1
    return "".join(masked), strings


def object_end(masked: str, start: int) -> int:
    """The offset just past the bracket that opens at `start`."""
    depth = 0
    for position in range(start, len(masked)):
        char = masked[position]
        if char in OPENERS:
            depth += 1
        elif char in CLOSERS:
            depth -= 1
            if depth == 0:
                return position + 1
    return len(masked)


def declaration_range(masked: str, name: str, before: int) -> tuple[int, int] | None:
    """The declaration of `name` above `before`, up to its `;` at depth zero."""
    pattern = re.compile(rf"\b(?:const|let|var)\s+{re.escape(name)}\b")
    found = None
    for match in pattern.finditer(masked, 0, before):
        found = match
    if found is None:
        return None
    end = found.end()
    depth = 0
    position = found.end()
    while position < len(masked):
        char = masked[position]
        if char in OPENERS:
            depth += 1
        elif char in CLOSERS:
            depth -= 1
        elif char == ";" and depth == 0:
            end = position
            break
        position += 1
    else:
        end = len(masked)
    return found.start(), end


def meta_offsets(masked: str, strings: list[tuple[int, str]]) -> list[int]:
    """The offsets that name the retired namespace under `_meta`."""
    offsets = [match.start() for match in META_MEMBER.finditer(masked)]
    for start, content in strings:
        if content == STALE and BRACKET_BEFORE.search(masked[:start]):
            offsets.append(start)
    for match in META_PROPERTY.finditer(masked):
        value = match.end()
        while value < len(masked) and masked[value] in " \t\r\n":
            value += 1
        if value >= len(masked):
            continue
        if masked[value] == "{":
            spans = [(value, object_end(masked, value))]
        else:
            name = re.match(r"[A-Za-z_$][\w$]*", masked[value:])
            found = declaration_range(masked, name.group(0), match.start()) if name else None
            spans = [found] if found else []
        for span_start, span_end in spans:
            for key in STALE_KEY.finditer(masked, span_start, span_end):
                offsets.append(key.start())
    return sorted(set(offsets))


def stale_lines(path: pathlib.Path) -> list[int]:
    """The lines of one test file that name the retired namespace."""
    source = path.read_text(encoding="utf-8", errors="replace")
    masked, strings = code_mask(source)
    return [source.count("\n", 0, offset) + 1 for offset in meta_offsets(masked, strings)]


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
        "These tests use the retired `_meta.junket` namespace, a key the server never sees:",
        file=sys.stderr,
    )
    for finding in findings:
        print(f"  {finding}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
