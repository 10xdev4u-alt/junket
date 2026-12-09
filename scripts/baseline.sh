#!/usr/bin/env bash
#
# Re-measure the numbers in docs/BASELINE.md on this machine.
#
# Writes a markdown table to stdout and JSON to the directory in $1. Every build
# is cold: the script removes `.zig-cache` and `zig-out` before each one, then
# records the wall time and the installed binary's size. Startup is measured
# with hyperfine against a throwaway HOME so a real profile is never read.
#
# Usage:
#   scripts/baseline.sh [output-dir]
#
# Requires: zig 0.17.1 on PATH, hyperfine, python3, strip.

set -euo pipefail

REPO_ROOT="$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)"
OUT_DIR="${1:-${REPO_ROOT}/baseline-out}"
ZIG="${ZIG:-zig}"
BIN="${REPO_ROOT}/zig-out/bin/junket"
RUNS="${BASELINE_RUNS:-50}"
WARMUP="${BASELINE_WARMUP:-5}"

mkdir -p "$OUT_DIR"
rm -rf "${REPO_ROOT}/.zig-cache" "${REPO_ROOT}/zig-out"

if ! command -v "$ZIG" >/dev/null 2>&1; then
  echo "baseline: $ZIG is not on PATH" >&2
  exit 1
fi
if ! command -v hyperfine >/dev/null 2>&1; then
  echo "baseline: hyperfine is not installed" >&2
  exit 1
fi

# The startup rows need a hyperfine that reads `--shell=none` as "no shell".
# Older releases take `none` for a program name and fail after the two builds,
# which is a long way to wait to learn that. One run against /bin/true is the
# whole check.
if ! hyperfine --shell=none --runs 1 --warmup 0 --export-json "$OUT_DIR/preflight.json" /bin/true >/dev/null 2>&1; then
  echo "baseline: this hyperfine does not support --shell=none ($(hyperfine --version 2>&1))" >&2
  exit 1
fi
rm -f "$OUT_DIR/preflight.json"

cpu="$(sed -n 's/^Model name:[[:space:]]*//p' /proc/cpuinfo 2>/dev/null | head -1)"
[ -n "$cpu" ] || cpu="$(uname -m)"
cores="$(nproc 2>/dev/null || echo unknown)"
zig_version="$("$ZIG" version)"
commit="$(git -C "$REPO_ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"

measure_build() {
  local label="$1"
  shift
  rm -rf "${REPO_ROOT}/.zig-cache" "${REPO_ROOT}/zig-out"
  local start
  start="$(date +%s)"
  (CDPATH='' cd -- "$REPO_ROOT" && "$ZIG" "$@")
  local elapsed=$(( $(date +%s) - start ))
  local size
  size="$(stat -c %s "$BIN")"
  printf '%s\t%s\t%s\n' "$label" "$elapsed" "$size"
}

debug_row="$(measure_build debug build)"
release_row="$(measure_build release build -Doptimize=ReleaseSafe)"

release_seconds="$(printf '%s' "$release_row" | cut -f2)"
release_bytes="$(printf '%s' "$release_row" | cut -f3)"
debug_seconds="$(printf '%s' "$debug_row" | cut -f2)"
debug_bytes="$(printf '%s' "$debug_row" | cut -f3)"

stripped_copy="${OUT_DIR}/junket-stripped"
cp "$BIN" "$stripped_copy"
strip "$stripped_copy"
stripped_bytes="$(stat -c %s "$stripped_copy")"
rm -f "$stripped_copy"

version="$("$BIN" --version)"
home="$(mktemp -d)"
trap 'rm -rf "$home"' EXIT
mkdir -p "${home}/.junket"
chmod 700 "${home}/.junket"

HOME="$home" hyperfine --shell=none --runs "$RUNS" --warmup "$WARMUP" \
  --export-json "${OUT_DIR}/version.json" \
  --command-name "junket --version" \
  "$BIN --version" >/dev/null
HOME="$home" hyperfine --shell=none --runs "$RUNS" --warmup "$WARMUP" \
  --export-json "${OUT_DIR}/help.json" \
  --command-name "junket --help" \
  "$BIN --help" >/dev/null

read -r version_mean version_min version_max < <(python3 - "${OUT_DIR}/version.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))["results"][0]
print(f"{r['mean']*1000:.1f} {r['min']*1000:.1f} {r['max']*1000:.1f}")
PY
)
read -r help_mean help_min help_max < <(python3 - "${OUT_DIR}/help.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))["results"][0]
print(f"{r['mean']*1000:.1f} {r['min']*1000:.1f} {r['max']*1000:.1f}")
PY
)

python3 - "$OUT_DIR" "$commit" "$cpu" "$cores" "$zig_version" \
  "$debug_seconds" "$debug_bytes" "$release_seconds" "$release_bytes" \
  "$stripped_bytes" "$version" "$version_mean" "$version_min" "$version_max" \
  "$help_mean" "$help_min" "$help_max" "$RUNS" <<'PY'
import json, sys

(out, commit, cpu, cores, zig_version, debug_seconds, debug_bytes,
 release_seconds, release_bytes, stripped_bytes, version, version_mean,
 version_min, version_max, help_mean, help_min, help_max, runs) = sys.argv[1:]

def mib(n: str) -> str:
    value = int(n) / 1_048_576
    return f"{value:,.2f} MiB"

payload = {
    "commit": commit,
    "host": {"cpu": cpu, "logical_cores": cores, "zig": zig_version},
    "build": {
        "debug_seconds": int(debug_seconds),
        "debug_bytes": int(debug_bytes),
        "release_seconds": int(release_seconds),
        "release_bytes": int(release_bytes),
        "stripped_bytes": int(stripped_bytes),
    },
    "startup": {
        "version": {"mean_ms": float(version_mean), "min_ms": float(version_min), "max_ms": float(version_max)},
        "help": {"mean_ms": float(help_mean), "min_ms": float(help_min), "max_ms": float(help_max)},
    },
    "version": version,
}
with open(f"{out}/baseline.json", "w", encoding="utf-8") as handle:
    json.dump(payload, handle, indent=2)
    handle.write("\n")

print("## Baseline measurement")
print()
print(f"- Commit: `{commit}`")
print(f"- Host: {cpu}, {cores} logical cores")
print(f"- Toolchain: Zig {zig_version}")
print(f"- Binary: `zig-out/bin/junket` (`{version}`)")
print()
print("| Measurement | Command | Result |")
print("|---|---|---|")
print(f"| Debug build, cold | `zig build` | {debug_seconds} s, {mib(debug_bytes)} |")
print(f"| ReleaseSafe build, cold | `zig build -Doptimize=ReleaseSafe` | {release_seconds} s, {mib(release_bytes)} |")
print(f"| ReleaseSafe, stripped | `strip` on a copy | {mib(stripped_bytes)} |")
print(f"| Version startup | `junket --version` | {version_mean} ms mean ({version_min}–{version_max} ms, {runs} runs) |")
print(f"| Help startup | `junket --help` | {help_mean} ms mean ({help_min}–{help_max} ms, {runs} runs) |")
PY
