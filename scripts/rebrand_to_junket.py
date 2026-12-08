#!/usr/bin/env python3
"""Rename the fork's user-visible surface from fx to Junket.

Run with --report (default) to see what would change; --apply writes.
The rule set is deliberately narrow: see docs/DECISIONS.md D-19.

  * Env names: string literals and docs tokens FX_* -> JUNKET_*
  * Profile dir: `.junket` only when it is not part of an identifier
    (`acp_types.fxMetaBool`, `sh.fx/delivery`, `.fxtape` stay)
  * Terminal store dir: junket-process-v1 -> junket-process-v1
  * Binary and brand strings are handled by hand; this script lists them.

`~/.junket` is migrated with rename(2) by the first run, so saved profiles
move; nothing else about the tree is allowed to change meaning.
"""

from __future__ import annotations

import argparse
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

SKIP_DIRS = {".git", ".zig-cache", "zig-out", "node_modules", ".cache"}
SKIP_PATHS = {
    "docs/research",       # upstream notes, not shipped prose
    "LICENSE",
    "NOTICE",
}
TEXT_SUFFIXES = {
    ".zig", ".md", ".ts", ".js", ".sh", ".py", ".json", ".toml", ".yml", ".yaml",
    ".txt", ".zsh", ".bash", ".mjs", ".css", ".html",
}

# `JUNKET_HOME`, `"JUNKET_PROVIDER"`, `$JUNKET_HOME`, `JUNKET_TEST_*` but not `PREFIX_FX_` or
# `__fx_`. At least one character must follow the underscore, or the bare
# `FX_` in a prefix-building helper counts as a name of its own.
ENV_RE = re.compile(r"(?<![A-Za-z0-9_])(FX_[A-Z0-9_]+)")
# `.junket` as a path segment: after / ~ " ' space or start, before / " ' space or end.
# Not `acp_types.fxMetaBool`, `sh.fx/delivery`, `.fxtape`, `libfx.fx`.
PROFILE_RE = re.compile(r"""(?<![A-Za-z0-9_])(\.fx)(?=[/"'`\s\\]|$)""")
TERMINAL_RE = re.compile(r"junket-process-v1")


def is_text(path: str) -> bool:
    return any(path.endswith(suffix) for suffix in TEXT_SUFFIXES)


def iter_files(root: str):
    for dirpath, dirnames, filenames in os.walk(root):
        rel_dir = os.path.relpath(dirpath, root)
        if rel_dir == ".":
            rel_dir = ""
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in filenames:
            rel = os.path.join(rel_dir, name) if rel_dir else name
            if any(rel == skip or rel.startswith(skip + "/") for skip in SKIP_PATHS):
                continue
            if is_text(rel) and not os.path.islink(os.path.join(root, rel)):
                yield rel


def plan(root: str):
    hits = {"env": [], "profile": [], "terminal": []}
    for rel in sorted(iter_files(root)):
        try:
            with open(os.path.join(root, rel), "r", encoding="utf-8") as handle:
                text = handle.read()
        except (UnicodeDecodeError, OSError):
            continue
        for kind, pattern in (("env", ENV_RE), ("profile", PROFILE_RE), ("terminal", TERMINAL_RE)):
            matches = list(pattern.finditer(text))
            if matches:
                hits[kind].append((rel, len(matches)))
    return hits


def rename_env(match: re.Match[str]) -> str:
    # Group 1 is the whole `JUNKET_NAME`; strip the three-character prefix so the
    # result is `JUNKET_NAME`, not `JUNKET_FX_NAME`.
    return "JUNKET_" + match.group(1)[3:]


def apply(root: str):
    changed = []
    for rel in sorted(iter_files(root)):
        path = os.path.join(root, rel)
        try:
            with open(path, "r", encoding="utf-8") as handle:
                text = handle.read()
        except (UnicodeDecodeError, OSError):
            continue
        new = ENV_RE.sub(rename_env, text)
        new = PROFILE_RE.sub(".junket", new)
        new = TERMINAL_RE.sub("junket-process-v1", new)
        if new != text:
            with open(path, "w", encoding="utf-8") as handle:
                handle.write(new)
            changed.append(rel)
    return changed


def env_inventory(root: str):
    names = {}
    for rel in iter_files(root):
        try:
            with open(os.path.join(root, rel), "r", encoding="utf-8") as handle:
                text = handle.read()
        except (UnicodeDecodeError, OSError):
            continue
        for name in ENV_RE.findall(text):
            names.setdefault(name, 0)
            names[name] += 1
    return names


def brand_sites(root: str):
    """Uppercase/quoted places a codemod may not touch: list them for review."""
    needles = ('"fx"', "fx: ", ".fx.sh", "fx.sh", "𝒇x", "com.vercel.fx")
    found = []
    for rel in iter_files(root):
        try:
            with open(os.path.join(root, rel), "r", encoding="utf-8") as handle:
                text = handle.read()
        except (UnicodeDecodeError, OSError):
            continue
        count = sum(text.count(needle) for needle in needles)
        if count:
            found.append((rel, count))
    return found


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--root", default=ROOT)
    args = parser.parse_args()

    if args.apply:
        changed = apply(args.root)
        print(f"rewrote {len(changed)} files")
        return 0

    hits = plan(args.root)
    print("== rename plan ==")
    for kind in ("env", "profile", "terminal"):
        total = sum(count for _, count in hits[kind])
        print(f"{kind:9} {total:5} occurrences in {len(hits[kind]):3} files")
    print()
    print("== env names ==")
    names = env_inventory(args.root)
    print(f"{len(names)} unique: " + " ".join(sorted(names)[:12]) + " ...")
    print()
    print("== brand sites for a hand edit ==")
    for rel, count in sorted(brand_sites(args.root), key=lambda item: -item[1])[:20]:
        print(f"{count:4}  {rel}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
