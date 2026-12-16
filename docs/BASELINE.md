# Baseline

Every number here was produced by a command on the host below, and every row
names the commit it was taken at. A later change can point at a row and say what
it cost. A number without its conditions is a rumour, so the conditions are in
the table rather than in a paragraph above it.

This file is a measurement, not a budget. Nothing fails when a number moves. The
budgets that do fail a change are in CI: the unit suite shards have a
45-minute timeout (`.github/workflows/ci.yml:135`).

The numbers are reproducible. `Baseline` (`.github/workflows/baseline.yml`) is a
manual workflow that runs `scripts/baseline.sh`, which removes `.zig-cache` and
`zig-out` before each build, times two cold builds, records the installed
binary's size, and times `junket --version` and `junket --help` with hyperfine.
The run attaches the markdown rows and a JSON record, so a row can be checked
and a regression can be attributed.

## 0.2.0, GitHub runner

| | |
|---|---|
| Commit | `4dbab80` (`Merge pull request #86 from 10xdev4u-alt/fix/baseline-executable`) |
| Workflow | [Baseline 48239336968](https://github.com/10xdev4u-alt/junket/actions/runs/48239336968) |
| Taken | 2026-12-09 |
| Host | GitHub-hosted `ubuntu-24.04`, 4 logical cores, `x86_64` |
| Toolchain | Zig 0.17.1 through `mlugg/setup-zig` |
| Binary | `zig-out/bin/junket`, `junket --version` → `0.2.0` |

### Build

Each build was cold: the script removed `.zig-cache` and `zig-out` before it.
Wall time is what `date +%s` reported around the command.

| Measurement | Command | Result |
|---|---|---|
| Debug build, cold | `zig build` | 190 s, 306,499,100 B (292.30 MiB) |
| ReleaseSafe build, cold | `zig build -Doptimize=ReleaseSafe` | 520 s, 16,173,264 B (15.42 MiB) |
| ReleaseSafe, stripped | `strip` on a copy of the above | 16,173,256 B, 8 bytes smaller |
| Version startup | `junket --version` | 0.9 ms mean (0.9–1.1 ms, 50 runs) |
| Help startup | `junket --help` | 0.9 ms mean (0.9–1.3 ms, 50 runs) |

Three things worth reading off that table. The Debug binary is 19 times the
size of the release binary, which is normal for Zig and the reason nobody ships
Debug. Stripping saves 8 bytes, which is what is left to save: the same 8 bytes
the 0.1.0 measurement below found, so this is a property of the build, not of
one run. And startup is under a millisecond for both commands, which is what a
single static binary with no runtime to load buys.

The shipped `v0.2.0` asset is 16,122,104 B, a little smaller than the 16,173,264 B
above, because the release workflow builds
`-Dtarget=x86_64-linux-gnu.2.17 -Dcpu=baseline` (`.github/workflows/release.yml:53`)
rather than the native target this job measures. Compare the release numbers to
a release, and this table to this table.

## Tests

The full unit suite is not run on this host. It takes about an hour on four
cores, and the rule for this machine is format and one narrow build locally,
everything else in CI (`docs/DEVELOPMENT.md`).

The CI run below is the merge commit of the 0.2.0 release. It runs the suite in
three shards at `-Doptimize=ReleaseSafe`: shard 0 runs `zig build test` and
shards 1 and 2 run `zig build test-junket`, each with the filter list
`scripts/unit_test_shards filters` writes (`.github/workflows/ci.yml:180-201`):

| Run | Commit | Result |
|---|---|---|
| [48238258199](https://github.com/10xdev4u-alt/junket/actions/runs/48238258199) | `d484a0b` | success |

| Job | Wall time |
|---|---|
| `Checks` | 117 s |
| `Unit tests (ReleaseSafe) 1/3` | 922 s |
| `Unit tests (ReleaseSafe) 2/3` | 574 s |
| `Unit tests (ReleaseSafe) 3/3` | 770 s |
| `Build and test` (gate) | 2 s |
| Whole workflow, start to last job | 945 s, about 16 min |

The three shards run side by side on separate runners, so the workflow's test
time is the slowest shard, not their sum. The split is by test name, not by
file, and `scripts/unit_test_shards.py` decides; the 922 s to 569 s spread
between shards 1 and 2 is why the budget is a 45-minute timeout rather than a
target.

The end-to-end suite is separate. `E2E` (`.github/workflows/e2e.yml`) builds one
`ReleaseSafe` binary and runs `tests/e2e/ci-run-files.sh` over a matrix of files.
The matrix holds every top-level `tests/e2e` file that opts in with `// e2e-matrix`; the six suites
outside it are named in `OUT_OF_MATRIX` in `scripts/e2e_matrix.py` with the
reason, which is either a route a user no longer reaches or a port still in
progress.

## 0.1.0, this machine (`da00659`)

Kept as history: it is the first baseline, it measured a binary the build called
`fx`, and a later row can be compared to it.

| | |
|---|---|
| Commit | `da00659` (`docs: state where the model stops abstracting the fallback`) |
| Taken | 2026-12-06, evening local time |
| Host | AMD Ryzen 3 3250U, 4 logical cores, Linux |
| Toolchain | Zig 0.17.1 through `mise exec zig@0.17.1 -- zig` |
| Binary | `zig-out/bin/fx`, the name the build installed at that commit |

| Measurement | Command | Result |
|---|---|---|
| Debug build, cold | `zig build` | 140 s, `zig-out/bin/fx` 357,371,825 B |
| ReleaseSafe build, cold | `zig build -Doptimize=ReleaseSafe` | about 640 s (636 s from `$SECONDS`), `zig-out/bin/fx` 16,973,832 B |
| ReleaseSafe, stripped | `strip` on a copy of the above | 16,973,824 B, 8 bytes smaller |
| Version | `./zig-out/bin/fx --version` | `0.0.19`, exit 0 |

The CI run of that commit was
[47684226821](https://github.com/10xdev4u-alt/junket/actions/runs/47684226821),
with `Checks` at 99 s and shards at 1017 s, 986 s, and 966 s.

## What this baseline cannot say

- It cannot say whether the program is fast at its job. It records build times,
  binary sizes, and process startup. Time to first token is not measured here.
- It cannot compare two Junket commits except by eye. Two rows exist and they
  come from different machines, so only within-row facts — the size ratio, the
  8-byte strip saving, the shard spread — carry across.
- It cannot speak for a warm cache. A warm `zig build` on this tree is a few
  seconds, which is why every build row says cold.
- It cannot speak for the release artifact's speed. The release build targets
  `x86_64-linux-gnu.2.17` with a baseline CPU; the rows above are a native
  build.

## Re-running it

The normal path is the workflow, because it records the conditions with the
numbers:

```sh
gh workflow run baseline.yml --repo 10xdev4u-alt/junket --ref main
gh run list --repo 10xdev4u-alt/junket --workflow baseline.yml --limit 1
gh run view <run-id> --repo 10xdev4u-alt/junket --log | grep -A 14 '## Baseline measurement'
```

The same script runs locally when a number needs to be checked against this
machine. It needs `hyperfine`, `strip`, and the pinned Zig on `PATH`; on this
repository that is:

```sh
mise exec zig@0.17.1 -- scripts/baseline.sh baseline-out
cat baseline-out/baseline.json
```

Add a row to the tables when you run it, with the commit and the host, rather
than replacing the row. A baseline that only holds the latest number cannot show
a regression.
