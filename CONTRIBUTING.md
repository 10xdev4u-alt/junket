# Contributing to Junket

Junket is a fork of fx at commit `21f7415`, held in the repository `10xdev4u-alt/junket` (docs/DECISIONS.md, D-14). This file describes how a change moves through this repository today, and every claim in it can be checked against the workflow files, the pull request template, and the branch protection settings named below. Where this file and upstream habit disagree, this file describes this repository.

Read `AGENTS.md`, `RULES.md`, and `docs/DECISIONS.md` before you change code. `RULES.md` wins over `AGENTS.md` where the two disagree, and `docs/DECISIONS.md` records why the fork took the shape it took. The pull request template at `.github/PULL_REQUEST_TEMPLATE.md` is part of the contract too, because it lists the evidence a pull request must carry (`.github/PULL_REQUEST_TEMPLATE.md:13-18`).

The code in `src/` started as the inherited upstream tree (docs/README.md:3-5). Phase 2 of `docs/ROADMAP.md`, which rebrands the tree, lands with this rename; stripping the remaining upstream services is still tracked by #3 and #10. Say the binary is `junket` (build.zig:86), and do not write that an upstream service is gone while it is still reachable.

## Before you start

Start each change from the latest tip of the branch it will land on, and keep each pull request to one change (RULES.md:82). Put formatting, renames, and cleanup that the change does not need into their own pull requests, so each change can be reviewed and reverted on its own. Answer the design questions in `AGENTS.md` before you write code for a feature: which module owns the behavior, what its typed contract is, and which tests and documents land with it.

You need Zig 0.17.1, because the repository pins that version (build.zig.zon:28) and CI installs exactly that version in both jobs that use Zig (`.github/workflows/ci.yml:94-96`, `.github/workflows/ci.yml:152-156`). A neighboring version can compile without warning, which is why the pin is enforced by a machine rather than by memory. See `docs/DEVELOPMENT.md` for the local loop that respects the pin on a small machine.

## Commits

Write each commit subject as a conventional type, an optional scope in parentheses, a colon, and a description, and keep the whole subject within 72 bytes with no trailing period. The `Commit messages` check enforces those rules on every commit in a pull request (`.github/workflows/commits.yml:20`, `.github/workflows/commits.yml:30-34`). Carry no attribution trailer and no footer that claims a tool or a second author, because decision D-15 records that commits in this repository carry a human author only (docs/DECISIONS.md, D-15).

Sign every commit before you push it. Branch protection on `main` requires verified signatures, and one unsigned commit in the range blocks the merge. You sign a commit with `git commit -S`, and you can confirm the result with `git log --show-signature` before you push.

## Opening a pull request

Open the pull request as a draft as soon as the focused local checks pass, so CI starts while you finish the description (`.github/workflows/ci.yml:15`). CI runs on draft pull requests, because the workflow triggers on `pull_request` with no draft exclusion (`.github/workflows/ci.yml:15`) and cancels a superseded run only when a newer push arrives on the same pull request (`.github/workflows/ci.yml:18-22`).

Write the title as a plain imperative sentence with no bracketed prefix, because the type belongs in a label rather than in the title (AGENTS.md:350). Fill in the template rather than deleting its sections (`.github/PULL_REQUEST_TEMPLATE.md:1-26`). The Change section says what is different after the merge in one paragraph, the Why section names the problem and links the issue it closes, and the Verification section records the commands you ran and what they printed, because the template states that the words "Tests pass" alone are not evidence (`.github/PULL_REQUEST_TEMPLATE.md:1-13`). The template checklist asks for a successful build, passing focused tests, a run of the built binary through the changed path, and passing boundary scripts (`.github/PULL_REQUEST_TEMPLATE.md:15-18`). The Risk section says what the change can break and what would show that it broke, and the Rules section names the `RULES.md` ids the change obeys or moves (`.github/PULL_REQUEST_TEMPLATE.md:20-26`). Read the whole diff before you open the pull request (RULES.md:81).

### Labels

Every pull request carries exactly one `type:` label that matches its primary intent (AGENTS.md:330-346). Run `gh label list` before you choose, because the label list on GitHub is the truth about which labels exist. At the time of writing, six `type:` labels exist on this repository, and each one means the following:

| Label | Use it when the pull request |
| --- | --- |
| `type: bug` | Fixes incorrect behavior (AGENTS.md:334) |
| `type: feature` | Adds a new user-facing capability (AGENTS.md:336) |
| `type: improvement` | Improves existing user-facing behavior (AGENTS.md:338) |
| `type: docs` | Changes documentation only (AGENTS.md:340) |
| `type: maintenance` | Changes internal tooling, dependencies, CI, or code structure without changing user-facing behavior (AGENTS.md:342) |
| `type: security` | Fixes or hardens a security boundary (AGENTS.md:346) |

`AGENTS.md` also names a `type: release` label for a pull request that prepares or repairs a release (AGENTS.md:344). That label does not appear in `gh label list` on this repository, so do not apply a label that the list does not show. When a pull request mixes kinds of change, the label follows the main reason the pull request exists (AGENTS.md:348). This repository has one GitHub account, so the account that opens a pull request can apply labels to it in the same session, and no separate triage step exists here.

## Review and merge

There is one GitHub account and one code owner, recorded as the single entry in `.github/CODEOWNERS`. A pull request therefore cannot be approved by its author, and GitHub refuses that approval when it is attempted. Nobody waits for an approval that this repository cannot produce.

The review is a comment recorded on the pull request by whoever read the diff (RULES.md:81). The comment states what was read, what was run, and any problem that remains open. The author answers each comment either with a new commit or with a reason recorded on the pull request, and every conversation is resolved before the merge, because branch protection on `main` requires conversation resolution.

The merge requires the checks, not an approval. Branch protection on `main` requires two status checks, signed commits, and a merge commit, and it requires no approving review. You can read that configuration yourself with `gh api repos/10xdev4u-alt/junket/branches/main/protection`. Squash merging and rebase merging are disabled in the repository settings, so `gh pr merge --merge` is the one merge GitHub accepts. Keep a branch current by rebasing it onto its base; merging the base into the branch puts commits in the pull request that the change did not make.

## CI checks

The Linux workflow named `CI` runs on every change (`.github/workflows/ci.yml:1-16`). It runs on pushes to `main`, on every pull request including drafts, and on manual dispatch, and it runs with contents read permission (`.github/workflows/ci.yml:12-25`). The workflow has four jobs: `Changed paths`, `Checks`, the three `Unit tests` shards, and the `Build and test` gate. The gate exists so that branch protection has one stable name to require while the unit job is a matrix (`.github/workflows/ci.yml:204-228`).

| Check | What it runs |
| --- | --- |
| `Build and test` | The gate job that requires `Changed paths` and `Checks` to succeed, and either a successful unit job or a skipped one that `Changed paths` marked as having no code (`.github/workflows/ci.yml:204-228`) |
| `Commit messages` | Every commit subject and body on the pull request, through the workflow at `.github/workflows/commits.yml` (`.github/workflows/commits.yml:8-9`, `.github/workflows/commits.yml:30-34`) |

Those two checks are the required checks on `main`. A result counts only for the exact commit it ran on, so each new push needs a new passing run. When CI fails, push the smallest fix to the same pull request and wait for a passing run on the new commit.

### The changed-path job

`Changed paths` diffs the base against the head and sets one output, `code` (`.github/workflows/ci.yml:35-83`). It is prose-only when every changed path is under `docs/` or is a root-level `*.md`; anything else, including a markdown fixture inside a test directory, counts as code (`.github/workflows/ci.yml:66-83`). A manual dispatch has no range, so it always runs everything (`.github/workflows/ci.yml:60-65`).

Its only effect is that the unit job skips when `code` is false (`.github/workflows/ci.yml:130-131`). The gate accepts a skipped unit job only when that output says false, so a change that fails to compute its range runs the suite instead of silently skipping it (`.github/workflows/ci.yml:220-228`). The `Checks` job runs in every case: formatting, the boundary scripts, CLI shape, and the public surface still report for a documentation pull request.

### The checks job

The `Checks` job runs on `ubuntu-latest` with a fifteen minute timeout, and it needs no build (`.github/workflows/ci.yml:87-92`). It checks formatting with `zig fmt --check src/` (`.github/workflows/ci.yml:98-99`). It then runs every `scripts/check-*.sh` boundary script with `bash`, and it deliberately skips `scripts/check-provider-versions.sh`, because that script asks npm for other vendors' releases and says nothing about this tree until the strip phase removes those providers (`.github/workflows/ci.yml:104-114`). It runs the CLI shape check with `python3 -m scripts.check_cli_shape` (`.github/workflows/ci.yml:116-117`), and it runs the public surface check that rejects personal paths and internal slugs (`.github/workflows/ci.yml:119-120`). Finally it runs the tests for the commit message checker, so a check that passes everything fails here first (`.github/workflows/ci.yml:125-126`).

### The unit test shards

The `unit` job runs the ReleaseSafe unit suite in three shards that run side by side, and it runs only when the changed-path job found code (`.github/workflows/ci.yml:32`, `.github/workflows/ci.yml:128-143`). Each shard receives a third of the tests by name, and `scripts/unit_test_shards.py` writes the import list and the filter list that split the suite (`.github/workflows/ci.yml:186-199`). One unsharded job took about 55 minutes before the split, and the per shard timeout of 2100 seconds exists to catch a hang in a third of the suite rather than to allow a slow runner (`.github/workflows/ci.yml:28-32`, `.github/workflows/ci.yml:146-148`). The job installs Zig 0.17.1, restores a cache keyed by shard, and installs `zsh` and `tmux` for the tests that need them (`.github/workflows/ci.yml:150-176`).

### The model check job

A second workflow, `.github/workflows/tla-configured-provider.yml`, runs TLC on the custom model connection models (`.github/workflows/tla-configured-provider.yml:1-10`). It runs on a pull request only when the pull request touches the configured provider code, the authentication or gateway trees, the models themselves, or the workflow file, and it also runs on manual dispatch (`.github/workflows/tla-configured-provider.yml:15-24`). Its single job is named `TLA+ custom model connections model`, it allows 45 minutes, and it runs `tests/tla/configured_provider/check.sh` (`.github/workflows/tla-configured-provider.yml:33-37`, `.github/workflows/tla-configured-provider.yml:61-62`). The models cover the credential lease, the request shape, and the deadline bounds, because the interleavings that break those properties need a state space rather than an example (`.github/workflows/tla-configured-provider.yml:6-10`).

The model check job is not one of the two required checks on `main`, so it reports on the pull requests it covers without blocking a merge through branch protection. Read its result whenever it runs, and run the model checker yourself when you change the models (see `docs/DEVELOPMENT.md`).

## Marking a pull request ready

Mark the pull request ready only when all of the following hold for its current commit:

1. The `Build and test` check passed on this exact commit (`.github/workflows/ci.yml:204-228`).
2. The `Commit messages` check passed on this exact commit (`.github/workflows/commits.yml:20`).
3. You ran `./zig-out/bin/junket` from this checkout through the changed behavior and observed the behavior the pull request describes (`.github/PULL_REQUEST_TEMPLATE.md:17`).
4. The diff against the base contains only the files this change needs, and the documentation that describes the behavior is up to date in the same pull request.

A queued, cancelled, or failed run does not count, and neither does a run on an earlier commit. A skipped unit job is different: it is a pass only when the changed-path job proved there was no code, and the gate is never skipped.

## Documentation

Update the documentation in the same pull request as the behavior it describes. Do not document behavior that does not exist, and do not describe the strip and rebrand as finished while Phase 2 remains open (docs/ROADMAP.md:44). When a statement in this file stops matching a workflow file or the branch protection settings, fix this file in the change that moved the configuration, and cite the file and line that prove the new statement.
