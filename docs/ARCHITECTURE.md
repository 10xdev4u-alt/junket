# Junket — architecture

Junket is a Linux-first, Zig-only coding-agent harness forked from
`vercel-labs/fx` (Apache-2.0, HEAD `21f7415`). It keeps fx's agent kernel and
point it at a metered model provider that issues **short-lived** credentials
instead of a static key. It removes every Vercel-operated surface, ships no
analytics, and stays a single native binary.

GUI is a later phase (see `ROADMAP.md`). Until then the fork ships junket's TUI,
CLI, and ACP server unchanged.

## 1. Shape

```
┌─────────────────────── one native binary: junket ───────────────────────┐
│                                                                         │
│  TUI  ·  CLI (ask/status/sessions)  ·  ACP server (stdio)               │
│                    │                                                    │
│             agent kernel (forked from fx, unchanged)                       │
│             turn loop · tools · compaction · recovery · sessions        │
│                    │                                                    │
│          configured transport (Zig, HTTP + SSE)                         │
│                    │                                                    │
│         credential lease  ──spawn──►  junket auth print                 │
│         (token, base_url, expiry, generation)     │                     │
│                                                   ▼                     │
│                                    provider prepare / credential file   │
└───────────────────────────────────────────────────┬─────────────────────┘
                                                    │ HTTPS
                                                    ▼
                              {baseUrl}/chat/completions   (OpenAI-compatible)
```

One process for the agent, one short-lived helper process per credential
refresh (minutes apart). No daemon, no loopback port, no second runtime.

## 2. The three seams

### 2.1 Credential seam — the only real code change

Junket already supports `"auth": {"type": "command", "command": [...]}`: it runs a
helper, decodes `{token, expires_at, headers}`, caches it process-wide with a
generation, refreshes 60 s before expiry, and renews on a 401 replay
(`src/core/auth/command_helper.zig:43-58`, `src/core/auth/command_auth.zig:16-40`,
`src/gateway/configured_transport.zig:198-209`).

A dynamic `base_url` is carried already: the helper output's optional
`base_url` is validated (https unless loopback), held in the lease per
generation beside the token, and wiped when replaced
(`src/core/auth/command_auth.zig:26-41`). Both request-URL sites read
`lease.base_url orelse definition.base_url`
(`src/gateway/configured_transport.zig:200`, `:443`), and a 401 replay re-runs
the helper, so it picks up both a new token and a new base.

`junket auth print` is the reference helper: a hidden subcommand of the same
binary that emits that JSON. It has pluggable sources (`file`, `exec`, later
`http`), so provider-specific login stays outside the agent core. This is what
absorbs the unknown prepare contract: the core only ever sees a JSON bundle.

The flag surface is `junket auth print --source file --path <file>` or
`junket auth print --source exec -- <command> [args...]`. The `file` source
refuses a bundle that group or other users can read; the `exec` source runs
without a shell under the same 16 KiB output cap and 30 s deadline as any
helper. `http` is not selectable until the provider's prepare contract is
sanctioned (D-07).

Exact loci, tests, and failure modes: see `research/V2-credential-patch.md`.

### 2.2 Provider seam — configuration, not code

`~/.junket/settings.json` names a custom connection
(`src/core/config/configured_provider.zig:56-79`, `:504-566`):

```json
{
  "provider": "junket",
  "models": { "junket": "<model-id>" },
  "providers": {
    "junket": {
      "protocol": "openai-chat-completions",
      "base_url": "https://placeholder.invalid/v1",
      "auth": { "type": "command", "command": ["junket", "auth", "print"] },
      "model_defaults": { "supports_tool_use": true }
    }
  }
}
```

`base_url` stays because the schema requires it; the lease overrides it per
request. `supports_tool_use` must be set explicitly — unset means **false**
(`src/gateway/chat_completions.zig:231`), which would silently disable tools.

`fetch_models` is off by default, so Junket never probes a server on its own
(`configured_provider.zig:170`). The model picker is a later nicety.

### 2.3 Render seam — why the GUI is feasible later

The UI does not write terminal escape codes directly. It builds a
`FrameSurface{ rows, cols, cells: []FrameCell, hyperlinks, styles }`
(`src/ui/render_engine/frame_surface.zig:17-120`) and a backend diffs/paints it.
A native Zig GUI can consume the same surface and draw glyphs from a font
atlas, reusing the entire chat transcript, tool-card, markdown, table, and diff
presentation. It does not need a second UI framework's layout system, and it
does not need JS.

## 3. What stays, what goes

| Area | Disposition |
|---|---|
| Agent kernel: turn loop, tools, compaction, recovery, sessions, subagents | **Keep** — this is the product |
| TUI, CLI, ACP server | **Keep** — the working UI until the GUI phase |
| HTTP/SSE transport (`src/gateway/client.zig`) | **Keep** — it is the shared transport, not the Vercel gateway; `configured_transport.zig` imports it for `openBoundedPost`/failure classification |
| Custom-provider path | **Keep** + one patch (§2.1) |
| Vercel OIDC / `junket login` / AI Gateway default | **Remove** (see V1 for every locus) |
| Usage dashboards (`ai-gateway.vercel.sh`, `api.vercel.com`) | **Remove** |
| Vercel Sandbox runner (`src/core/runner/vercel/*`) | **Removed** — a placed command now needs a configured third-party provider; the local placement is unchanged |
| `vercel_model_policy` / `vercel_protocol` / `vercel_failure_diagnostics` | **Delete** with the gateway route |
| Token Pass | **Removed** |
| `github.com/10xdev4u-alt/junket` links / `/feedback` | **Remove** |
| Update CDN `releases.github.com/10xdev4u-alt/junket` | **Removed** — no self-update; the binary comes from a build |
| `sdk/*.js` (Node/WASM SDK, xterm terminal) | **Delete from the fork** — not needed by a native harness |
| Hedged: other fx-owned providers (codex, grok, google) | **Defer** — strip reachability first, prune later if desired |

Correction to the earlier draft: do **not** delete all of `gateway/client.zig`.
Its name says gateway, but it is the HTTP/SSE engine the custom provider uses.
Only the Vercel default host and the v4 gateway protocol route go.

## 4. Privacy model

Outbound by design, and nothing else:

1. `junket auth print` → the provider's prepare endpoint (only if the configured
   source is `http`), or a local credential file read (no network).
2. the model request → `{baseUrl}/chat/completions`.

No analytics, no crash upload, no update check, no usage reporting, no
remote config. That is enforced by gates, not intentions: a telemetry grep gate,
a no-Vercel grep gate, and an `strace -f -e trace=connect` egress test
(`research/V3-build-gates.md`).

What leaves the machine is the prompt, tool results, and images the model needs.
The UI should say that in one sentence.

## 5. Deliberate non-goals

- No cloud sandbox, no hosted sessions, no team billing.
- No plugin marketplace; junket's mod/hook model stays as-is (documented trust
  caveats: hooks and MCP servers run unsandboxed as the user).
- No Electron, Tauri, Rust, or JS in the shipped path.
- No telemetry SDK, ever — not even "anonymous".
- No attestation bypass. If the provider requires device attestation, Junket
  stops and asks for a sanctioned path.

## 6. Known unknowns that shape the plan

| Unknown | Why it matters | Fallback |
|---|---|---|
| Provider's prepare path and auth | The `http` credential source cannot be written yet | Ship `file`/`exec` sources; user supplies the bundle |
| Whether the proxy accepts OpenAI `tools`/`tool_calls` verbatim | The whole agent loop depends on it | `maxToolRounds` in the bundle implies yes; verify with one request |
| Whether the proxy requires app attestation | Could block a third-party client entirely | Sanctioned path or stop |
| Model ids and context windows | Wrong values break compaction and tool use | `model_defaults` + explicit settings |
| Toolchain | junket pins Zig **0.17.1**; this machine has 0.17.0 | Install 0.17.1 before Phase 0 |
