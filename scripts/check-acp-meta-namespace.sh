#!/usr/bin/env bash
# ACP extension keys live under the one namespace the server reads.
# scripts/check_acp_meta_namespace.py names each test that uses `_meta.junket`
# with its file and line.

set -euo pipefail

# The repository root is the folder above this script's, found from the
# script's own path with no command substitution, so a line break at the
# end of a folder's name stays in it.
case "${BASH_SOURCE[0]}" in
  */*) scripts_dir="${BASH_SOURCE[0]%/*}" ;;
  *) scripts_dir=. ;;
esac
CDPATH='' cd -- "$scripts_dir/.."

exec python3 -B -m scripts.check_acp_meta_namespace
