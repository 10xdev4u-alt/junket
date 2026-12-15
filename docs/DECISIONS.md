# Junket — decisions

Accepted decisions with the evidence that forced them. Supersedes the earlier
Electron/shim plan (`PLAN-v0-electron.md`).

## D-01 — Zig only, one process

Junket is one native Zig binary. No Node, Python, Electron, Tauri, Rust, no
loopback proxy, no daemon. The optional `sdk/*.js` surface is deleted from the
fork.

*Why:* owner constraint; and junket's own kernel, transport, TUI, and ACP are
already Zig, so a second runtime buys nothing.

## D-02 — The credential seam is a ~100-line extension of `auth.type = "command"`

Not a new provider, not a proxy. The existing command-auth machinery already
gives us a process-wide lease, a generation, a 60 s expiry margin, single-flight
refresh, and 401 renewal (`src/core/auth/command_auth.zig:16-40`,
`src/gateway/configured_transport.zig:198-209`). We add one optional field:

```
helper stdout: {"token":"…","base_url":"https://edge-17/v1","expires_at":1790000000}
```

Five files change: `configured_provider.zig` (expose `validate_url`, one
`join_url`), `command_helper.zig` (decode + validate + wipe `base_url`),
`command_auth.zig` (hold/copy it per generation), `configured_transport.zig`
(use it at the two URL sites), plus tests/TLA. Full design:
`research/V2-credential-patch.md`.

*Verified independently:* helper JSON already tolerates unknown fields
(`command_helper.zig:46-65`); `validate_url` strips exactly one trailing slash
(`configured_provider.zig:932`); `command_helper` already imports
`configured_provider` (`:7`), so no import-boundary break.

**Correction to V2:** `decideAuthReplay` lives at `src/core/auth/auth_transition.zig:238`,
not `src/core/agent/runtime/auth_transition.zig`. Line numbers in V2 drift by
±3 in `command_auth.zig` (`replaceHeld` call is `:423`, `buildHeldLeaseLocked`
is `:468`).

## D-03 — Static `base_url` stays; it is the fallback, not the live edge

The settings field is required by the schema and remains the fallback when a
helper prints no URL (`configured_transport.zig:202`, `:441`). A strict mode
("helper must supply the URL") is a later opt-in, not this pass.

*Why:* every existing helper tests only print `{token}`; breaking them would be
gratuitous.

## D-04 — Validate at the helper boundary

`base_url` from a helper is external data, so it is validated where every other
helper field is: `command_helper.decode`, via the existing `validate_url`
(https, or http only for `localhost`/`127.0.0.1`/`[::1]`,
`configured_provider.zig:916-919`). Failure becomes
`ConfiguredCommandAuthFailed`, the same shape as a bad token.

## D-05 — Never store the dynamic URL on `Definition`

`Definition` is borrowed, shared across ACP sessions, and hashed into
`binding_identity` (`configured_provider.zig:226-245`). Writing a rotating URL
there would be an unsynchronised cross-session write and would rotate the
lease-table key on every refresh. The URL lives only in the `Lease`.

## D-06 — 401 replay adopts both halves of the bundle

Verified end to end: `refused` clears the held token and URL
(`command_auth.zig:178-193`), `renews_credential_on_replay` is set
(`configured_transport.zig:205`), `decideAuthReplay` returns
`.refresh_and_replay` (`src/core/auth/auth_transition.zig:238`), and the replay
re-enters the stream call (`src/core/agent/runtime/orchestrator.zig:11699`)
with `source = .configured`
preserved (`chat_completions.zig:474`), so the helper re-runs and a fresh lease
carries the new token and URL. No path reuses the old URL.

## D-07 — `junket auth print` is the credential helper

A hidden subcommand of the same binary, printing the JSON above. Sources:

- `file` — read a bundle JSON from disk (manual paste or external refresher)
- `exec` — run a user command, parse its JSON
- `http` — call the provider's prepare endpoint, **only after permission and a
  known contract**

Keeping provider-specific login in the helper means the agent core never learns
about attestation, prepare paths, or provider quirks.

## D-08 — `gateway/client.zig` is transport, not the Vercel gateway

Do not delete it. `configured_transport.zig` imports it for `openBoundedPost`
and failure classification (`:9`, `:37`). Only the Vercel default host and the
v4 gateway route are removed.

## D-09 — The bundle's `maxToolRounds` maps to `agent_step_limit`

Junket has no `max_tool_rounds`; it has `agent_step_limit`, whose default is **0 =
unlimited** (`src/core/config/agent_steps.zig:3`), overridable per app
(`src/main.zig:664`). Phase 3 work: pre-fetch the bundle at session start and set
the local limit to `min(default, maxToolRounds)`. Until then the cap is enforced
server-side only.

## D-10 — GUI is deferred and reuses the render surface

The UI already builds a `FrameSurface{ cells, styles, hyperlinks }`
(`src/ui/render_engine/frame_surface.zig:17-120`). The future native GUI draws
that grid; it does not reimplement the transcript, tool cards, markdown, tables,
or diffs. codegraff is inspiration only (AGPL-3.0 modified — no code).

## D-11 — Naming

`junket` binary, `~/.junket/`, `JUNKET_*` env prefix. Wire-protocol identifiers
(`libfx_*` ACP methods) are **not** renamed unless V4 finds a safe, complete
mapping — renaming a protocol method breaks clients and saved sessions for no
user benefit. The built-in runner's private entry point went away with the
runner itself in Phase 2, so there is no identifier left to keep.

## D-12 — The fork does not live in `/tmp`

`/tmp` is tmpfs (61% full) and `~/.t3/scratch` is a scratch area. The fork goes
to a durable path (e.g. `~/src/junket`); `/tmp/junket` holds research only.

## D-13 — Zig 0.17.1 is a prerequisite

The repo pins `minimum_zig_version = "0.17.1"` (`build.zig.zon:28`); this machine
has 0.17.0. Install before Phase 0, do not lower the pin.

## D-14 — The fork starts its own history

The repository `10xdev4u-alt/junket` holds one import commit, the unmodified
upstream tree at `21f7415`, and every Junket change after it. Upstream history
is not carried over.

*Why:* this is not a tracker fork. The identity, the provider set, the
credential path, and every upstream-operated service are being replaced, so a
rebased history would never apply cleanly and would only make the product's own
history unreadable. Apache-2.0 §4(b) needs the notices kept, not the commits;
`NOTICE` records the fork base and `git fetch upstream` still resolves any
upstream SHA by object ID.

`main` takes changes through a pull request that CI has passed. There is one
GitHub account, so GitHub cannot approve the author's own pull request: the
review is a comment recorded on the pull request by whoever read the diff
against `RULES.md`, and the merge requires the two required checks and a
resolved conversation, not an approval.

## D-15 — Nothing is attributed to an assistant

Commits, pull requests, reviews, and documents carry a human author only. No
`Co-Authored-By` trailers, no "generated with" footers, no model names in
titles. A tool that writes a commit writes it as the maintainer's commit, and
the maintainer is answerable for every line (RULES.md R8.1).

*Why:* attribution trailers are not evidence of authorship and they make a
reviewer's job harder, not easier. What makes work trustworthy here is the
verification recorded in the pull request: the commands run and what they
printed.

## D-16 — The repository is private until it is Junket (superseded by D-17)

*Superseded: D-17 makes the repository public from the first commit, because a
public repository's standard runners are free and an open-source harness has to
be readable. The reasoning below is kept as the record of why it was private
first.*

`10xdev4u-alt/junket` stays private until the tree no longer presents itself as
upstream and no upstream-operated endpoint is reachable (the Phase 2 gate).
Publishing a rebranded product is fine; publishing a half-stripped fork with
another company's service URLs in it is not.

Upstream's 19 workflows are deleted in this change, and GitHub Actions is
disabled on the repository until this lands. They were not dormant: the first
two pushes to `main` started the release, CDN, PGSO, benchmark, and TLA
pipelines, which spent about 90 minutes of runner time to report on a product
they do not describe, and one of them was a release pipeline holding no
credentials it needed. This change adds the one check this repository can run
and prove: build, unit tests, formatting, architecture boundaries, CLI shape,
and the public-surface check on Linux. A second check is added when something
real slips through, not before.

## D-17 — The repository is public, superseding D-16

`10xdev4u-alt/junket` is public from the first commit. D-16 held it private
until the Phase 2 gate; that gate is withdrawn.

*Why:* two reasons, one of them the reason D-16 missed. The first is cost: a
public repository's standard GitHub Actions runners are free, and this
repository's unit suite is the expensive part of every change, so a private
repository would pay for the gate that keeps `main` honest. The second is the
product: Junket is meant to be an open-source harness. A private tree cannot be
read, installed, or forked, and the review this repository relies on is a
public comment. The risk D-16 named is real, because the tree still presents
itself as upstream and still reaches upstream-operated endpoints. The
mitigation is the destination table in `docs/research/V1-network-calls.md` and
the strip, not secrecy. D-16's sentence about a half-stripped fork stays true
as a statement about what the binary does, and it is now recorded in the
README's status table instead of enforced by visibility.

## D-18 (superseded) — Exactly one configured connection is the default provider

**Superseded by the next entry.** The final rule leaves several connections
as "nothing chosen" and fails the turn that needs a model, instead of refusing
to start. This draft is kept because its rejected-alternatives reasoning still
holds.

When nothing names a provider — no `--provider`/`FX_PROVIDER`, and no
`provider` in the settings — fx selects the single configured connection
when the settings define exactly one. It uses that connection's saved
model, else its first declared model; a model for the run
(`--model`/`FX_MODEL`) still wins for that run. Several connections
defined is an error: fx refuses to start and prints the existing
configured-connection guidance (save a model under `"models"` in
`~/.fx/settings.json`, or set one for the run with `--model` or
`FX_MODEL`). An explicit provider and a settings `provider` keep their
precedence, and the gateway's compiled default model is no longer the
fallback on this path.

Zero connections is not the same error: a fresh profile must start, or
the onboarding that adds the first connection can never run. Startup
(`loadStartupStatus`, `loadStartupState`) therefore keeps the historical
gateway placeholder — the run model, else the compiled default — in its
status fields until a provider is chosen; the first request on that
profile still stops on the missing credential, as it did before this
decision. `selectProviderModel` itself stays strict, so no request path
gains an implicit provider.

*Why:* a single-connection install — one local model, say — should work
out of the box with no further choice to make, and matches the libfx
invariant that a host runtime uses exactly one definition. Guessing
among several connections is different: silently sending the first turn
to whichever entry happens to be first in the file is a billing
surprise, so several is an error, not a pick. Requiring an explicit
choice always (the rejected alternative) is simpler, but makes a user
with one obvious connection fix a configuration error on first run for
no benefit.

This is the commit where fresh-user behaviour moves: before it, a fresh
run with nothing configured started on the builtin gateway and its
compiled default model; from this commit, a profile with one connection
selects it, and a profile with several stops with the guidance above
instead of guessing.

## D-18 — Startup picks the one connection, and never invents one

With no provider connection configured, startup does not fail: it keeps the
historical placeholder that names the gateway, so onboarding and `junket login`
can run. With exactly one connection, that connection and its default model are
selected automatically. With several, the choice is left empty, the switch
notice says so, and a turn that needs a model fails with
`ConfiguredModelNotSelected` rather than guessing. An explicit selection always
wins. `selectProviderModel` stays strict: only `selectStartupProviderModel`
maps several connections to "none chosen".

*Why:* the old behavior auto-defaulted the first configured connection, which
silently changed the model a person was using when a second connection was
added. The old zero-connection behavior also defaulted to the gateway, which
made "connected nothing" and "connected the gateway" indistinguishable at
startup. One rule covers the three states without a special case for any of
them. Evidence: `src/core/config/startup_state.zig` and the test "startup with
no connections keeps the gateway placeholder so onboarding can run".

## D-19 — What the rebrand renames, and what it deliberately leaves

The rename is a brand change, not a protocol change. A token that another
program sends, stores, or matches is kept exactly as upstream wrote it, even
when it contains `fx`.

Renamed, because Junket owns the name:

| Surface | Before | After |
|---|---|---|
| Binary and argv[0] | `fx` | `junket` |
| Profile folder | `~/.fx` | `~/.junket` |
| Environment variables | `FX_*` | `JUNKET_*` |
| Project config file | `.fx.json` | `.junket.json` |
| Terminal process store | `fx-process-v1` | `junket-process-v1` |
| `AI_AGENT` value | `fx` | `junket` |
| Gateway title header | `X-Title: fx` | `X-Title: junket` |
| Rex resume rule | `resume.trust.fx*`, `fx.lua` | `resume.trust.junket*`, `junket.lua` |
| Session git refs | `refs/fx/sessions/` | `refs/junket/sessions/` |
| Repo skill id | `fx-cli-shape` | `junket-cli-shape` |

Kept on purpose:

* The ACP extension namespace `_meta.fx`. A client reads and writes that key;
  renaming it would silently drop hooks, steering, trust, and tool-call metadata
  for every existing client.
* `extern "fx"` host symbols and `libfx_*`. These are the embedding contract
  for the wasm/Node host, and they are identifiers, not copy.
* The OAuth wire values `originator=fx`, `x-grok-client-identifier=fx`, and
  `referrer=fx`. An endpoint can key an allowlist or quota on them; changing
  them is a protocol change and belongs in its own decision with provider
  agreement.
* The theme named `fx`, which is a reserved name that may already be saved in a
  person's settings. Renaming it would turn a valid profile into a broken one.
* `com.vercel.*` bundle identifiers, fixture paths and temp-dir names, and
  comments that quote upstream behavior. They are not user-facing copy.

Migration is one `rename(2)` on first run: `~/.fx` becomes `~/.junket` when the
new folder is absent, a pre-existing `~/.junket` wins and the old folder is left
alone, and `JUNKET_HOME` skips the migration because the old default folder is
not the one in use. Rex `require` lines written by upstream are treated as
foreign and left alone; Junket adds its own rule under the new key.

*Why:* the failure mode of a rebrand is a half-renamed tree that breaks a saved
profile or a client's protocol key. The test for each token is who else has a
copy of it: if the answer is anyone but this repository, it stays.

## D-20 — `ProviderId.gateway` is a host route, not a provider

The built-in Vercel AI Gateway is gone: no catalog entry, no picker row, no
`parse("gateway")`, no compiled default, no Vercel host, and no `HTTP-Referer`.
The enum variant `.gateway` stays, and the last step of #10 is closed by this
decision rather than by deleting it.

The variant is how an embedding host names its own model bundle. libfx and the
N-API/WASM hosts pass a bundle under the gateway route
(`src/core/gateway/provider_set.zig:65`, `:108`), the ACP host-managed path
asks whether a route belongs to the host (`src/acp/server.zig:722`), and
`provider_catalog.find` returns a presentation-only entry for that route
(`src/core/auth/provider_catalog.zig:120-125`). None of it is reachable by a
user: `entries` excludes the entry, `parse` returns null for the name
(`src/core/auth/provider_catalog.zig:74`), and startup never selects it
(D-18).

Deleting the variant would break the libfx/N-API/WASM host contract to remove
a name no user can type. Renaming it would be a protocol change with the same
cost and no user benefit. It is kept the way D-19 keeps the other host
identifiers.

*Why:* the product question is "can a person select Vercel?" The answer is no,
and #10's acceptance — no catalog entry, no user parse, no Vercel host, no
Referer — is met. The type variant answers a different question — "can a host
name the bundle it supplies?" — and that contract predates the fork.

## D-21 — The in-repo libfx adapter stays; the upstream SDK identity does not

D-01's closing sentence ("The optional `sdk/*.js` surface is deleted from the
fork") is narrowed. The files under `sdk/` that the libfx host lanes drive stay,
because D-19 keeps that embedding contract and those lanes are the only proof it
still works:

- `scripts/pgso/addon.py:69-76` runs the Node adapter against the built
  `fx-core.wasm` / `libfx.node`.
- `sdk/tests/*.mjs` are the lane bodies; deleting them retires host coverage,
  not just a demo.

What is not kept is upstream's package identity: `sdk/package.json` still names
`libfx`, points at `github.com/vercel-labs/fx`, and describes upstream's npm
surface. Junket does not publish that package, and the demo pages are not a
shipped product. #61 owns that metadata and packaging cleanup.

*Why:* the product runtime is still one Zig binary (D-01); the adapter is host
tooling, not a second runtime. Deleting it would contradict D-19's kept host
contract and remove tests, while renaming the protocol now would be a change
with no user benefit. The follow-up is metadata and packaging, not deletion.

## Open (not decided here)

| # | Question | Owner |
|---|---|---|
| 1 | Provider permission for a third-party client | owner |
| 2 | Prepare endpoint path and auth | provider |
| 3 | App Check / device attestation requirement | provider |
| 4 | Does the proxy accept OpenAI `tools`/`tool_calls` verbatim | Phase 3 test |
| 5 | Model ids, context windows, vision support | Phase 1 settings |
| 6 | Whether a rotated edge can invalidate the model catalog cache | Phase 3 |

## D-22 — There is no macOS release lane, so there is no signing path

Junket ships one artifact: `junket` for Linux x86_64, built by the single
`linux` job in `release.yml`. No workflow signs, notarizes, or compares a
macOS binary, and no `apple-signing` environment exists. The signing path that
the fork inherited from upstream was therefore unreachable:

- `scripts/sign-and-notarize-macos.sh`
- `scripts/compare_signed_macos.py`
- `scripts/tests/test_macos_signing.py`
- `scripts/tests/test_signed_macos.py`

All four are deleted, and the signing input is gone from
`scripts/detect-macos-need.sh`. The `APPLE_*` secret names are not documented
for release because nothing reads them.

The rest of the macOS lane followed: `tests/e2e/macos-platform-tests.json`,
`tests/e2e/macos-shard-weights.json`, `scripts/detect-macos-need.sh`, and
`scripts/tests/test_detect_macos_need.py` are deleted too, because no workflow
reads them (#85).

*Why:* a signing script without a release lane is not a capability; it is a
second, untested way to publish. If Junket later adds a macOS artifact, the
lane and its proof should arrive together, rather than restoring a script no CI
job calls. #72 tracked the decision.

## D-23 — The harness runs tools locally; there is no remote runner

The fork inherited a hosted execution path: a hidden `junket __fx_runner__`
subcommand, a Vercel cloud sandbox, a remote slot with consent and setup
prompts, and an eval that drove all of it. Phase 2 deleted that path. What
remains is local process execution and the local sandbox policy the tool
runtime already used, and the local runner configuration in
`src/core/runner/` for a machine that places its own commands.

*Why:* the remote runner could only reach Vercel's account services, which
this fork is removing, and it required a consent flow for a service Junket does
not run. A hosted runner is a product, not a hidden subcommand; if one returns,
it arrives with its own consent, credentials, and proof.

## D-24 — There is no usage dashboard; the numbers live where people already look

The `/usage` dashboard and its `api.vercel.com` report are gone. A turn's token
counts stay local and appear in its transcript summary, and the gateway balance
is `junket credits`. The removed CLI word fails with a hint that names both
rather than opening a session with the word as its first prompt.

*Why:* the dashboard described periods only the removed report could produce,
and a screen that guesses at numbers is worse than a command that names its
source. The local accounting the footer and session need was kept, because no
network path was involved.

## D-25 — Junket does not offer Vercel sign-in; host-installed credentials still work

The fork no longer starts a Vercel login: `junket login` does not list Vercel,
the team picker and `junket teams` are gone, and the entry point that opened an
OAuth device flow for a Vercel account is deleted. What remains is the host
route D-20 defines: a credential a host already installed still resolves,
`logout` still accepts `vercel|gateway|ai-gateway`, and a saved session maps back
to it.

*Why:* sign-in was the only path that created a Vercel credential, and it
pointed at account services Junket does not run. A host that embeds the runtime
can still hand it a credential; that is an embedding contract, not an
invitation for a person to sign in.

One consequence, accepted with this decision: a saved `fx_login` session from
upstream may still contact `vercel.com` when it refreshes, because the
credential's issuer is what refreshes it. Junket does not create such a session
any more, and the fix belongs to the credential format, not to a hidden sign-in
flow.

## D-26 — A provider request carries no tool call ID on a user message

Permission feedback is junket's own note: it records which tool call the person
answered and rides in the conversation as plain user text. The configured
protocols now accept that shape and keep sending the text without the ID,
matching what the gateway route already did
(`src/gateway/chat_completions_protocol.zig`, `src/gateway/vercel_protocol.zig`).

*Why:* `appendPermissionFeedback` stamps the answered call on the note
(`src/core/agent/runtime/tool_batch.zig:150-161`), and execution memory uses it
to drop feedback whose call a compaction removed. The strict history check
treated the note as a tool result, so on a configured connection the step after
a denial failed before it reached the provider; on the gateway route it never
did, and the field means nothing to either provider.

A user message with a tool call ID but without the permission-feedback marker is
still rejected as broken history, in all three configured protocols.

## D-27 — A personal shortcut preset names a connection

A `select_model` shortcut names its target the way `settings.provider` names
one: a built-in provider, or the id of a configured connection, such as
`{"provider":"local","model":"my-model","effort":"high","fast_mode":false}`.
The parser took only the built-in names (`src/core/shortcuts/shortcut_map.zig:277-320`),
and D-20 leaves `gateway` unreachable for a user while `codex`, `grok`, and
`google` each need their own sign-in, so on every route this fork offers a
preset could never apply.

*Why:* the apply step already had the comparison it needed.
`provider_runtime.providerOf` returns the agent's provider
(`src/core/app/provider_runtime.zig:153`), and `ProviderId.eql` compares two
configured providers by name (`src/core/config/model_provider.zig:47-53`), so
only the parse refused the name. A preset still switches no connection: it
names the one the agent is on and refuses with `provider_mismatch` on another
(`src/core/shortcuts/check.zig:25-32`). A name with no definition yet stays
inert rather than an error, because a profile may name a connection a later
edit adds, and the catalog check refuses a model that connection does not serve.

The refusal also blocked the setter, so the same fix lets `junket config set
shortcuts.<chord> '{"provider":"local",...}'` write a usable preset
(`src/core/cli/cli_config.zig:320-346`).
