# V1 — Vercel / fx.sh / telemetry strip inventory

Target: `/tmp/fx` at HEAD `21f741523971f82c6f03e0bce94cd977503e6311`
(`git rev-parse HEAD`, 2026-12-06). Junket fork context: `BRIEF.md`,
`minimum_zig_version = "0.17.1"` (`build.zig.zon:28`).

Read-only pass. Only this file was written. No build, no test run, no network.

**Disposition vocabulary**

- `DELETE` — surface exists only to serve Vercel/fx.sh; remove the file or block.
- `REPLACE` — the seam is needed but its Vercel/fx.sh payload is not; rewrite the
  payload (host, origin, brand, provider entry) and keep the seam.
- `KEEP` — either generic, or dead-by-configuration (unreachable after the fork's
  provider set changes), or protocol-compatible. A `KEEP` row still lists the
  Vercel string so a reviewer can decide to rename.
- `KEEP-BUT-UNREACHABLE` — retained code that no reachable Junket path invokes;
  safe to leave for one release, then delete.

All paths below are relative to `/tmp/fx`. `(inference)` marks a claim I did not
prove by reading the whole call graph.

---

## 1. Surface inventory

### A. AI Gateway provider and gateway plumbing

| # | Path | What it does | User-visible | Compile/test break if removed | Disposition |
|---|---|---|---|---|---|
| A1 | `src/builtins/gateway.zig` | The built-in "Vercel AI Gateway" provider: default model `google/gemini-4-neon` (`:47`), chat URL `https://ai-gateway.vercel.sh/v4/ai/language-model` (`:49`), model catalog `/coding-agent/v1/models` (`:50`), credits `/coding-agent/v1/credits` (`:51`), `FX_GATEWAY_CHAT_URL` override (`:53`), web-search backends `ai_gateway_exa_search`/`ai_gateway_parallel_search` (`:63-64`), `streamAgentCompletion` (`:737`), credits fetch (`:935`), model fetch (`:1235`) | Yes — default provider, model picker, `/model`, web search | Yes. Imported by `src/main.zig:102`; 47 `builtin_gateway.*` references in `main.zig` (e.g. `:237,649,886,924,2701`); `src/builtins/providers.zig:2`, ACP/WASM/NAPI, `src/core/tooling/tool_runtime.zig`, CLI. Central refactor, not a leaf delete | REPLACE (with configured-provider bundle) |
| A2 | `src/builtins/gateway/permission_reviewer.zig` | Permission reviewer for the built-in gateway | No | Reached through `src/builtins/gateway.zig:6` only (inference) | DELETE (after A1) |
| A3 | `src/builtins/gateway/typesafe_permission_reviewer.zig` | Typed wrapper for A2 | No | `src/unit_test_files.zig:26` | DELETE (after A1) |
| A4 | `src/gateway/client.zig` | Shared HTTP/SSE/usage primitives; default host `https://ai-gateway.vercel.sh` (`:278`); sends `HTTP-Referer: https://github.com/vercel-labs/fx` (`:962`, `:2628`) | Indirect | Yes — `src/gateway/chat_completions.zig:21` imports it for the configured-provider path | KEEP primitives; REPLACE default host + Referer |
| A5 | `src/core/shared/gateway_base_url.zig` | `FX_GATEWAY_BASE_URL` parser; accepts only loopback `http://host:port` (`:13`, `:40-60`) | No | Used by gateway client | KEEP (generic loopback override) |
| A6 | `src/core/auth/provider_catalog.zig` | Vercel-first provider list: `.gateway` entry slug `vercel`, name `Vercel AI Gateway` (`:17-26`); comptime `slug_choices` (`:59-63`) and `provider_names` (`:66-70`); `parse`/`find` (`:81-104`) | Yes — `fx login`, `/logout`, `--provider`, settings | Yes. Tests assert `vercel|google|codex|grok` (`:138`) and "Vercel first" (`:130-135`); comptime arrays are sized from `entries.len` | REPLACE (drop `.gateway`, keep slot for `.configured` or Junket) |
| A7 | `src/core/gateway/gateway_provider.zig` | Gateway provider abstraction used by `builtins/gateway.zig` and catalog | Indirect | `src/unit_test_files.zig:242`, `builtins/gateway.zig:26` | REPLACE |
| A8 | `src/core/gateway/provider_set.zig` | Bundle type shared by gateway and configured transports | No | `src/gateway/chat_completions.zig:5` | KEEP |
| A9 | `src/core/gateway/model_catalog.zig` | Model catalog types/parse; shared with configured path | Indirect | `src/gateway/chat_completions.zig:6` | KEEP |
| A10 | `src/core/gateway/model_catalog_metadata.zig` | Catalog metadata merge | No | `src/gateway/chat_completions.zig:8` | KEEP |
| A11 | `src/gateway/catalog_fetch_failure.zig` | Catalog fetch failure taxonomy | No | `builtins/gateway.zig:18`; `unit_test_files.zig:675` | KEEP |
| A12 | `src/core/gateway/catalog_failure_text.zig` | Catalog failure copy | Yes (error text) | `unit_test_files.zig:240` | KEEP |
| A13 | `src/core/gateway/credits_lookup.zig` | Token Pass credits lookup | Yes (credits line) | `unit_test_files.zig:241` | DELETE |
| A14 | `src/core/gateway/credits_lookup_testing.zig` | Fake credits transport | No (tests) | Referenced by Token Pass tests | DELETE |
| A15 | `src/gateway/vercel_protocol.zig` | Message expansion/replay helpers named "vercel" but used by the configured chat path | Indirect | `src/gateway/chat_completions.zig:12,37`; `responses_permission_reviewer.zig:96`; `host_stream_provider.zig:79` | KEEP (protocol-compatible; rename later) |
| A16 | `src/gateway/vercel_model_policy.zig` | `bindsReasoningAnyForm`, `fromOpenAIOrAnthropic` | Indirect | `src/gateway/chat_completions.zig:13,37`; `host_stream_provider.zig:80-81` | KEEP (protocol-compatible; rename later) |
| A17 | `src/gateway/vercel_failure_diagnostics.zig` | Vercel-specific failure diagnostics | Yes (error text) | `builtins/gateway.zig:21` | DELETE (after A1) |
| A18 | `src/core/shared/gateway_error_format.zig` | Parses remote gateway errors; imports `token_pass.zig` (`:4`) and calls `token_pass.deniedCause`/`deniedActionRows` at `:102-103,526-527` to append Token Pass rows on a 403 | Yes (error text) | Used broadly; **breaks compile if B1 is deleted** | KEEP parser, but cut the `token_pass` import or inline a generic 403 hint |
| A19 | `src/gateway/chat_completions.zig` | The configured-provider Chat Completions transport Junket needs | No | Core path | KEEP |
| A20 | `src/gateway/chat_completions_protocol.zig` | OpenAI chat-completions codec | No | `chat_completions.zig:2` | KEEP |
| A21 | `src/gateway/configured_transport.zig` | Sends to `definition.request_url` (`:251`), auth, deadlines | No | Core path | KEEP |
| A22 | `src/gateway/configured_responses.zig` | OpenAI Responses transport for configured providers | No | Core path | KEEP |
| A23 | `src/gateway/responses_protocol.zig` | Responses codec | No | Core path | KEEP |
| A24 | `src/gateway/anthropic_messages_protocol.zig` | Anthropic messages codec | No | Core path | KEEP |
| A25 | `src/gateway/sse.zig` | SSE parser | No | Core path | KEEP |
| A26 | `src/gateway/responses_permission_reviewer.zig` | Reviewer for responses path; uses A15 | No | Core path | KEEP |
| A27 | `src/gateway/host_stream_provider.zig` | Host-managed stream provider; uses A15/A16 | No | Core path | KEEP |

### B. Token Pass

Token Pass is the densest Vercel-only feature: 34 `.zig` files mention
`token_pass`/`token-pass` (verified by `grep -rln`), with 895 raw hits across the
tree.

| # | Path | What it does | User-visible | Compile/test break | Disposition |
|---|---|---|---|---|---|
| B1 | `src/core/gateway/token_pass.zig` | Core: default model `deepseek/deepseek-v4.1-flash` (`:22`), notices, `purchase_url = https://vercel.com/get/token-pass` (`:148`), `dashboard_url = https://vercel.com/d?…token-pass` (`:242`), team model set | Yes — startup notice, `/model`, statusline | Yes — imported by app/session/UI | DELETE |
| B2 | `src/core/gateway/token_pass_check.zig` | Team/pass eligibility checks; handles `.vercel_oidc_token` (`:59`) | Yes (notice) | Yes | DELETE |
| B3 | `src/core/gateway/token_pass_memory.zig` | Process-local team pass state | Indirect | Yes | DELETE |
| B4 | `src/core/gateway/token_pass_team.zig` | Team identity for the pass | Indirect | Yes | DELETE |
| B5 | `src/core/app/token_pass_runtime.zig` | App wiring: refresh on session start, notices | Yes | `unit_test_files.zig:137` | DELETE |
| B6 | `src/ui/render_engine/transcript_blocks.zig` | Token Pass subscribe link `https://fx.sh/token-pass` (`:4130`, `:4144`, `:4157`) and feedback CTA (`:3975`, `:4162`) | Yes | Unit tests in same file | REPLACE |
| B7 | `src/ui/footer/model_menu_presentation.zig` | "Gateway catalog: authenticated with the Vercel session" (`:548`) | Yes | Yes | REPLACE |
| B8 | `src/ui/footer/render_input.zig` | Token Pass offer line in input chrome | Yes | Yes | REPLACE |
| B9 | `src/core/output/output_contracts.zig` | Notice/contract variants carrying Token Pass | Indirect | Yes | REPLACE |
| B10 | `src/core/agent/runtime/text_completion.zig` | Injects default-model notice / provider marks | Yes | Yes | REPLACE |
| B11 | `src/core/tooling/tool_runtime.zig` | Provider/token-pass hooks in tool loop | No | Yes | REPLACE |
| B12 | `src/core/session/session_commands.zig` | `/model`, `/usage` interactions with the pass | Yes | Yes | REPLACE |
| B13 | `src/core/cli/cli_ask.zig` | Headless ask path | Yes (CLI) | Yes | REPLACE |
| B14 | `src/core/cli/cli_surface.zig` | CLI surface/help | Yes | Yes | REPLACE |
| B15 | `src/main.zig` | Startup, upgrade, session boot; imports `builtins/gateway.zig` (`:102`), 47 `builtin_gateway.*` uses | Yes | Yes | REPLACE |
| B16 | `src/acp/prompt.zig`, `src/acp/server.zig` | ACP exposes Token Pass/catalog state | Yes (ACP clients) | Yes | REPLACE |
| B17 | `src/core/app/{app_auth,app_bootstrap,app_commands,app_session,app_worker,input_completion,model_cache}_runtime.zig` | Propagation through app lifecycle (7 files) | Mixed | Yes | REPLACE |

### C. Auth, login, credentials, branding

| # | Path | What it does | User-visible | Compile/test break | Disposition |
|---|---|---|---|---|---|
| C1 | `src/core/auth/login_flow.zig` | Shared device/login flow for Vercel, ChatGPT, Grok, Google. Vercel team list `https://api.vercel.com/v2/teams` (`:36`); issuer `https://vercel.com` (`:3188`, `:3265`, `:3295`); device-URL team query (`:3811-3829`) | Yes — `fx login`, team picker | Yes — all four providers import it | REPLACE (strip Vercel branches; keep shared flow) |
| C2 | `src/core/auth/oauth.zig` | Generic OAuth device/token/revoke forms | No | Shared | KEEP |
| C3 | `src/core/auth/oauth_session.zig` | Session JSON; `issuer = "https://vercel.com"` (`:22`); test fixtures (`:1247`, `:1382`) | Yes (default login) | Yes | REPLACE default issuer |
| C4 | `src/core/auth/auth_runtime.zig` | Picker choices including `"Sign in with Vercel"` (`:2492`) | Yes | Yes | REPLACE |
| C5 | `src/core/auth/browser_callback.zig` + `callback_page_template.txt` | Callback HTML: template footer links `https://vercel.com/labs` with text "Vercel Labs" (`callback_page_template.txt:1`); tests anchor at `browser_callback.zig:521,912` | Yes (browser) | Yes | REPLACE brand |
| C6 | `src/core/auth/credentials.zig` | Credential sources incl. `vercel_oidc_token` (`:67`, `:78`, `:243`) and `ai_gateway_api_key`; also holds Codex/Grok/Google sources (`:8-11`, `:47-85`) | Yes — `fx login`, keychain | Yes — cannot delete wholesale | REPLACE (remove Vercel sources only) |
| C7 | `src/core/auth/api_key_validator.zig` | API-key format check; no Vercel strings (`grep` empty) | No | Shared | KEEP |
| C8 | `src/ui/footer/picker_presentation.zig` | "Vercel team", "Vercel account", "No Vercel teams", "Authorize with Vercel", "Sign in with Vercel" (`:21,90,98,240-242,471,636,649`) | Yes | Yes | REPLACE |

### D. Remote runner / sandbox

| # | Path | What it does | User-visible | Compile/test break | Disposition |
|---|---|---|---|---|---|
| D1 | `src/core/runner/vercel/` — 15 `.zig` (`api, attempt, bring_back, credentials, exec, isolated, journal, reply, sandbox, setup_retry, stream, sync, test_server, transport, vercel`) + `bring_back_script.txt` + `testdata/*.json` | Vercel Sandbox runner: `https://api.vercel.com` (`transport.zig:13`), `/v2/user` (`api.zig:95`), `/v2/teams` (`:107-135`), `/v10|v9|v11/projects` (`:199-217`), `/v3/sandboxes`, `/v2/sandboxes/{name}`, `/v2/sandboxes/sessions/...` (`sandbox.zig:477-899`); reads the Vercel CLI's auth from `com.vercel.cli` folders (`~/Library/Application Support`, `$XDG_DATA_HOME`, `~/.local/share`; `credentials.zig:23,210-227`) | Yes — `/sandbox setup`, remote shell | Yes — `unit_test_files.zig:430-453` | DELETE |
| D2 | `src/core/runner/` framework — `config, config_write, consent, decide, flags, launch, policy, remote_slot, runner, runner_main, setup, setup_host, sha256` (13 files) | Hidden `fx __fx_runner__` subcommand (`runner_main.zig:21`); selection, consent, remote slot, setup prompt | Yes | Yes — `unit_test_files.zig:430-441`; `src/main.zig` dispatch | DELETE |
| D3 | `src/core/app/app_commands.zig` | `/sandbox setup` handler and runner initiation (`:215-260`, `:256-260`); `/feedback` open (`:522-536`) | Yes | Yes | REPLACE (delete sandbox; repoint feedback) |
| D4 | `src/builtins/commands.zig` | `/sandbox` spec: "choose the Vercel team and project for remote commands" (`:964`) | Yes | Yes | REPLACE |
| D5 | `src/tools/shell/shell.zig` | Shell tool's sandbox policy and `runner` field (`:43`, `:90-105`, `:158`, runner branch to `:1921`) | Yes (permissions) | Yes | REPLACE (delete runner policy) |

### E. Auto-upgrade / releases

| # | Path | What it does | User-visible | Compile/test break | Disposition |
|---|---|---|---|---|---|
| E1 | `src/core/upgrade/auto_upgrade.zig` | 30-min poll (`:11`), downloads `{cdn}/{artifactRef}/fx-{platform}.tar.gz` and `.sha256` (`:431`, `:441`), self-replaces unless under `/zig-out/bin/` (`:110`) or `FX_AUTO_UPGRADE` off (`src/main.zig:969`); `FX_TEST_UPGRADE_CHECK_INTERVAL_MS` (`:52`) | Yes — update notice, relaunch | Yes | REPLACE (repoint or disable) |
| E2 | `src/core/upgrade/upgrade_helpers.zig` | `cdn_base = "https://releases.fx.sh"` (`:86`); `FX_TEST_UPGRADE_BASE_URL` (`:89`) | Yes | Yes | REPLACE |
| E3 | `src/core/upgrade/update_notes.zig` | Changelog links `https://fx.sh/changelog#v…` (`:21`, `:95`, `:168`) | Yes | Yes | REPLACE |
| E4 | `src/core/upgrade/update_target.zig` | Platform/artifact refs | Indirect | Yes | REPLACE |
| E5 | `src/core/upgrade/upgrade_runtime.zig` | Upgrade state machine | Yes | Yes | REPLACE |
| E6 | `src/core/app/app_upgrade_runtime.zig` | App-side upgrade notice/relaunch | Yes | Yes | REPLACE |

### F. Feedback, Slack, fx.sh

| # | Path | What it does | User-visible | Compile/test break | Disposition |
|---|---|---|---|---|---|
| F1 | `src/core/feedback/runtime.zig` | `url = "https://fx.sh/feedback"` (`:3`) | Yes — `/feedback` | Yes | REPLACE (Junket issue URL) |
| F2 | `src/builtins/commands.zig` | `/feedback` spec: "open the fx feedback form" (`:951`); help line (`:810`); `src/core/slash_commands/command_specs.zig:2554,2586` | Yes | Yes | REPLACE |
| F3 | `src/core/slack/install.zig` | Slack app install via `https://fx.sh/api/slack/oauth/callback` (`:18`), origin `https://fx.sh` (`:58`), then `https://slack.com/api/oauth.v2.access` and `auth.test` (`:82-83`) | Yes — `/slack install` | Yes | DELETE (or REPLACE origin if Slack stays) |
| F4 | `src/core/mcp_host/slack.zig` | Preset MCP server `https://mcp.slack.com/mcp` (`:12`), origin check (`:28`) | Yes — `fx mcp add slack` | Yes | KEEP (generic preset; own origin) |
| F5 | `src/mcp/auth/oauth.zig` | MCP OAuth; mentions fx.sh only in comments (`:33`, `:470`) | No | Shared | KEEP |
| F6 | `src/mcp/auth/client.zig` | MCP client; comment mentions fx.sh Slack bridge (`:35-36`) | No | Shared | KEEP |

### G. Usage / billing

| # | Path | What it does | User-visible | Compile/test break | Disposition |
|---|---|---|---|---|---|
| G1 | `src/usage/usage.zig` | `Service = { gateway, vercel_api, chatgpt, grok }` with origins documented (`:25-34`) | Yes — `/usage` | Yes | REPLACE (drop gateway/vercel_api) |
| G2 | `src/usage/report.zig` | `/v1/report` (`:204`), `usage-report` (`:220`), filter by sign-in (`:360`) | Yes | Yes | REPLACE |
| G3 | `src/usage/codex.zig` | Codex usage | Yes | Yes | KEEP |
| G4 | `src/usage/grok.zig` | Grok usage | Yes | Yes | KEEP |
| G5 | `src/usage/view.zig` | Usage view model | Yes | Shared | KEEP |
| G6 | `src/usage/cache.zig` | Usage cache | No | Shared | KEEP |
| G7 | `src/usage/policy.zig` | Usage policy | No | Shared | KEEP |
| G8 | `src/core/app/usage_host.zig` | Origins: `https://api.vercel.com` (`:25`), `https://chatgpt.com` (`:170`), `https://cli-chat-proxy.grok.com/v1` (`:178`); `vercelApiOrigin` (`:186-188`), service dispatch (`:210-217`) | Yes | Yes | REPLACE |
| G9 | `src/core/session/usage_menu.zig` | `/usage` menu rows | Yes | Yes | REPLACE |
| G10 | `src/core/subagent/usage_ledger.zig` | Local token ledger | Yes | Shared | KEEP |

### H. Web search

| # | Path | What it does | User-visible | Compile/test break | Disposition |
|---|---|---|---|---|---|
| H1 | `src/core/tooling/web_search_runtime.zig` | `gateway_chat_url = "https://ai-gateway.vercel.sh/v4/ai/language-model"` (`:43`) | Yes — web search | Yes | REPLACE |
| H2 | `src/core/tooling/web_search_policy.zig` | Backend policy type; no Vercel strings (`grep` empty) | No | Shared | KEEP |
| H3 | `src/core/tooling/web_search_provider.zig` | Provider contract | No | Shared | KEEP |

### I. Telemetry / traces

| # | Path | What it does | User-visible | Compile/test break | Disposition |
|---|---|---|---|---|---|
| I1 | `src/core/agent/runtime/telemetry.zig` | Local metrics/trace context; imports `network_metrics`, `configured_provider` (`:1-14`); no HTTP client | No | Shared | KEEP |
| I2 | `src/core/shared/debug_trace.zig` + `src/core/flight_recorder/*` | Local trace/flight-recorder files | Local only | Shared | KEEP |

No PostHog, Sentry, Segment, or Amplitude upload exists. `telemetry.zig` is local.
Case-sensitive `sentry` has one unrelated hit at
`src/core/tooling/capability_retrieval.zig:607`; `segment` hits are log/transcript
segments. Report: **no telemetry upload**.

### J. Build, tests, boundary, CI

| # | Path | What it does | User-visible | Compile/test break | Disposition |
|---|---|---|---|---|---|
| J1 | `build.zig` | Targets: `fx` exe (`:87`), `run` (`:118`), unit tests (`:125`), pgso (`:145`), session-manager tests (`:154-162`), fuzz seed (`:205`), wasm core/term (`:507`), libfx N-API (`:608`), benches (`:248-414`). No Vercel-specific target | No | — | KEEP |
| J2 | `src/unit_test_files.zig` | Imports every surface: gateway (`:24-26`), token pass (`:137,246-249`), runner (`:430-453`), slack (`:369,569`), upgrade (`:640-644`), gateway modules (`:674-678`) | No | Yes — edit to drop deleted modules | REPLACE |
| J3 | `src/fuzz_targets.zig` | Duplicates many imports (`:19-51,89-145`) | No | Yes | REPLACE |
| J4 | `scripts/check_boundaries.py` | Import-boundary allow/deny list; includes runner/test entries (`:240-260`) | No | CI | REPLACE |
| J5 | `scripts/sign-and-notarize-macos.sh` | `signing_identifier="com.vercel.fx"` (`:8`); mirrored in `scripts/tests/test_macos_signing.py:180,354`, `scripts/tests/test_signed_macos.py:30`, `scripts/compare_signed_macos.py:117` | No (macOS artifact) | CI | REPLACE |
| J6 | `.github/workflows/*.yml` | Publish to `blob.vercel-storage.com` (`release.yml:403,419`; `dev-release.yml:212,243,326`; `cdn-backfill.yml:75,155`); blank `VERCEL_OIDC_TOKEN` in many jobs | No (CI) | CI | REPLACE (not shipped binary) |
| J7 | `tests/tla/{runner,sandbox,auth,usage,team_readiness,configured_provider,mcp_call}/` | Formal specs for runner, sandbox, login, usage, team readiness, configured provider | No | CI | REPLACE |
| J8 | `tests/e2e/*` | `runner.test.ts`, `sandbox-provider.test.ts`, `slack-install.test.ts`, `fixtures/fake-vercel-api.ts`; `tui-resume.test.ts:123,7318,7348…` uses `FX_TEST_UPGRADE_BASE_URL`; `tui-slash-menu.test.ts:344-345,386,618,667,2340-2343`; `tui-command-permissions.test.ts` | No | CI | REPLACE |
| J9 | `tests/evals/live-vercel-runner.ts` | Live Vercel runner eval | No | CI | DELETE |

---

## 2. Token Pass propagation (34 files)

Deleting B1–B5 without these edits either fails to compile or leaves dead notices.

| File | Role | Action |
|---|---|---|
| `src/core/gateway/token_pass.zig` | core | delete |
| `src/core/gateway/token_pass_check.zig` | eligibility | delete |
| `src/core/gateway/token_pass_memory.zig` | state | delete |
| `src/core/gateway/token_pass_team.zig` | team | delete |
| `src/core/app/token_pass_runtime.zig` | app wiring | delete |
| `src/core/gateway/credits_lookup.zig`, `credits_lookup_testing.zig` | credits | delete |
| `src/acp/prompt.zig`, `src/acp/server.zig` | ACP exposure | strip |
| `src/builtins/gateway.zig`, `src/builtins/gateway/permission_reviewer.zig` | provider | rewrite |
| `src/core/agent/runtime/text_completion.zig` | notice injection | strip |
| `src/core/app/{app_auth,app_bootstrap,app_commands,app_session,app_worker,input_completion,model_cache}_runtime.zig` | lifecycle (7) | strip |
| `src/core/auth/auth_runtime.zig` | login/picker copy | strip |
| `src/core/cli/cli_ask.zig`, `cli_surface.zig` | headless/CLI | strip |
| `src/core/gateway/gateway_provider.zig`, `model_catalog.zig` | catalog marks | keep types, strip pass field |
| `src/core/output/output_contracts.zig` | notice variants | strip |
| `src/core/session/session_commands.zig` | `/model`,`/usage` | strip |
| `src/core/shared/debug_trace.zig` | trace events | strip |
| `src/core/shared/gateway_error_format.zig` | 403 denial text (`:102-103,526-527`; test `:534`) | keep parser, cut the `token_pass.zig:4` import or inline a generic hint |
| `src/core/tooling/tool_runtime.zig` | tool loop | strip |
| `src/fuzz_targets.zig`, `src/unit_test_files.zig` | imports | strip |
| `src/main.zig` | boot | strip |
| `src/ui/footer/model_menu_presentation.zig`, `render_input.zig` | UI | strip |
| `src/ui/render_engine/transcript_blocks.zig` | subscribe link | strip |

---

## 3. Outbound network destinations of the native binary

"Fixed" = compiled-in host. "Dynamic" = a host the user or config controls. Every
row names the initiating call site, not just a URL literal.

### 3.1 Fixed hosts

| Destination | Initiating call site | Trigger | Post-fork |
|---|---|---|---|
| `https://ai-gateway.vercel.sh` | `builtins/gateway.zig:49,54,132`; `gateway/client.zig:278`; `streamAgentCompletion` `builtins/gateway.zig:737`; models `:1235`; credits `:935`; `core/tooling/web_search_runtime.zig:43` | AI Gateway turn, model list, credits, web search | DELETE/REPLACE |
| `https://api.vercel.com` | `core/auth/login_flow.zig:36` (`/v2/teams`); `core/app/usage_host.zig:25`; `usage/report.zig:204,220` (`/ai-gateway/usage-report`); `core/runner/vercel/transport.zig:13` | team picker, `/usage`, `/sandbox` | DELETE/REPLACE |
| `https://vercel.com` | `core/auth/oauth_session.zig:22`; `core/auth/oauth.zig:207` (`.well-known/openid-configuration` discovery); `core/auth/login_flow.zig:3188,3265,3295,3811-3829` (device/token/revoke) | `fx login`, `/logout` | REPLACE/remove |
| `https://releases.fx.sh` | `core/upgrade/upgrade_helpers.zig:86`; downloads `auto_upgrade.zig:431,441`; poll `:11` | auto-upgrade, 30 min | REPLACE |
| `https://fx.sh` | `core/feedback/runtime.zig:3`; `core/slack/install.zig:18,58`; `core/upgrade/update_notes.zig:21` | `/feedback`, `/slack install`, changelog link | REPLACE |
| `https://chatgpt.com` | `gateway/openai_codex.zig:21`; `gateway/openai_codex_models.zig:20`; `core/app/usage_host.zig:170` | Codex turn/models/usage | KEEP |
| `https://cli-chat-proxy.grok.com` | `gateway/xai_grok.zig:21`; `core/app/usage_host.zig:178` | Grok turn/usage | KEEP |
| `https://auth.x.ai` | `core/auth/grok_oauth.zig:24-27` | Grok login | KEEP |
| `https://auth.openai.com` | `core/auth/chatgpt_oauth.zig:26-28` | Codex login | KEEP |
| `https://accounts.google.com`, `https://oauth2.googleapis.com` | `core/auth/google_oauth.zig:32-34` | Google login | KEEP |
| `https://generativelanguage.googleapis.com` | `gateway/google_gemini.zig:22` | Gemini turns/models | KEEP |
| `https://slack.com/api` | `core/slack/install.zig:82-83` | `/slack install` | DELETE (with F3) |
| `https://mcp.slack.com/mcp` | `core/mcp_host/slack.zig:12` | `fx mcp add slack` | KEEP (preset) |
| `https://github.com/vercel-labs/fx` | `gateway/client.zig:962,2628` `HTTP-Referer` header | Every gateway request | REPLACE header value |

### 3.2 Dynamic / user-controlled destinations (the real privacy surface)

| Destination | Initiating call site | Control |
|---|---|---|
| `{base_url}/chat/completions`, `{base_url}/{protocol_path}`, `{base_url}/models` | `core/config/configured_provider.zig:183-195` (`request_url`), sent by `gateway/configured_transport.zig:251` | Profile `base_url`; must be https, or http only for localhost (`:330-331`, `:916-919`) |
| Arbitrary public URL | `tools/web/http_fetch.zig:146` (`fetch`), DNS guard `:158` | Model/user `web_fetch` call |
| MCP HTTP servers | `core/mcp_host/` runtime; user-added entries (`mcp_host/verbs.zig:1657`) | User `fx mcp add <url>` |
| Shell subprocess network | `tools/shell/shell.zig` | Model/user commands |
| `FX_GATEWAY_CHAT_URL` | `builtins/gateway.zig:53,132,1297` | Env; any URL (inference: not loopback-restricted) |
| `FX_GATEWAY_BASE_URL` | `core/shared/gateway_base_url.zig:13,40-60` | Env; loopback only |
| `FX_TEST_UPGRADE_BASE_URL` | `core/upgrade/upgrade_helpers.zig:89` | Env; test origin |
| `FX_TEST_SLACK_ORIGIN` | `core/slack/install.zig:58` | Env; test origin |
| `FX_TEST_GATEWAY_MODELS_URL` | `builtins/gateway.zig:55` | Env; test origin |

Security note that survives the strip: `VERCEL_OIDC_TOKEN` is in the secret
redaction list (`core/shared/text_utils.zig:2843`) and is refused inside MCP
config (`core/mcp_host/config.zig:474-486`). Keep both.

---

## 4. Build / test / TLA / boundary couplings

| Surface | Coupling | File:line |
|---|---|---|
| All gateway/token-pass/runner modules | Unit-test import graph | `src/unit_test_files.zig:24-26,137,231,240-249,369,430-453,505-506,569,640-644,674-678,868-874` |
| Same | Fuzz import graph | `src/fuzz_targets.zig:19-51,89-145` |
| Runner, sandbox, auth, usage, team readiness, configured provider, MCP call | TLA specs | `tests/tla/runner/`, `tests/tla/sandbox/`, `tests/tla/auth/`, `tests/tla/usage/`, `tests/tla/team_readiness/`, `tests/tla/configured_provider/`, `tests/tla/mcp_call/` |
| Runner/test hooks | Boundary allow-list | `scripts/check_boundaries.py:240-260` (`core/runner/vercel/test_server.zig`) |
| Team readiness | Shell boundary script | `scripts/check-team-readiness-boundary.sh` |
| macOS artifact | Signing identifier | `scripts/sign-and-notarize-macos.sh:8`; tests `scripts/tests/test_macos_signing.py:180,354`, `scripts/tests/test_signed_macos.py:30`, `scripts/compare_signed_macos.py:117` |
| Env-var shape | Registry + checker | `scripts/cli_shape_registry.json:16,52,56,236,400,484,488` lists `FX_AUTO_UPGRADE`, `FX_GATEWAY_BASE_URL`, `FX_GATEWAY_CHAT_URL`, `FX_TEST_GATEWAY_MODELS_URL`, `FX_TEST_SLACK_ORIGIN`, `FX_TEST_UPGRADE_BASE_URL`, `FX_TEST_UPGRADE_CHECK_INTERVAL_MS`; `scripts/check_cli_shape.py` enforces it |
| E2E upgrade | `FX_TEST_UPGRADE_BASE_URL` | `tests/e2e/tui-resume.test.ts:123,7318,7348,7361,7392,7579,9069,10272` |
| E2E slash menu | Vercel/Token Pass strings | `tests/e2e/tui-slash-menu.test.ts:344-345,386,618,667,2340-2343` |
| E2E permissions | feedback/trace copy | `tests/e2e/tui-command-permissions.test.ts:180-221,815,3217` (asserts pane does not contain `fx.sh/feedback`) |
| E2E runner/sandbox/slack | fake API | `tests/e2e/runner.test.ts`, `sandbox-provider.test.ts`, `slack-install.test.ts`, `fixtures/fake-vercel-api.ts` |
| Eval | live runner | `tests/evals/live-vercel-runner.ts` |
| CI publish | blob storage | `.github/workflows/release.yml:403,419`; `dev-release.yml:212,243,326`; `cdn-backfill.yml:75,155` |
| CI env | `VERCEL_OIDC_TOKEN` blanked | `ci.yml:312,390,1189,…`; `macos.yml:70,94,143,247`; `tla-configured-provider.yml:36`; `tla-mcp-call.yml:40` |

No build target is Vercel-specific. `build.zig` needs no target removal; the edit
set is `unit_test_files.zig`, `fuzz_targets.zig`, `check_boundaries.py`, and
`cli_shape_registry.json` (if any `FX_*` variable is removed or renamed).

---

## 5. Vercel-ish things safe to keep

| Item | Why safe |
|---|---|
| `src/gateway/vercel_protocol.zig`, `src/gateway/vercel_model_policy.zig` | Imported by the configured chat path (`chat_completions.zig:12-13,37`; `responses_permission_reviewer.zig:96`; `host_stream_provider.zig:79-81`). Pure message/reasoning policy; no host. Rename, don't delete |
| `src/core/shared/gateway_error_format.zig:102-103,526-527` | Parses a remote 403 body but imports `token_pass.zig` (`:4`). Keep the parser, cut that import or inline a generic hint |
| `src/gateway/client.zig` primitives | Shared by the configured transport; only `:278`, `:962`, `:2628` are Vercel |
| `src/core/shared/gateway_base_url.zig` | Generic loopback override |
| `src/core/mcp_host/slack.zig`, `src/mcp/auth/*` | MCP preset/client is provider-neutral; fx.sh appears only in comments (`mcp/auth/oauth.zig:33,470`, `client.zig:35-36`) |
| `src/core/shared/text_utils.zig:2843` | `VERCEL_OIDC_TOKEN` redaction is a security feature |
| `src/core/mcp_host/config.zig:474-486` | Refuses Vercel env names inside MCP config; security feature |
| `src/usage/codex.zig`, `grok.zig`, `view.zig`, `cache.zig`, `policy.zig` | Provider-neutral usage plumbing |
| `src/acp/*` non-token-pass parts, `src/wasm/*`, `src/napi/*` | Only A1/A2/A3 imports are Vercel; the rest is generic |
| `src/core/agent/runtime/telemetry.zig` | Local metrics; no upload |
| Test fixtures with `https://fx.sh` in render snapshots (`ui/render_engine/transcript_blocks.zig:4221,6727`; `ui/footer/question_ui.zig:1150-1264`; `ui/render_engine/assistant_wrap.zig:1429`) | Plain link text in render tests; replace when the brand changes, not a runtime destination |
| `src/core/workspace/context_contract.zig:549,815-884` | `fx.shared_model_context.v1` is a local format name, not a host |

---

## 6. Counts

Counted over the 93 inventory units in section 1 (grouped rows count once; the
token-pass fanout in section 2 is an edit list, not new units).

| Disposition | Count | Units |
|---|---|---|
| DELETE | 14 | A2, A3, A13, A14, A17, B1–B5, D1, D2, F3, J9 |
| REPLACE | 44 | A1, A6, A7, B6–B17, C1, C3–C6, C8, D3–D5, E1–E6, F1, F2, G1, G2, G8, G9, H1, J2–J8 |
| KEEP | 35 | A4, A5, A8–A12, A15, A16, A18–A27, C2, C7, F4–F6, G3–G7, G10, H2, H3, I1, I2, J1 |
| **Total** | **93** | |

Raw fanout already measured, for sizing the work:

- `vercel`/`Vercel`: 136 files, 1272 hits.
- `token-pass`/`token_pass`: 38 files, 895 hits (34 `.zig` files mention it).
- `AI_GATEWAY`: 70 files.
- `fx.sh`: 27 files, 79 hits in `src/*.zig`.

---

## 7. Ten riskiest deletions, ranked by blast radius

1. **`src/builtins/gateway.zig` (A1, REPLACE not delete).** The import at
   `main.zig:102` feeds 47 `builtin_gateway.*` references there (e.g. `:237,649,
   886,924,2701`), plus `builtins/providers.zig:2`, ACP, WASM, NAPI, tooling, CLI.
   Deleting it freezes the whole provider path. Replace the bundle, then remove
   the entry.
2. **`src/core/runner/` framework + `runner/vercel/` (D1, D2).** 28 files, a
   hidden subcommand (`runner_main.zig:21`), shell policy (`tools/shell/shell.zig`),
   `/sandbox` (`app_commands.zig:215-260`), TLA (`tests/tla/runner|sandbox`), and
   E2E. The largest single cut; do it in one wave with the shell-policy field.
3. **Token Pass (B1–B17).** 34 files, 895 hits. Compile breaks are spread across
   `main.zig`, ACP, CLI, session, and UI; the 403 parser in
   `gateway_error_format.zig` must survive to keep generic error handling.
4. **`provider_catalog.entries[0]` (A6).** `slug_choices` and `provider_names`
   are comptime over `entries.len` (`:59-70`); tests assert `vercel|google|codex|grok`
   and "Vercel first" (`:130-139`). Removing the entry without editing those
   arrays is a compile error, not a runtime one. `(inference)` the `.gateway`
   `ProviderId` is also matched by `find`/`label` in settings and usage.
5. **`src/core/auth/login_flow.zig` (C1).** Shared by Vercel, ChatGPT, Grok, and
   Google. A "delete Vercel login" edit that removes the file breaks Codex/Grok/
   Google sign-in. Only the `teams_endpoint` (`:36`) and issuer branches are
   separable.
6. **`src/core/auth/credentials.zig` (C6).** One keychain/credential module for
   all providers (`:8-11,47-85`). Deleting only `vercel_oidc_token` /
   `ai_gateway_api_key` is safe; deleting the file is not.
7. **`src/core/upgrade/auto_upgrade.zig` + `upgrade_helpers.zig` (E1, E2).**
   Self-replacement (`:110`), 30-min poll (`:11`), and the release pipeline all
   assume `releases.fx.sh`. A wrong edit can leave a binary that overwrites itself
   with the wrong artifact or a UI that promises updates it cannot fetch.
8. **`src/core/app/usage_host.zig` + `src/usage/usage.zig` (G1, G8).** Four
   services in one enum (`:25-34`); dropping `gateway`/`vercel_api` touches
   `/usage`, the session menu, and the report builder (`report.zig:204,220`).
9. **`scripts/check_boundaries.py` (J4).** An import-boundary gate, not runtime.
   A stale allow-list entry for `runner/vercel/test_server.zig` fails CI after the
   delete; over-broadening it silently permits forbidden imports.
10. **`tests/tla/*` + `tests/e2e/*` (J7, J8).** Not shipped, but they are the
    only proof the strip did not change behavior. `tui-resume.test.ts` alone has
    eight `FX_TEST_UPGRADE_BASE_URL` sites; `tui-slash-menu.test.ts` asserts Vercel
    and Token Pass copy. Removing the features without editing these turns CI red.

---

## Open questions

1. `(inference)` Does removing `provider_catalog.entries[0]` break
   `slug_choices`/`provider_names` only at compile time, or do downstream
   `@intFromEnum(.gateway)`/`label(.gateway)` switches also fail? `find` uses
   `unreachable` (`provider_catalog.zig:100-104`), so a stale `.gateway` tag is a
   panic, not a compile error, unless every switch is edited.
2. Exact count of `src/unit_test_files.zig` imports to drop for D1/D2/B1–B5
   (the file groups runner imports at `:430-453` and token pass at `:137,246-249`;
   a mechanical count is needed before the delete).
3. Whether `FX_GATEWAY_CHAT_URL` should be removed or repurposed as the Junket
   proxy override. Currently it accepts any URL (`builtins/gateway.zig:53,132`);
   keeping it is an SSRF-ish foot-gun after the fork unless loopback-restricted
   like `FX_GATEWAY_BASE_URL`.
4. Whether Slack stays as a product surface. If yes, F3 becomes REPLACE (origin
   only); if no, F3+F4 and `tests/e2e/slack-install.test.ts` all go.
