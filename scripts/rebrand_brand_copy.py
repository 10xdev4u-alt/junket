#!/usr/bin/env python3
"""Rename the standalone brand word `fx` to `junket` in user-facing text.

`rebrand_to_junket.py` renamed the profile, environment and terminal store.
This second pass changes the word users read, and nothing else:

  * Zig: only inside string literals, never in code, comments or identifiers.
    `"fx"` by itself is skipped: it is a wire value somewhere (ACP `_meta.fx`,
    `extern "fx"`, `AI_AGENT`, OAuth `originator`), and D-19 says those stay.
  * Docs and the issue template: prose only, with `.fx` paths, `fx-` prefixes,
    `libfx`, `__fx_`, `fxMetaBool` and similar identifiers left alone.

Run with --report (default) to see counts; --apply writes.
"""

from __future__ import annotations

import argparse
import os
import re

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

SKIP_DIRS = {".git", ".zig-cache", "zig-out", "node_modules", ".cache"}
SKIP_PATHS = {"docs/research", "LICENSE", "NOTICE"}
# The rename scripts describe `fx` on purpose.
SKIP_FILES = {"scripts/rebrand_to_junket.py", "scripts/rebrand_brand_copy.py"}

DOC_SUFFIXES = {".md", ".ts", ".js", ".sh", ".yml", ".yaml", ".json", ".txt"}

# Prose position inside a Zig literal: not preceded by an identifier or path
# character, and followed by whitespace or sentence punctuation. A quote after
# (`"fx"`, `"fx":`) is not prose, which keeps JSON keys and bare wire values
# out. A negative lookbehind is required, not a positive one: the brand word
# also starts literals (`"fx v"`, `"fx can access AI models"`).
ZIG_BRAND = re.compile(r'(?<![A-Za-z0-9_.\-/@])(fx)(?=[\s.,:;!?)\\\]]|$)')
ZIG_LITERAL = re.compile(r'"((?:[^"\\]|\\.)*)"')

# Docs: a standalone word, not a path segment, flag, or identifier.
DOC_BRAND = re.compile(r"(?<![A-Za-z0-9_.\-/@])fx(?![A-Za-z0-9_\-/@])")


def iter_files(root: str):
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = os.path.relpath(dirpath, root)
        if rel_dir == ".":
            rel_dir = ""
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in filenames:
            rel = os.path.join(rel_dir, name) if rel_dir else name
            if rel in SKIP_FILES or any(rel.startswith(skip + "/") for skip in SKIP_PATHS):
                continue
            path = os.path.join(root, rel)
            if os.path.islink(path):
                continue
            if rel.endswith(".zig") or os.path.splitext(rel)[1] in DOC_SUFFIXES:
                yield rel


def rewrite_zig(text: str) -> str:
    def literal(match: re.Match[str]) -> str:
        body = match.group(1)
        if body == "fx":
            return match.group(0)
        renamed = ZIG_BRAND.sub("junket", body)
        return match.group(0) if renamed == body else '"' + renamed + '"'

    out = []
    for line in text.split("\n"):
        stripped = line.lstrip()
        if stripped.startswith("\\\\"):
            # A `\\` multiline literal line: the text after the marker is data.
            index = line.index("\\\\") + 2
            head, body = line[:index], line[index:]
            out.append(head + ZIG_BRAND.sub("junket", body))
        else:
            out.append(ZIG_LITERAL.sub(literal, line))
    return "\n".join(out)


def rewrite(rel: str, text: str) -> str:
    # The upstream site does not exist for this fork, and inventing `junket.sh`
    # would be a dead link. Point every fx.sh reference at the repository.
    text = text.replace("[fx.sh/share](https://fx.sh/share)", "the Junket repository")
    text = re.sub(r"https://fx\.sh(?!\w)[^\s)\"'`\\]*", "https://github.com/10xdev4u-alt/junket", text)
    # A word boundary after `sh` matters: `fx.shared` and `fx.shell-...` are
    # namespaced identifiers, not the upstream site.
    text = re.sub(r"(?<![\w.])fx\.sh(?!\w)", "github.com/10xdev4u-alt/junket", text)
    if rel.endswith(".zig"):
        return rewrite_zig(text)
    return DOC_BRAND.sub("junket", text)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--root", default=ROOT)
    parser.add_argument("--show", type=int, default=0, help="print the first N changed lines")
    args = parser.parse_args()

    changed_files = 0
    changed_lines = 0
    shown = 0
    for rel in sorted(iter_files(args.root)):
        path = os.path.join(args.root, rel)
        try:
            with open(path, "r", encoding="utf-8") as handle:
                text = handle.read()
        except (UnicodeDecodeError, OSError):
            continue
        new = rewrite(rel, text)
        if new == text:
            continue
        changed_files += 1
        before = text.count("\n")
        after = new.count("\n")
        assert before == after, f"{rel}: line count changed"
        changed_lines += sum(1 for a, b in zip(text.split("\n"), new.split("\n")) if a != b)
        if shown < args.show:
            for old_line, new_line in zip(text.split("\n"), new.split("\n")):
                if old_line != new_line and shown < args.show:
                    print(f"{rel}:\n  - {old_line.strip()[:150]}\n  + {new_line.strip()[:150]}")
                    shown += 1
        if args.apply:
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(new)

    verb = "rewrote" if args.apply else "would rewrite"
    print(f"{verb} {changed_files} files, {changed_lines} lines")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
