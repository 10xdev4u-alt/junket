#!/usr/bin/env bash
# Install the system tools the suites need, clearing a stale package index.
#
# A GitHub runner can hand back a partial or old index: the update exits 0 and
# the install then finds no candidate. Dropping the cached lists before a retry
# makes it fetch them again instead of reusing the bad copy, and the last
# attempt still fails the job so a genuinely broken mirror stays visible.
#
# Usage: scripts/install_ci_tools.sh PACKAGE...
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: $0 PACKAGE..." >&2
  exit 2
fi

# A runner image carries vendor package lists for tools no suite here uses, and
# some of those mirrors answer 403, which fails the update before the install
# runs: the job never gets tmux. tmux and zsh come from Ubuntu's own archive, so
# drop the vendor lists that only slow the update down or break it. One `sh -c`
# keeps the removal a single call whatever the image happens to hold.
drop_vendor_lists() {
  sudo sh -c 'rm -f /etc/apt/sources.list.d/*microsoft* /etc/apt/sources.list.d/*azure-cli*'
}

missing=()
for package in "$@"; do
  command -v "$package" >/dev/null 2>&1 || missing+=("$package")
done
if [ "${#missing[@]}" -eq 0 ]; then
  exit 0
fi

drop_vendor_lists

attempts=3
for ((attempt = 1; attempt <= attempts; attempt++)); do
  if [ "$attempt" -gt 1 ]; then
    # The folder, not its `*` contents: on a runner that glob expands to
    # hundreds of names, and apt recreates the folder on the next update.
    sudo rm -rf /var/lib/apt/lists
  fi
  # Both calls sit in the condition, so a failed update is retried too. Under
  # `set -e` a bare update would end the script on its first failure.
  if sudo apt-get update -o Acquire::Retries=3 &&
    sudo apt-get install -y -o Acquire::Retries=3 "${missing[@]}"; then
    exit 0
  fi
  printf 'apt-get install failed (attempt %s of %s)\n' "$attempt" "$attempts" >&2
  if [ "$attempt" -lt "$attempts" ]; then
    sleep $((attempt * 5))
  fi
done
exit 1
