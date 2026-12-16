# Development on a small machine

This repository is developed on a four core laptop, and the full unit suite takes about an hour there. The same suite takes about twenty minutes in CI, because three shards run side by side and each shard compiles a third of the tests (`.github/workflows/ci.yml:28-32`, `.github/workflows/ci.yml:128-143`). A change that touches only `docs/` or a root-level markdown file skips the suite there, because prose cannot change a test outcome (`.github/workflows/ci.yml:66-83`). The rule follows from those numbers: format and run one narrow build locally, and leave the wide run to CI.

## The toolchain

The repository pins Zig 0.17.1 (build.zig.zon:28), and CI installs exactly that version in both jobs that use Zig (`.github/workflows/ci.yml:94-96`, `.github/workflows/ci.yml:152-156`). A laptop can easily carry a neighboring release on its path, and that release can compile the tree without any warning, so local results on the wrong version prove less than they appear to prove. Prefix local Zig commands with the pinned version, as in `mise exec zig@0.17.1 -- zig build`. The pull request template writes its commands without the prefix (`.github/PULL_REQUEST_TEMPLATE.md:15-16`), so add the prefix when you run those commands on a machine whose default Zig is not 0.17.1.

## Commands that belong locally

Each command below earns its place by answering a narrow question in seconds or in a few minutes. The costs are measurements from a four core laptop with a warm cache, except for the build, which states its cache condition.

| Command | Question it answers | Cost |
| --- | --- | --- |
| `mise exec zig@0.17.1 -- zig fmt --check src/` | Is every source file formatted the way CI requires (`.github/workflows/ci.yml:98-99`)? | Seconds |
| `mise exec zig@0.17.1 -- zig build` | Does the pinned toolchain compile the tree into `./zig-out/bin/junket` (build.zig:88)? | About three minutes from a cold cache, and less when the cache is warm |
| `python3 -m scripts.check_cli_shape` | Do commands, flags, settings, and environment variables still follow the one shape the repository enforces (`.github/workflows/ci.yml:116-117`)? | Seconds |
| `python3 -m unittest scripts.tests.test_commit_messages` | Does the commit message checker still refuse a subject with no type, a subject over 72 bytes, and any attribution footer? | Seconds |
| `mise exec zig@0.17.1 -- zig build test --summary all -Dtest-filter="<name fragment>"` | Do the tests that cover the changed path pass (`.github/PULL_REQUEST_TEMPLATE.md:16`, build.zig:124)? | Minutes, because the test binary compiles the files the filter reaches |

Run the format check before every push, because it is the cheapest failure CI can report (`.github/workflows/ci.yml:98-99`). Run one narrow build after a change compiles in your head but before you trust it, because a compile error means the change is not finished however complete it looks on paper. Run the CLI shape check whenever the change touches a command, a flag, a setting, or an environment variable, and run the commit message tests whenever you touch `scripts/commit_messages.sh` or the workflow that runs it (`.github/workflows/ci.yml:125-126`).

For a focused test run, pass fragments of test names through `-Dtest-filter`, which the build accepts as a repeatable option (build.zig:124). The template phrases the same instruction as a filtered local run when a narrow filter exists (`.github/PULL_REQUEST_TEMPLATE.md:16`). Pick the fragment from a test name in the file you changed, and keep the filter narrow enough that the build stays small. An unfiltered local run of the whole suite is the expensive path this document exists to avoid (AGENTS.md:354), so leave that run to the three CI shards (`.github/workflows/ci.yml:128-143`).

Run the boundary script that covers the module you touched, with `bash` and the script path, rather than the whole `scripts/check-*.sh` loop. CI runs that loop in the checks job and skips `scripts/check-provider-versions.sh` for a stated reason (`.github/workflows/ci.yml:104-114`), and the pull request template asks that the boundary scripts still pass (`.github/PULL_REQUEST_TEMPLATE.md:18`). The single script that owns your module answers the same question locally in seconds, while the loop repeats that work for every module you did not touch.

After the narrow checks pass, run the built binary through the changed path (`.github/PULL_REQUEST_TEMPLATE.md:17`). Use `./zig-out/bin/junket` from this checkout, because a bare `junket` runs whichever copy appears first on the path and that copy does not contain your change. Confirm that the process did not abort, that stderr is clean, and that the behavior matches what the pull request will claim.

## What belongs in CI

CI runs the full ReleaseSafe unit suite in three shards, each with a 45 minute timeout and a 2100 second guard against a hang (`.github/workflows/ci.yml:128-148`). The gate job named `Build and test` then requires the changed-path job and the checks job, and accepts a skipped unit job only when the changed-path job said the change holds no code (`.github/workflows/ci.yml:204-228`). That division is the reason the local loop stays narrow: the machine with more cores and no other work running answers the wide questions faster than the laptop can.

The end-to-end suite runs in CI but is not a gate. `E2E` (`.github/workflows/e2e.yml:33-70`) builds one `ReleaseSafe` binary and runs `tests/e2e/ci-run-files.sh` over one matrix entry per file, so a file's failure names the file. The matrix holds every `tests/e2e/*.test.ts` file that opts in with `// e2e-matrix`. Every other one is named in `OUT_OF_MATRIX` (`scripts/e2e_matrix.py:53-60`) with one line of why it is out: a route a user no longer reaches, or a port still in progress — and the script fails when such a file is neither marked nor named (`scripts/e2e_matrix.py:93-100`, `:121-130`), so a new suite cannot quietly never run. The script reads the files directly under `tests/e2e`, not those in subdirectories. Run the same file locally when your change is in it, record what you ran in the pull request verification section, and treat the result as evidence rather than as a required check (`.github/PULL_REQUEST_TEMPLATE.md:13`).

The baseline is manual for the same reason: measurements are a record, not a gate. `Baseline` (`.github/workflows/baseline.yml:12-24`) runs `scripts/baseline.sh` on a dispatch, and its output is what `docs/BASELINE.md` holds. Nothing fails when a number moves.

The model check workflow runs TLC on the custom model connection models only when a pull request touches the configured provider code, the authentication or gateway trees, or the models themselves (`.github/workflows/tla-configured-provider.yml:15-24`). It allows 45 minutes and needs Java 21 plus a pinned `tla2tools.jar` whose digest the workflow verifies (`.github/workflows/tla-configured-provider.yml:41-59`). Leave that run to CI for an ordinary change, and run `tests/tla/configured_provider/check.sh` yourself only when the change edits the models (`.github/workflows/tla-configured-provider.yml:61-62`).

## When to push a draft pull request

Push a draft pull request as soon as the format check, one narrow build, and the focused tests pass locally. A draft pull request starts CI immediately, because the workflow triggers on `pull_request` without excluding drafts (`.github/workflows/ci.yml:15`). The three shards then answer the wide question in about twenty minutes while you write the pull request description, instead of after an hour of local compilation. A newer push cancels the superseded pull request run, so a correction costs a fresh run rather than a queue (`.github/workflows/ci.yml:18-22`).

Push the draft instead of waiting for a local answer whenever the remaining question needs the whole suite, a clean cache, or a second opinion from a machine that is not yours. Keep working locally while CI runs, and read the shard logs first when a shard fails, because each shard compiles only its third of the tests and its log names the failing third (`.github/workflows/ci.yml:186-199`).

Mark the draft ready only when the two required checks pass on the current commit, namely `Build and test` and `Commit messages` (`.github/workflows/ci.yml:204-228`, `.github/workflows/commits.yml:20`). A run on an earlier commit does not transfer to the new one. If CI fails, run the smallest local check that reproduces the failure, push the fix to the same pull request, and wait for the new run.
