# Junket — roadmap

Each phase ends in a state a reviewer can verify by running one command. No
phase is "done" because the code compiles; it is done when its gate passes.

Working tree for now: `/tmp/junket` (research) and a fork of `/tmp/fx` (to be
created). **`/tmp` is tmpfs and ephemeral** — move the fork to a durable path
before real work starts. 115 MB today.

## Phase 0 — fork and baseline (½–1 day)

1. Fork: `git clone /tmp/fx ~/src/junket` (keeps upstream history for rebasing).
2. Install **Zig 0.17.1** (repo pins it; this machine has 0.17.0).
3. Baseline both builds and record the numbers in `BASELINE.md`:
   - `zig build` → time, binary path, `du -h` size, `strip`ped size
   - `zig build test` → pass/fail counts and wall time
   - `zig build -Doptimize=ReleaseFast`
4. Confirm the binary starts and the TUI renders on Linux.

**Gate:** the forked tree builds and its test suite matches upstream's baseline;
`BASELINE.md` has the numbers.

## Phase 1 — credential seam (2–4 days)

The only core code change before stripping anything.

1. Patch the helper contract: optional `base_url` in the helper JSON, validated
   https-unless-localhost; carried on the lease per generation; wiped on replace.
2. Use it at **both** URL construction sites (chat and model-list fetch).
3. Prove the 401 replay re-runs the helper and adopts a new token **and** base.
4. Add `junket auth print` with two sources:
   - `file` — read a bundle JSON from disk (manual paste or external refresher)
   - `exec` — run a user command, parse its JSON
   (`http` is Phase 3, once the prepare contract is sanctioned.)
5. Tests: helper decode (base_url present/absent/invalid), lease generation
   swap, concurrent refresh single-flight, replay adoption.
6. End-to-end against a **local fake** OpenAI server: `junket ask "hi"` streams,
   the fake sees `Authorization: Bearer …`, the base_url came from the lease,
   and a forced expiry swaps both without a restart.

**Gate:** `zig build test` green; the fake-upstream e2e passes; TLA specs that
cover command auth still pass; no real provider contacted.

## Phase 2 — strip and rebrand (3–5 days)

Order matters: delete leaf tests first, then the module, then its imports, so the
tree compiles between steps (exact order in `research/V1-strip-inventory.md`).

1. Remove Vercel: OIDC/fx-login, AI Gateway default, usage services, the
   Vercel Sandbox remote runner (phase 2, local-only placement and a configured
   third-party provider remain), `vercel_*` gateway modules,
   `releases.github.com/10xdev4u-alt/junket`, Token Pass, `/feedback`,
   `github.com/10xdev4u-alt/junket` links.
2. Keep the in-repo libfx adapter that the host lanes drive; drop upstream npm
   identity and demo packaging (D-21, #61).
3. Rebrand per `research/V4-rebrand.md`: binary `junket`, `~/.junket/`,
   `JUNKET_*`, LICENSE + NOTICE, no Vercel/fx marks. Keep wire-protocol
   identifiers (`libfx_*`) unless V4 says otherwise.
4. Migration: first run copies `~/.junket` → `~/.junket` (not a symlink; leave the
   old tree untouched).

**Gate:** four greps pass (no `vercel`, no `github.com/10xdev4u-alt/junket`, no analytics hosts, no
`releases.github.com/10xdev4u-alt/junket` outside docs); `zig build test` green; the egress script shows
only loopback/approved hosts; binary size delta recorded.

## Phase 3 — real provider (gated on permission)

Do not start without an explicit answer on third-party client use. Then:

1. Implement the `http` credential source (or a provider-specific helper) behind
   the documented JSON contract.
2. Verify, with one request each: OpenAI `tools`/`tool_calls` verbatim, SSE
   streaming, `maxToolRounds` behaviour, and a refresh under load.
3. Run a real coding task end to end; watch for a mid-task credential refresh.

**Gate:** a real task completes through the provider; the token refreshes at
least once without losing the turn; the egress audit shows only the prepare and
chat endpoints.

## Phase 4 — GUI (later, Zig)

Not started until Phases 0–3 are green. Target, not design:

- Native Zig, one binary, no webview/JS requirement.
- Consumes the existing `FrameSurface` cell grid so the transcript, tool cards,
  diffs, and markdown reuse the current presentation layer.
- Panes inspired by codegraff (inspiration only; it is AGPL-3.0 modified):
  chat, tool cards, diff review, file tree, terminal, permission dialog.
- The ACP server is the boundary if the GUI ever runs as a separate process;
  in-process is preferred.

**Gate:** a task can be run start-to-finish in the GUI with the TUI unused.

## Phase 5 — packaging (1 week)

AppImage/deb, install script, a privacy page that states exactly what leaves the
machine, and docs for the credential helper contract.

**Gate:** clean install on a fresh Linux box; first run reaches a working prompt
with no unexpected outbound traffic.

## Team plan

| Track | Work | Owner shape |
|---|---|---|
| Core | Phase 1 patch, Phase 2 deletions | one Zig dev |
| Verification | gates, egress, TLA updates | same dev, separate PR |
| Provider | Phase 3 contract + helper | blocked on permission |
| GUI | Phase 4 | later, Zig |

## Definition of done for "strip out junket"

- No Vercel-operated endpoint or mark remains in the shipped binary.
- No telemetry, no update ping, no usage reporting.
- Two outbound destinations at most: credential prepare, model chat.
- Rebranded: `junket`, `~/.junket`, `JUNKET_*`, own LICENSE/NOTICE.
- Upstream tests still pass; the deletions have tests deleted with them, not
  disabled.
- A reviewer can reproduce every claim with the repo's own gate scripts.
