# Baseline

Every number here was produced by a command on the host below, and every row
names the commit it was taken at. A later change can point at a row and say what
it cost. A number without its conditions is a rumour, so the conditions are in
the table rather than in a paragraph above it.

This file is a measurement, not a budget. Nothing fails when a number moves. The
budgets that do fail a change are in CI: the unit suite shards have a
45-minute timeout (`.github/workflows/ci.yml:133`), and the startup latency job
that upstream carried is gone.

## The commit

| | |
|---|---|
| Commit | `da00659` (`docs: state where the model stops abstracting the fallback`) |
| Taken | 2026-12-06, evening local time |
| Host | AMD Ryzen 3 3250U, 4 logical cores, Linux |
| Toolchain | Zig 0.17.1 through `mise exec zig@0.17.1 -- zig`, the version `build.zig.zon:28` pins |
| Binary | `zig-out/bin/fx`, the name the build installed at that commit; the current build installs `junket` |

The rows hold until something under `src/`, `build.zig`, or `build.zig.zon`
changes. At the time of writing nothing has: every commit after `da00659`
touches the CI workflow or a document, so the binary, the build graph, and the
tests are the ones measured here. Re-measure when that stops being true, which
the strip phase will make it, and add the row rather than replacing it.

## Build

Each build was cold: `rm -rf .zig-cache zig-out` before the command. Wall time
is what `$SECONDS` reported around the command, rounded to the nearest 10 s.

| Measurement | Command | Result |
|---|---|---|
| Debug build, cold | `zig build` | 140 s, `zig-out/bin/fx` 357,371,825 B |
| ReleaseSafe build, cold | `zig build -Doptimize=ReleaseSafe` | 636 s (640 s rounded), `zig-out/bin/fx` 16,973,832 B |
| ReleaseSafe, stripped | `strip` on a copy of the above | 16,973,824 B, 8 bytes smaller |
| Version | `./zig-out/bin/fx --version` | `0.0.19`, exit 0 |

Two things worth reading off that table. The Debug binary is 21 times the size of
the release binary, which is normal for Zig and the reason nobody ships Debug.
And stripping saves 8 bytes, which is what is left to save: a ReleaseSafe build
of this tree carries almost no symbol table that `strip` would remove.

## Tests

The full unit suite was **not** run on this host. It takes about an hour on four
cores, and the rule for this machine is format and one narrow build locally,
everything else in CI (`docs/DEVELOPMENT.md`).

The substitute is the CI run, which runs the same suite in three shards of
`zig build test-fx` / `zig build test-session-manager` at `-Doptimize=ReleaseSafe`:

| Run | Commit | Result |
|---|---|---|
| [47684226821](https://github.com/10xdev4u-alt/junket/actions/runs/47684226821) | `da00659` | success |

| Job | Wall time |
|---|---|
| `Checks` | 99 s |
| `Unit tests (ReleaseSafe) 1/3` | 1017 s |
| `Unit tests (ReleaseSafe) 2/3` | 986 s |
| `Unit tests (ReleaseSafe) 3/3` | 966 s |
| `Build and test` (gate) | 5 s |
| Whole workflow, start to last job | about 17 min |

The three shards run side by side on separate runners, so the workflow's test
time is the slowest shard, not their sum. The shard split is by test name, not by
file, and `scripts/unit_test_shards.py` is the thing that decides; a shard can
drift by a few seconds when tests are added, which is why the budget is a
45-minute timeout rather than a target.

## What this baseline cannot say

- It cannot say whether the program is fast at its job. It records a build time,
  a binary size, and a test time. Startup latency and time to first token are not
  measured here; the job that used to measure them was upstream's and it is
  gone.
- It cannot compare against a previous Junket commit, because this is the first
  one recorded.
- It cannot speak for a warm cache. A warm `zig build` on this tree is a few
  seconds, which is why the numbers above say cold.

## Re-running it

```sh
mise exec zig@0.17.1 -- zig version
rm -rf .zig-cache zig-out
time mise exec zig@0.17.1 -- zig build
ls -l zig-out/bin/fx && ./zig-out/bin/fx --version

rm -rf .zig-cache zig-out
time mise exec zig@0.17.1 -- zig build -Doptimize=ReleaseSafe
ls -l zig-out/bin/fx
```

Add a row to the tables above when you run it, with the commit and the host,
rather than replacing the row. A baseline that only holds the latest number
cannot show a regression.
