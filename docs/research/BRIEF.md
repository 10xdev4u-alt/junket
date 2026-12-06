# Junket research brief (shared context for all analysts)

**Project.** Junket is a Linux-first, Zig-only coding-agent harness forked from
`vercel-labs/fx` (Apache-2.0), pointed at a metered third-party model proxy.
The proxy issues a short-lived credential bundle, not a static API key:

```
{ baseUrl, apiKey, clientIp, maxToolRounds, milqAccessTokenExpiresAt }
```

The client posts to `{baseUrl}/chat/completions` (OpenAI Chat Completions).

**Hard constraints for this research pass**

- `/tmp/fx` is **read-only**: no edits, no builds, no `zig build`, no git writes.
- Write only under `/tmp/junket/research/`.
- No network calls to the real model proxy; no live probing.
- Every factual claim cites `path:line` under `/tmp/fx`. Mark inference `(inference)`.
- Do not propose a second process, a loopback proxy, Node, Python, Electron, or Rust
  for anything in the shipped path. The harness is Zig.
- The GUI is **out of scope** for this pass. It is a later phase, inspired by
  `justrach/codegraff` (AGPL-3.0 modified — inspiration only, no code).

**Established facts (already verified; do not re-litigate, build on them)**

| Fact | Evidence |
|---|---|
| fx HEAD `21f7415`, Apache-2.0, `minimum_zig_version = "0.17.1"`, 1013 `.zig` files (~1.26M LOC) | `build.zig.zon:28` |
| Non-Zig surface is only the optional SDK: `sdk/*.js`, `sdk/scripts/*.mjs`, one `.py` ABI check — none needed by a native harness | `sdk/` |
| Custom provider schema: `protocol` ∈ {openai-chat-completions, openai-responses, anthropic-messages}; `auth` = none \| bearer(env) \| command(argv); `base_url` must be https unless localhost | `src/core/config/configured_provider.zig:56-79`, `:578-602`, `:916-919` |
| Request URL is built only from the static `definition.base_url` | `src/gateway/configured_transport.zig:251`, `:183-186` |
| Command auth helper already returns `{token, expires_at (epoch s), headers{}}` | `src/core/auth/command_helper.zig:43-58`, `:77-101` |
| Command auth already has a process-wide lease, generation, 60 s expiry margin, single-flight, and 401-triggered renewal | `src/core/auth/command_auth.zig:16-40`, `src/gateway/configured_transport.zig:198-209` |
| `supports_tool_use` defaults to **false** when unset — a wrong metadata default silently removes tools | `src/gateway/chat_completions.zig:231` |
| The UI render engine emits a `FrameSurface{ cells: []FrameCell, style, hyperlinks }`, i.e. a cell grid, not terminal writes — a native backend can repaint it later | `src/ui/render_engine/frame_surface.zig:17-120` |
| No PostHog/Sentry/Segment analytics exists in the Zig core; `telemetry.zig` is local metrics | grep inventory (prior pass) |

**Known Vercel couplings** (expand, do not assume complete):
`gateway/client.zig:278` default host · `usage/usage.zig:26-29` usage services ·
`auth/credentials.zig:67,1959` + `auth/auth_runtime.zig:7514` login ·
`upgrade/upgrade_helpers.zig:86` `releases.fx.sh` · `core/runner/vercel/*` ·
`gateway/vercel_*.zig` · `ui/render_engine/transcript_blocks.zig:4130` token-pass ·
`builtins/commands.zig:951` `/feedback`.

**Output style.** Terse. Tables. File:line → action. A "what breaks" list.
An "open questions" list. Your file is the deliverable; your final chat message
is at most 20 lines summarising it.
