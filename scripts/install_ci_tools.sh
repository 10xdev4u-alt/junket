#!/usr/bin/env bash
# Install the system tools the suites need, retrying the package index.
#
# A GitHub runner can hand back a stale or partial apt index: the update
# succeeds, then the install reports "no installation candidate". Retrying the
# update and the install clears that without hiding a real failure, because the
# last attempt still exits non-zero.
#
# Usage: scripts/install_ci_tools.sh PACKAGE...
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: $0 PACKAGE..." >&2
  exit 2
fi

missing=()
for package in "$@"; do
  command -v "$package" >/dev/null 2>&1 || missing+=("$package")
done
if [ "${#missing[@]}" -eq 0 ]; then
  exit 0
fi

attempts=3
for attempt in $(seq 1 "$attempts"); do
  sudo apt-get update -o Acquire::Retries=3
  if sudo apt-get install -y --no-install-recommends \
    -o Acquire::Retries=3 "${missing[@]}"; then
    exit 0
  fi
  printf 'apt-get install failed (attempt %s of %s)\n' "$attempt" "$attempts" >&2
  sleep $((attempt * 5))
done
exit 1
