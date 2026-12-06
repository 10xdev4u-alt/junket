# V4 — Rebrand and config-surface inventory

Fork point: `/tmp/fx` @ `21f7415`, Apache-2.0, `build.zig.zon:28`.
All counts taken with read-only greps on that tree. `(inference)` marks reasoning,
not evidence.

## 0. Counting method (so every number is auditable)

| Token | Regex | Why |
|---|---|---|
| bare `fx` | `\bfx\b` | excludes `libfx`, `__fx_runner__`, `fx_home`, `FX_` |
| profile dir | `\.fx` not preceded by a letter, digit, `_`, or `.` | excludes the `sh.fx` protocol namespace |
| env | `FX_[A-Z0-9_]+` not preceded by a letter, digit, or `_` | excludes `LIBFX_*` N-API error codes |
| env call sites | `getenv(...)` / `getEnvVarOwned` / `rawEnvValue` | separates reads from mentions |

Trap found while counting: naive `FX_` greps over-count by 346 hits because
`LIBFX_INVALID_ARGUMENT`, `LIBFX_NATIVE_OOM`, etc. contain `FX_`
(`src/napi_core_main.zig:917,1154,1164`). Those are a separate public SDK
namespace. Same for `\.fx` vs `sh.fx`: 139 of the `.fx` regex hits are the
protocol namespace (`src/protocol/spec/sh-fx.md:12`).

## 1. Inventory: counts and locations

| # | Surface | Occurrences | Files | Worst files |
|---|---|---|---|---|
| 1 | Bare binary/command name `fx` | 11,334 (`\bfx\b`, includes comments) in `src/*.zig`; 29,072 repo-wide | 599 in `src` | `src/core/session/session_adapter.zig:437`, `src/core/cli/cli_surface.zig:341`, `src/core/output/output_contracts.zig:239`, `src/core/config/config_runtime.zig:239`, `src/core/rex_rule/apply.zig:230` |
| 2 | `~/.fx` profile dir | 1,694 | 139 `src/*.zig` + 268 non-`src` | `src/core/config/config_runtime.zig:206`, `src/core/config/settings_store.zig:108`, `src/core/session/session_adapter.zig:101`, `src/core/skills/skill_runtime.zig:92` |
| 3 | `FX_` env prefix | 11,727 occurrences, 628 distinct names repo-wide; 918 / 232 distinct in `src/*.zig`; 105 real read sites | 360 non-Zig files use it | `src/core/config/config_runtime.zig:47`, `src/core/config/startup_state.zig:44`, `src/gateway/client.zig:42`, `src/core/config/env_settings.zig:42` |
| 4 | `fx.sh` URLs | 179 repo-wide; 79 in `src/*.zig` | 44 md + ~30 Zig | `src/core/agent/assistant_presentation.zig:11`, `src/ui/render_engine/transcript_blocks.zig:9`, `src/core/slack/install.zig:6`, `src/core/config/settings_schema.zig:4` |
| 5 | Version / release channel | `releases.fx.sh` 1, artifact names ~20, `stable`/`dev` ~20 | 5 `src/core/upgrade/*.zig` + `release.yml` | `src/core/upgrade/upgrade_helpers.zig:86,853,1189`, `src/core/upgrade/upgrade_runtime.zig:216,219,235`, `src/core/upgrade/update_notes.zig:21` |
| 6 | App identifiers | ~15 distinct identifiers (table below) | 12 files | `src/core/hosts/native_keychain.zig:28-40`, `src/core/child_env/child_env.zig:73-87`, `src/core/terminal/store.zig:1402` |
| 7 | Help / usage text | 31 `usage: fx` lines; 260 `"fx: "` stderr prefixes; ~2.2k literals naming `fx <verb>` | 19 | `src/core/app/app_entry_runtime.zig:94`, `src/core/runner/runner_main.zig:53`, `src/core/cli/cli_surface.zig:49` |
| 8 | Docs / SDK prose | 44 md files; README 91, AGENTS 96, CHANGELOG 288, CONTRIBUTING 69, RULES 14, `sdk/README` 34; `sdk/*` 500 `fx` + 1,143 `libfx` | — | `CHANGELOG.md`, `AGENTS.md` |

Worst single file overall: `src/core/cli/cli_surface.zig` — 341 word-`fx`,
133 command-name literals, 49 `fx:` prefixes, 3 `usage: fx` lines, and the
`--version` usage string (`:273`).

### App identifiers in detail

| Identifier | Value | Location | User-visible? |
|---|---|---|---|
| Zig package | `.fx` | `build.zig.zon:9` | no |
| Package fingerprint | `0x2ca027d00bcd652c` | `build.zig.zon:25` | no |
| Executable artifact | `fx` | `build.zig:88`, `:135` | **yes** |
| Codesign identifier | `com.vercel.fx` | `scripts/sign-and-notarize-macos.sh:8` | **yes** (macOS) |
| npm package | `libfx` | `sdk/package.json:2` | **yes** (if published) |
| Keychain services (7) | `FX_AI_GATEWAY_API_KEY`, `FX_GEMINI_API_KEY`, `FX_MCP_OAUTH_CREDENTIALS_V3`, `FX_OAUTH_SESSION_V1`, `FX_GOOGLE_SESSION_V1`, `FX_OAUTH_PENDING_REVOCATIONS_V1`, `FX_MCP_PENDING_REVOCATIONS_V1` | `src/core/hosts/native_keychain.zig:28-40` | no, but **persisted** |
| Child-process marker | `AI_AGENT=fx` | `src/core/child_env/child_env.zig:87` | **yes**, documented (`README.md:32`) |
| Terminal status app id | `app=fx` in OSC 7501 | `src/ui/terminal/program_status.zig:23,262` | **yes** (terminal emulators) |
| Outbound HTTP identity | `User-Agent: fx (web_fetch; +https://github.com/vercel-labs/fx)`, `HTTP-Referer` | `src/tools/web/http_fetch.zig:744,3067`; `src/gateway/client.zig:962,2628`; `src/gateway/host_stream_provider.zig:188` | third parties see it |
| Context contract | `fx.shared_model_context.v1` | `src/core/workspace/context_contract.zig:549,691` | in prompts |
| Checkpoint meta key | `libfxVersion` | `src/core/agent/runtime/checkpoint.zig:80,330` | **persisted** |
| Process identity | `fx-process-v1/<instance>/<pid>/<token>` | `src/core/terminal/store.zig:1398-1402` | **persisted** |
| Git ref namespace | `refs/fx/sessions/<key>/<worktree>` | `src/core/workspace/capture_store.zig:1006,1440` | **persisted in user repos** |
| ACP extension namespace | `_sh.fx/*`, `sh.fx/*`, `_meta.fx.*` | `src/protocol/spec/sh-fx.md:12,40,413-460` | wire |
| Trace record type | `"type":"fx_trace"`, `"fx_version"` | `src/core/app/trace_report.zig:971,1631` | **persisted** (`.jsonl` traces) |

## 2. Classification

### MUST RENAME — user-visible identity

| Surface | Location | Note |
|---|---|---|
| Executable name | `build.zig:88`, `:135` | also every `zig-out/bin/fx` in CI (`.github/workflows/release.yml:211,216`) |
| `usage:`, help rows, `"fx: "` stderr prefix, banners, onboarding note, terminal title | `src/core/cli/cli_surface.zig:273`, `app_entry_runtime.zig` (94), `src/ui/footer/picker_presentation.zig:387`, `src/ui/render.zig:897` | ~260 + 31 + ~2.2k strings |
| `fx --version` / doctor identity | `src/core/cli/cli_surface.zig:273`, `src/core/cli/doctor_runtime.zig:766-772` | |
| Codesign identifier | `sign-and-notarize-macos.sh:8` | must not be `com.vercel.*` |
| Zig package name | `build.zig.zon:9` | upstream's own comment says a fork must regenerate the fingerprint (`:19-24`) |
| `fx.sh` URLs, `releases.fx.sh`, README badge, `vercel-labs/fx` links | 179 sites | **delete/repoint, do not blind-rename** — see §4 |
| `fx completion bash/zsh/fish` output and `_fx_*` function names | `src/core/cli/completion_*_template.txt` | regenerated per shell |
| Docs prose + README badges | 44 md files | Vercel Labs badge `README.md:21` must go |
| `FX_` documented setting overrides | `src/core/config/env_settings.zig` (12 names) | with dual-read |
| Profile dir `~/.fx` | `src/core/shared/profile_paths.zig:5` | with migration |
| `AI_AGENT=fx` | `src/core/child_env/child_env.zig:87` | dual-emit, see risk #2 |

### MUST KEEP — wire protocol, on-disk compatibility, process contracts

| Surface | Value | Location | Why |
|---|---|---|---|
| ACP extension methods | `libfx/new`, `/steer`, `/withdraw`, `/handoff`, `/yield`, `/follow_up`, `/checkpoint`, `/restore`, `/snapshot`, `/journal_open`, `/journal_images`, `/journal_append`, `/journal_flush`, `/hook`, `/tool_call` | `src/acp/server.zig:133-143`, `src/acp/prompt.zig:1649`, `src/acp/libfx_journal.zig:355`, `src/acp/libfx_hooks.zig:81` | editors/Zed talk this today |
| ACP meta keys | `_meta.fx.*` | `src/protocol/spec/sh-fx.md:438-460` | wire |
| Extension namespace | `sh.fx/*`, `_sh.fx/*` | `src/protocol/spec/sh-fx.md:12-40` | reverse-DNS of fx.sh; changing breaks ACP extensibility rules |
| Runner subcommand | `__fx_runner__` | `src/core/runner/runner_main.zig:21`, `src/core/runner/launch.zig:218` | process contract |
| Runner argv/env | `--contract`, `--mode`, `FX_SESSION_ID`, `FX_AGENT`, `FX_PARENT_SESSION_ID`, `FX_BIN` | `src/core/child_env/child_env.zig:73-79`, `src/core/runner/launch.zig:292` | recursion guard + child identity |
| Keychain services | 7 `FX_*` names | `src/core/hosts/native_keychain.zig:28-40` | saved logins |
| On-disk magics | `FXCP`, `FXTE`, `FXTP\x01`, `FXFR`, `FXSN`, `FXRPLY01`, `FXRELH01`, `FXRELP01`, `fx-history-cache\x1a\n`, `fx-resume-catalog-v6\n`, `fx-file-index-v4\n` | `src/core/session/history_snapshot.zig:40`, `src/core/session/command_replay_store.zig:15`, `src/core/session/session_catalog_cache.zig:27`, `src/core/session/session_relationship_index_codec.zig:6-7`, `src/core/indexer/snapshot.zig:19`, `src/core/agent/runtime/checkpoint.zig` | session restore |
| Artifact filenames | `fx-command-replay-<hash>.bin` | `src/core/session/artifact_digest.zig:126` | referenced from saved results |
| Git refs | `refs/fx/sessions/` | `src/core/workspace/capture_store.zig:1006,1440` | saved turns in user repos |
| Process identity prefix | `fx-process-v1/` | `src/core/terminal/store.zig:1402` | parsed and rejected on read (`:6726-6738`) |
| Mod source record | `.fx-mod-source.json` | `src/core/mods/store.zig:22` | pin/origin of every installed mod |
| N-API error codes | `LIBFX_*` (346 occurrences) | `src/napi_core_main.zig` | public JS SDK surface |
| ACP vendored schema | `src/protocol/spec/acp/v1/*` + its `LICENSE` | — | unchanged Zed copy |
| `com.vercel.cli` | Vercel CLI's own dir | `src/core/runner/vercel/credentials.zig:23` | **not fx's** — do not touch |

### OPTIONAL

Internal identifiers, renames cost review noise only: `fx_home`, `useFxHome`,
`FxHomeError`, `dot_fx`, `global_fx` (skills source enum, 230 uses), `libfx_kernel`,
`libfx_steering.zig`/`libfx_hooks.zig`/`libfx_journal.zig` filenames,
`--fx-internal-terminal-control` (`src/core/terminal/shell_resolver.zig:541`,
live argv only, never persisted), trace record type `fx_trace`,
`FX_TEST_*` / `FX_E2E_*` (~396 of the 628 env names exist only in tests/scripts),
`.fx/skills/fx-cli-shape/` (repo-internal skill).

## 3. Target names and collision check

| Target | In-tree collisions | Evidence |
|---|---|---|
| `junket` (binary) | **0** (case-insensitive, all 5,057 files) | `grep -ri junket` = 0 |
| `JUNKET_` (env prefix) | **0** | same |
| `~/.junket`, `.junket/`, `.junket.json` | **0** | same |
| `junket.sh` | **0** in tree; domain ownership **unverified** (no network) | — |
| `junket` as a Zig identifier | not a Zig keyword (inference); 0 hits anyway | — |
| `junket` as npm/PyPI/GitHub name | **unverified** — no network permitted | — |

Three mechanical consequences worth knowing before committing to the name:

1. `junket` is 6 chars vs `fx` 2. Fixed-width help/`doctor` tables and the
   `usage: fx …` column layout shift; `cli_surface.zig` has hardcoded paddings.
2. `.junket` is 8 chars vs `.fx` 4. Path budgets are fine (4096,
   `src/core/indexer/snapshot.zig:21`), but display truncation in the footer/status line
   needs a look.
3. `JUNKET_` is 7 chars vs `FX_` 3. No dynamic prefix concatenation exists
   (`grep '"FX_" ++'` = 0), so the sweep is safe.

## 4. Mechanical rename plan

Do these in order. Each step ends in a state where `zig build test` passes.

### Step 0 — guard rails

```sh
cp -a /tmp/fx /tmp/junket-work        # never edit the read-only tree
cd /tmp/junket-work
# capture the KEEP contract once; re-check after every step
git grep -h -o -E '(__fx_runner__|libfx/|_meta\.fx|sh\.fx/|fx-process-v1|refs/fx/|FXRPLY01|FXRELH01|FXRELP01|FXCP|FXTE|fx-history-cache|fx-resume-catalog-v6|fx-file-index-v4|\.fx-mod-source\.json|FX_(AI_GATEWAY_API_KEY|GEMINI_API_KEY|MCP_OAUTH_CREDENTIALS_V3|OAUTH_SESSION_V1|GOOGLE_SESSION_V1|OAUTH_PENDING_REVOCATIONS_V1|MCP_PENDING_REVOCATIONS_V1)|LIBFX_[A-Z0-9_]+|AI_AGENT)' \
  | sort | uniq -c > /tmp/keep.before
```
Re-run the same command as `/tmp/keep.after` and `diff` it. `AI_AGENT` lines are
the only ones allowed to change, and only in Step 3 with a dual-emit.
Also add `.junket/` to `.gitignore` (the agent-dir block at `.gitignore:30-60`)
before creating any directory.

### Step 1 — distribution and URLs (first, because it is not a rename)

```sh
git grep -l 'fx\.sh' | xargs sed -i -E 's#https://[a-z.]*fx\.sh#https://junket.invalid#g'
```

`fx.sh` is Vercel's. Renaming the host to `junket.sh` produces a URL the fork
does not control. Every one of these must be **repointed or deleted**:

| Site | Action |
|---|---|
| `src/core/upgrade/upgrade_helpers.zig:86` (`releases.fx.sh`) | disable auto-upgrade until a CDN exists |
| `src/core/upgrade/upgrade_runtime.zig:216-235`, `.github/workflows/release.yml:128-235` (`fx-{platform}.tar.gz`, `fx.tar.gz`) | rename artifact + repoint once CDN exists |
| `src/core/slack/install.zig:18` (`/api/slack/oauth/callback`) | **delete** the bridge; it is a Vercel-hosted OAuth relay |
| `src/core/feedback/runtime.zig:3`, `src/ui/render_engine/transcript_blocks.zig:3975,4130` (Token Pass) | **delete** the `/feedback` and Token Pass features |
| `src/core/config/settings_schema.zig:19-20` (`$id` URLs) | repoint or drop `$schema` |
| `src/core/auth/browser_callback.zig:937` | repoint |
| `README.md:4,16`, 44 md files | rewrite |
| `src/tools/web/http_fetch.zig:744,3067`, `src/gateway/client.zig:962` | set to the fork's repo |

If Step 1 is skipped, a Junket binary will silently self-upgrade from
`releases.fx.sh` to upstream fx. Rank that as a correctness bug, not cosmetics.

### Step 2 — build identity

```sh
sed -i 's/\.name = "fx",/.name = "junket",/' build.zig            # :88
sed -i 's/\.name = \.fx,/.name = .junket,/'   build.zig.zon      # :9
sed -i '/\.fingerprint = /d'                  build.zig.zon      # regenerate per :19-24
sed -i 's#com\.vercel\.fx#sh.junket.cli#'     scripts/sign-and-notarize-macos.sh  # :8
```
Keep `product_exe` and the CI paths in sync (`build.zig:135`, `.github/workflows/release.yml:211-226`,
`scripts/smoke-binary.sh:7`).

### Step 3 — user-facing command strings

Restrict to prose surfaces so the KEEP list is untouched:

```sh
git grep -l -E '"(fx:|usage: fx|fx |fx\?|fx\.)' -- src/core/cli src/core/app src/core/output src/ui src/builtins \
  | xargs sed -i -E 's/(^|[^A-Za-z0-9_.])fx([ :.,?]|$)/\1junket\2/g'
```
Then hand-fix the survivors (multi-line concatenations):
`src/core/cli/cli_surface.zig:273`, `src/core/cli/doctor_runtime.zig:766-772`, `src/ui/render.zig:897`,
`src/ui/footer/picker_presentation.zig:387`, `src/core/session/session_commands.zig:2978,3019,4055`,
`src/core/upgrade/upgrade_runtime.zig:379`, `src/core/cli/flag_placement.zig:22`, `src/core/cli/hook_verbs.zig:82`.

`AI_AGENT` needs a dual-emit, not a rename:
`src/core/child_env/child_env.zig:87` → keep `"fx"` and add `"junket"`; `src/core/hooks_host/trust.zig:659-661`
must accept **both** values. Do not change one side alone (risk #2).

### Step 4 — env prefix

```sh
git grep -l -E '(^|[^A-Za-z0-9_])FX_[A-Z0-9_]+' -- '*.zig' '*.sh' '*.py' '*.ts' '*.mjs' '*.yml' '*.json' \
  ':!src/core/hosts/native_keychain.zig' \
  | xargs sed -i -E 's/(^|[^A-Za-z0-9_])FX_([A-Z0-9_]+)/\1JUNKET_\2/g'
```
Excluded deliberately: `src/core/hosts/native_keychain.zig` (keychain services,
`FX_*` by name) — a blanket sweep here logs every macOS user out. Then add
back-compat reads for the 12 documented settings in
`src/core/config/env_settings.zig`: read `JUNKET_X` first, fall back to `FX_X`
for one release (`src/core/config/env_settings.zig:1-4` documents that list).

### Step 5 — profile directory

```sh
sed -i 's/pub const root_dir_name = "\.fx";/pub const root_dir_name = ".junket";/' \
  src/core/shared/profile_paths.zig:5
```
This one constant drives every `~/.fx` path (`rootDir`, `rootPath`,
`settingsPath`, … `src/core/shared/profile_paths.zig:100-200`). Two follow-ups:

* Compile-time display rewriting keys off `display_default`
  (`src/core/shared/profile_paths.zig:73-110`), so quoted `"~/.fx"` messages routed through
  `displayText` update for free; the 83 raw `"~/.fx"` literals do not. Sweep
  those with the same regex as Step 3 plus `\.fx\b`.
* `.fx` is a **sensitive-exclusion** in the workspace index
  (`src/core/workspace/capture_store.zig:3952,3979`). Add `.junket` to the exclusion list *before*
  the rename or the profile dir becomes searchable.

### Step 6 — project dir and project settings (recommended: dual-read, not rename)

`<repo>/.fx.json` (`src/core/config/config_runtime.zig:1053,1815`), `<repo>/.fx/hooks.json`
(`src/core/hooks_host/loader.zig:17`), `<repo>/.fx/agents` (`src/core/shared/profile_paths.zig` agents
comment). Read both names for one release, write the new one. Reasons in §7.

### Step 7 — tests, fixtures, docs

```sh
git grep -l -E '\bfx\b' -- tests docs '*.md' | xargs sed -i -E 's/(^|[^A-Za-z0-9_.])fx([ :.,?/]|$)/\1junket\2/g'
```
Do this **last**: the fixtures under `tests/fixtures/v1-sessions/` encode the
on-disk contract, and they should keep their old values to prove migration works.

### Never rename — exact list

| String | Reason |
|---|---|
| `libfx/*` (15 methods) | live ACP wire |
| `_meta.fx.*`, `sh.fx/*`, `_sh.fx/*` | live ACP wire + reverse-DNS rule |
| `__fx_runner__` | remote-runner process contract |
| `FX_SESSION_ID`, `FX_AGENT`, `FX_PARENT_SESSION_ID`, `FX_BIN` | child env contract |
| `AI_AGENT` values `fx` | external detection + the fork's own trust guard |
| `FX_AI_GATEWAY_API_KEY` … `FX_MCP_PENDING_REVOCATIONS_V1` | keychain service names |
| `FXCP`, `FXTE`, `FXTP`, `FXFR`, `FXSN`, `FXRPLY01`, `FXRELH01`, `FXRELP01` | binary magics |
| `fx-history-cache\x1a\n`, `fx-resume-catalog-v6\n`, `fx-file-index-v4\n` | cache magics |
| `fx-command-replay-*.bin` | artifact filenames referenced from results |
| `fx-process-v1/` | parsed persisted identity |
| `refs/fx/sessions/` | persisted git refs |
| `.fx-mod-source.json` | mod pin record |
| `LIBFX_*` | public N-API error codes |
| `com.vercel.cli` | Vercel CLI's dir, not fx's |
| `src/protocol/spec/acp/v1/*` | vendored Apache copy |

## 5. Apache-2.0 obligations

| § | Obligation | Where it bites |
|---|---|---|
| 4(a) | ship a copy of the License | `LICENSE` exists; release tarballs already include it (`.github/workflows/release.yml:170-171,225-226`) — keep that |
| 4(b) | prominent notices on modified files | nothing exists today; add a `NOTICE` stating the fork, upstream commit `21f7415`, and that paths, names, env prefix, and network endpoints were changed |
| 4(c) | retain copyright / attribution notices | `LICENSE:179` `Copyright 2025 Vercel, Inc.` must stay; `THIRD_PARTY_NOTICES.md` (Zed ACP copy at `:9-14`, cuelume MIT) must stay |
| 4(d) | propagate a `NOTICE` file | **no `NOTICE` exists** in the tree, so nothing to propagate; a new one is additive, not inherited |
| 5 | contributions inbound under the same license | `CONTRIBUTING.md:358-360`; no CLA needed |
| 6 | **no trademark grant** | `LICENSE:139-140` |

Trademark consequence: `fx`, `Vercel`, `Vercel Labs`, and the Labs badge
(`README.md:21`) are **not licensed**. So:

* the product name, exe name, codesign id `com.vercel.fx`, npm name `libfx`,
  and `vercel-labs/fx` URLs must all go;
* a `NOTICE` may name the upstream project for provenance ("based on fx by
  Vercel") — that is nominative use — but the fork must not present itself as
  a Vercel product or use the marks in its own name/logo/badge.

Is renaming alone sufficient? **No.** Minimum viable compliance:
keep `LICENSE` + `THIRD_PARTY_NOTICES.md`, add the §4(b) change notice, strip
Vercel marks from product identity and README, and keep the license files in
every distributed tarball. `sdk/package.json:139` already declares
`"license": "Apache-2.0"` — keep it.

## 6. Migration for existing users

Hard facts that decide the strategy:

* A symlink at the profile root is **refused**, not followed:
  `openDir(..., .follow_symlinks = false)` and `SymLinkLoop | NotDir →
  DurablePathUnsafe` (`src/core/shared/io.zig:1626-1643`; test at
  `src/core/terminal/store.zig:6288`). **Symlinking `~/.junket → ~/.fx` will not
  boot.**
* The dir must be mode **0700 exactly**, or startup fails with
  `PrivateStatePermissionsUnsupported` (`src/core/shared/io.zig:1596-1600`). A plain
  `cp -r` inherits the umask (0755) and bricks the install.
* A symlink *above* the root is fine (`src/core/terminal/store.zig:6269`), so `$HOME` on a
  symlinked path is not a problem.
* `FX_HOME` users are unaffected entirely: `rootName()` returns the basename of
  `FX_HOME` (`src/core/shared/profile_paths.zig:123-126`).

Recommended: **one-time `rename(2)`**, not symlink, not copy.

```
on first run of the new binary:
  if ~/.junket exists                -> done (never merge)
  elif ~/.fx exists                  -> rename("~/.fx", "~/.junket")
  else                               -> create ~/.junket (0700)
```
`rename` inside the same `$HOME` is atomic, preserves mode/owner, and cannot
half-finish, which is why it beats a copy. If it ever returns `EXDEV`, fall
back to a recursive copy that explicitly `chmod 0700`s the root and every
child dir, then leave `~/.fx` in place for one release as a read-only fallback.
Print one line: `junket: moved state from ~/.fx to ~/.junket`.

What needs rewriting after the move (everything else is byte-identical):

| Artifact | Rewrite? |
|---|---|
| `settings.json`, `mcp.json`, `themes/`, `skills/`, `agents/`, `sessions/`, `history.jsonl`, `mods/` | no — relative paths only |
| `hooks-trust.json` `approved[].path` | **yes if project `.fx` is renamed** — approvals are keyed by absolute path (`src/core/hooks_host/trust.zig:718-733`) |
| `sessions/*/terminal/state/*.json` | no (`fx-process-v1` must stay), but `cwd` values are workspace paths |
| `file-index/*.idx` | no — rebuildable cache keyed by workspace |
| `.resume-catalog` | no — rebuildable (inference: cache) |
| `mcp-credentials/credentials.json` | no if keychain service names are kept |
| `refs/fx/sessions/*` (in user repos) | untouched by the home move; keep the prefix |

Safe to copy: everything under `~/.fx`. There is no file in the profile that
records the home directory's own absolute path except `hooks-trust.json`
(which records *project* paths).

## 7. Ranked riskiest renames

| # | Rename | Failure mode | Mitigation |
|---|---|---|---|
| 1 | Keychain services `FX_*` → `JUNKET_*` | macOS users silently lose every saved login; the items still exist under the old service name but the app never looks | keep the 7 constants; migrate later by read-old/write-new |
| 2 | `AI_AGENT=fx` (one side only) | `refusedForAgent` (`src/core/hooks_host/trust.zig:659-661`) stops refusing fx's own agent, so it can `fx hook trust`, approve project MCP servers, and grant workspace trust — the designed human-only gate disappears | dual-emit + accept both values, in one commit |
| 3 | `~/.fx` → `~/.junket` with the wrong mechanism | symlink ⇒ refuses to boot; `cp` ⇒ 0755 ⇒ refuses to boot; half-copy ⇒ missing sessions | `rename(2)`, fall back to 0700-forced copy |
| 4 | Project `.fx/hooks.json` rename | hook file path changes, trust record no longer matches, hooks silently stop running — **guards stop guarding** | keep `.fx/hooks.json` for one release; dual-read |
| 5 | `refs/fx/sessions/` | every saved turn in every user repo becomes invisible to `junket session list`/`-c` | keep prefix; treat it as opaque storage |
| 6 | `__fx_runner__` / runner env | remote and sandbox runs break; the recursion guard (`FX_SESSION_ID`) may re-enter | rename both sides in one commit, keep old subcommand as alias |
| 7 | `libfx/*` + `_meta.fx.*` | editor/ACP clients (Zed) stop steering, checkpointing, journaling | freeze until the `sh.fx` migration lands upstream |
| 8 | `releases.fx.sh` left in place | a Junket binary upgrades itself to upstream fx and overwrites itself | disable auto-upgrade in the same release as the rename |
| 9 | `fx-process-v1/` | terminal records fail `parse_owner_identity`, terminals marked lost after restart | keep |
| 10 | `.fx-mod-source.json` | installed mods lose pin/source/update, and a stale marker changes the digest so mods read as modified (`src/core/mods/store.zig:22,2143`) | keep |
| 11 | `fx.shared_model_context.v1` | subagent prompts / eval matrix keyed on the string go stale (self-contained, so recoverable) | rename producer + `tests/evals/agent-quality-matrix.ts` together |
| 12 | OSC `app=fx` | terminal emulators that key status/notifications on `app=fx` stop recognising junket | rename with a doc note; it degrades, does not break |

## 8. Open questions

1. Does Junket own a domain for `junket.sh`? Every URL decision in Step 1
   depends on it; today the only safe move is to delete or repoint.
2. Is `libfx` published to npm from this fork? If not, the npm name and
   `publish-libfx.yml` can be deleted rather than renamed, reducing rename scope (risk #7 is the ACP method names, unrelated).
3. Does the fork keep the Vercel AI Gateway login path? If yes, the keychain
   service `FX_AI_GATEWAY_API_KEY` stays for compatibility *and* for
   branding-neutrality — check that this is acceptable to the owner.
4. Who owns project-level `.fx/` in the rename? Dual-read is the safe answer
   but needs a deprecation date.
5. `junket` external collisions (npm, GitHub, crates, a shell builtin) are
   unverified — no network was available for this pass. Someone should check
   before the name is frozen.
