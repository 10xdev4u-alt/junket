#!/bin/sh
# Holds every commit this repository keeps to the rules it writes down.
#
# Usage:
#   scripts/commit_messages.sh                 # this branch against origin/main
#   scripts/commit_messages.sh <base>..<head>  # an explicit range
#
# In CI, BASE_SHA and HEAD_SHA come from the pull request event.
#
# It is not named check-*.sh like the tree-scanning checks, and it is not in
# that loop: those read a checkout, and this one reads a range of commits that
# only a pull request has.
#
# The rules, and why each one exists:
#
#   A conventional type and a lowercase scope in parentheses are optional.
#   The type is what a reader scans a log for, and it is what the changelog
#   generator groups by. A commit that names no type is a commit whose author
#   did not decide what kind of change it was.
#
#   The subject is at most 72 bytes. GitHub truncates a list entry at 72, and
#   a summary that a reader cannot see is not a summary.
#
#   The subject has no trailing period. It is a title, not a sentence.
#
#   No attribution trailer. This repository's commits are written and signed by
#   the people and agents that made them, with no co-author line and no
#   "generated with" footer: the trailer is a claim about authorship that the
#   commit itself already makes through its signature.
#
# A rule a reader can only find in this comment is a rule nobody follows, so
# this script is the rule: it is what CI runs, and it is what a contributor can
# run before pushing.

set -eu

types='feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert'
subject_pattern="^($types)(\([a-z0-9._/-]+\))?!?: .+"

range=${1:-}
if [ -z "$range" ]; then
    base=${BASE_SHA:-}
    if [ -z "$base" ]; then
        base=$(git merge-base origin/main HEAD 2>/dev/null || true)
    fi
    if [ -z "$base" ]; then
        # Named on purpose: the tree-scanning checks run without a range, and a
        # commit check that silently found nothing to check would report success
        # for the wrong reason.
        echo "No base to compare against: pass <base>..<head>, or set BASE_SHA and HEAD_SHA." >&2
        exit 2
    fi
    head=${HEAD_SHA:-HEAD}
    range="$base..$head"
fi

failures=0
count=0

# Reads $short, which the loop below sets to the commit being checked.
problem() {
    printf "commit %s: %s\n" "$short" "$1"
    failures=$((failures + 1))
}

for sha in $(git rev-list --reverse "$range"); do
    count=$((count + 1))
    short=$(git log -1 --format=%h "$sha")
    subject=$(git log -1 --format=%s "$sha")
    body=$(git log -1 --format=%B "$sha")

    if [ -z "$subject" ]; then
        problem "the commit says nothing"
        continue
    fi

    if ! printf '%s' "$subject" | grep -Eq "$subject_pattern"; then
        problem "the subject names no type or has no description: \"$subject\""
        printf "  wanted: type(scope)!: description, where type is one of %s\n" "$types"
    fi

    bytes=$(printf '%s' "$subject" | wc -c | tr -d ' ')
    if [ "$bytes" -gt 72 ]; then
        problem "the subject is $bytes bytes, over the 72 limit: \"$subject\""
    fi

    case "$subject" in
        *.) problem "the subject ends with a period: \"$subject\"" ;;
    esac

    # Attribution is refused wherever it appears, in the trailer or loose in the
    # body, because the two are one claim in different layouts. The generation
    # footer is matched only at the start of a line: the same words inside a
    # sentence are how a commit describes this rule, and a check that refuses
    # its own documentation is a check that gets deleted.
    if printf '%s' "$body" | grep -Eiq '^(co-authored-by|assisted-by|generated-by):'; then
        problem "the commit carries an attribution trailer"
    fi
    if printf '%s' "$body" | grep -Eiq '^[[:space:]]*generated (with|by)[[:space:]]'; then
        problem "the commit says it was generated with a tool"
    fi
    if printf '%s' "$body" | grep -Eq '^[[:space:]]*🤖'; then
        problem "the commit carries a robot footer"
    fi
done

if [ "$count" -eq 0 ]; then
    echo "No commits in $range; nothing to check."
    exit 0
fi

if [ "$failures" -ne 0 ]; then
    printf '\n%s problem(s) across %s commit(s).\n' "$failures" "$count" >&2
    exit 1
fi

printf '%s commit(s) follow the rules.\n' "$count"
