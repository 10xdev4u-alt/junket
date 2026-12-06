# V2 — Credential seam: dynamic `base_url` from the command helper

Scope: the smallest Zig-native patch that lets `auth.type = "command"` return a
per-generation `{token, base_url, expires_at, headers}` bundle, refreshed
in-process through the existing lease. No second process, no loopback proxy, no
settings-schema change.

All paths relative to `/tmp/fx` (read-only). Claims marked `(inference)` are
design reasoning, not observed code.

---

## 0. Verdict

The seam already exists; only the value is missing. `command_auth.token()`
returns a `Lease` copied under `mutex` from per-connection held state
(`src/core/auth/command_auth.zig:138-161`, `:467-478`), and
`configured_transport.send` builds the URL from `definition` instead of that
lease (`src/gateway/configured_transport.zig:251`).

Five files change:

| # | File | Why |
|---|---|---|
| 1 | `src/core/config/configured_provider.zig` | make `validate_url` public with a narrow error set; add one URL join helper |
| 2 | `src/core/auth/command_helper.zig` | decode + validate + wipe an optional `base_url` |
| 3 | `src/core/auth/command_auth.zig` | hold `base_url` beside the token; copy it into the lease |
| 4 | `src/gateway/configured_transport.zig` | pass the lease's base URL into the two URL builders |
| 5 | tests / TLA (section 9) | |

`src/core/auth/command_token.zig` does **not** change: the state machine only
decides *when* a token is deliverable (`:64-66`, `:90-95`); the bundle's
contents are opaque to it. Keeping it untouched preserves the TLA mapping
(`ConfiguredAuth.tla:1-33`).

Estimate: ~90 added lines in shipped code, ~35 changed. (inference)

---

## 1. Exact changes

### 1.1 `src/core/config/configured_provider.zig`

**(a) `:883` — make the validator reusable, narrower.**

Today `fn validate_url(url) ParseError![]const u8` is private and declares a
21-member `ParseError` (`:28-53`) although it only ever returns three of them.
Smaller than a wrapper:

```zig
pub const BaseUrlError = error{ InvalidBaseUrl, InsecureBaseUrl, LimitExceeded };

pub fn validate_url(url: []const u8) BaseUrlError![]const u8 {   // :883
    // body unchanged
}
```

Widening at the one internal call site (`:518`, inside `parse_definition` →
`ParseError`) is automatic; callers in tests (`:1007`, `:1015-1017`, `:1038`,
`:1270-1271`) still compile. No second copy of the rule.

**(b) after `:196` — one join helper, so static and dynamic bases cannot drift.**

```zig
/// The only place a configured request URL is built: `base` is either the
/// settings' base_url or the one this request's credential printed.
pub fn join_url(alloc: Allocator, base: []const u8, path: []const u8) Allocator.Error![]u8 {
    return std.mem.concat(alloc, u8, &.{ base, path });
}
```

`chat_url` / `request_url` / `models_url` (`:184-196`) delegate to it:
```zig
pub fn request_url(self: Definition, alloc: Allocator) Allocator.Error![]u8 {
    return join_url(alloc, self.base_url, self.protocol.request_path());
}
```

**Do not** add a `base_url` field to `Definition`. `Definition` is borrowed,
immutable, shared across ACP sessions (`src/acp/server.zig:4176`), and hashed
into `binding_identity` (`:226-245`). A rotating URL written there would be an
unsynchronised cross-session write and would change session-resume identity on
every refresh (section 3).

### 1.2 `src/core/auth/command_helper.zig`

`:27-37` — `Output` owns the optional URL like the token:

```zig
pub const Output = struct {
    token: []u8,
    base_url: ?[]u8,          // owned; validated, one trailing slash removed
    expires_at_s: ?i64,
    headers: []Header,

    pub fn deinit(self: *Output, alloc: std.mem.Allocator) void {
        secret.zeroAndFree(alloc, self.token);
        if (self.base_url) |url| secret.zeroAndFree(alloc, url);
        freeHeaders(alloc, self.headers);
        alloc.free(self.headers);
    }
};
```

`:39` — `DecodeError` gains `BadBaseUrl`.

`:42-59` — decode it between token and expiry, with the same errdefer shape as
the token (`:54-58`):

```zig
const token = try decodeToken(alloc, fields);
errdefer secret.zeroAndFree(alloc, token);
const base_url = try decodeBaseUrl(alloc, fields);
errdefer if (base_url) |url| secret.zeroAndFree(alloc, url);
...
return .{ .token = token, .base_url = base_url, ... };
```

New function after `:66`:

```zig
fn decodeBaseUrl(alloc: std.mem.Allocator, fields: std.json.ObjectMap) DecodeError!?[]u8 {
    const value = fields.get("base_url") orelse return null;
    if (value != .string) return error.BadBaseUrl;
    // The borrow points into `wiping`'s arena, freed below, so copy now.
    const normalized = configured_provider.validate_url(value.string) catch return error.BadBaseUrl;
    return try alloc.dupe(u8, normalized);
}
```

Note the copy is of the **normalized** slice, not `value.string`: `validate_url`
strips one trailing slash by returning a prefix (`configured_provider.zig:933`),
so `dupe(value.string)` would keep the slash and produce `//chat/completions`.

Why zero the URL: the release-scan tests assert that no block of a decoded
helper reply survives (`:365-379`); treating the bundle uniformly keeps that
invariant and costs one `secureZero` of ≤2 KiB. (inference)

`:315-319` already proves unknown fields are ignored, so a helper may print the
rest of the proxy bundle (`apiKey`, `clientIp`, `maxToolRounds`) in the same
object; only `base_url` is read.

### 1.3 `src/core/auth/command_auth.zig`

`:26-39` — `Lease` carries the bundle:

```zig
pub const Lease = struct {
    token: []u8,
    /// Owned by the caller's allocator; null when the helper printed none.
    base_url: ?[]u8,
    gen: command_token.Gen,
    headers: []command_helper.Header,

    pub fn deinit(self: *Lease, alloc: std.mem.Allocator) void {
        secret.zeroAndFree(alloc, self.token);
        if (self.base_url) |url| secret.zeroAndFree(alloc, url);
        freeHeaders(alloc, self.headers);
        alloc.free(self.headers);
        self.* = undefined;
    }
};
```

`:49-74` — one more held field beside `held_token`:

```zig
/// Owned; c_allocator. Wiped when replaced or dropped, with its token.
held_base_url: ?[]u8 = null,
```

`:75-87` — replacement is one atomic step under `mutex`:

```zig
fn replaceHeld(self: *Entry, new_token: []u8, new_base_url: ?[]u8,
               new_expires_at_s: ?i64, new_headers: []command_helper.Header,
               gen: command_token.Gen) void {
    self.clearHeld();
    self.held_token = new_token;
    self.held_base_url = new_base_url;
    ...
}
```

`:89-102` — `clearHeld` frees it:

```zig
if (self.held_base_url) |old| {
    secret.zeroAndFree(alloc, old);
    self.held_base_url = null;
}
```

`:421-434` — the delivery branch, and the double-free guard:

```zig
entry.replaceHeld(output.token, output.base_url, output.expires_at_s, output.headers, gen);
output.token = &.{};
output.base_url = null;        // ownership moved; `defer result.deinit` still runs
output.headers = &.{};
```

`:467-478` — the lease copy:

```zig
const token_copy = try alloc.dupe(u8, held_token);
errdefer secret.zeroAndFree(alloc, token_copy);
const base_copy = if (entry.held_base_url) |held| try alloc.dupe(u8, held) else null;
errdefer if (base_copy) |url| secret.zeroAndFree(alloc, url);
const headers_copy = try dupeHeaders(alloc, held_headers);
return .{ .token = token_copy, .base_url = base_copy, .gen = gen, .headers = headers_copy };
```

No change to `refused` (`:165-180`) or `expireIfNeededLocked` (`:274-288`):
`clearHeld` is already called when the cached generation is dropped, and it now
takes the URL with it.

### 1.4 `src/gateway/configured_transport.zig`

`:189-208` — pass the effective base into the send path:

```zig
var lease = command_auth.token(alloc, commandConnection(definition), request.cancel_flag, request.deadline) catch |err| ...;
defer lease.deinit(alloc);
const base_url = lease.base_url orelse definition.base_url;
var headers = try Headers.resolve(alloc, definition, lease.headers);
defer headers.deinit(alloc);
var result = try postAndClassify(alloc, definition, base_url, request, lease.token, &headers, payload, consume);
```

`:216-227` and `:241-251` — one new `base_url: []const u8` parameter threaded
through `postAndClassify` into `post`, replacing the static read:

```zig
const url = try definitions.join_url(alloc, base_url, definition.protocol.request_path());
```

`:424-445` — the model-list path does the same; it already holds a lease (`:426`):

```zig
const base_url = lease.base_url orelse definition.base_url;
...
const result = try fetchModelsWithAuth(alloc, definition, base_url, cancel, deadline, bound_ms, authorization, headers.list, &status);
```

`:467-479` — `fetchModelsWithAuth` gains the parameter; both call sites pass
either the lease base (`:441`) or `definition.base_url` for `bearer`/`none`
(`:464`):

```zig
const url = try definitions.join_url(alloc, base_url, "/models");
```

`:255-256` (URI re-parse and scheme check) stays: a cheap second net, and it now
also protects the dynamic value.

---

## 2. Where `base_url` is validated

**At the helper-output boundary, in `command_helper.decode`** — not in the
transport, not in `command_auth`.

Rationale: `decode` is already the single point where all untrusted helper bytes
become typed values (token charset `:68-74`, expiry bounds `:76-81`, header names
`:111-117`). A URL that fails there becomes `error.BadBaseUrl` →
`.unreadable_output` (`:205-211`) → `ConfiguredCommandAuthFailed`
(`configured_transport.zig:196`) — the same failure shape as a bad token, no new
error enum, no new user-facing message.

`validate_url` is currently `fn` (private) at `:883`, so the smallest clean way
to re-expose it is the two-token change in 1.1(a): `pub`, plus the narrow
`BaseUrlError` it actually returns. Rejected alternatives:

| Option | Verdict |
|---|---|
| duplicate the scheme/host rule in `command_helper` | two rules drift; `:916-919` is subtle (localhost, `127.0.0.1`, `[::1]`, IDNA case) |
| `pub fn validate_helper_url` wrapper with a `catch`/`else` arm | 8 lines, unreachable arm, wider surface |
| validate only in `post` | rejects after a helper run and a header resolve; inconsistent with every other field |

The URL is *not* re-validated in `post` beyond the existing scheme check.

---

## 3. How the lease carries `base_url` across generations

Lifetime, all under `mutex` (`command_auth.zig:130`, `:145`):

| Moment | Code | URL action |
|---|---|---|
| helper decode | `command_helper.zig:42-59` | `alloc.dupe` of normalized URL; owned by `Output` |
| deliver | `command_auth.zig:423` | ownership moves to `Entry.held_base_url`; `Output.base_url = null` |
| replace (gen N+1) | `:82` (`clearHeld`) then `:85` | old URL zeroed and freed **before** the new one is stored |
| 401 | `:174` (`clearHeld`) | URL dropped with the token, so replay cannot send gen N's URL with gen N+1's token |
| expiry | `:282` via `expireIfNeededLocked` | token marked expired; next `need` starts a run; `replaceHeld` replaces both |
| copy out | `:467-478` | `alloc.dupe` into the caller-owned `Lease` |
| lease end | `Lease.deinit` | `secret.zeroAndFree` |
| `resetForTest` / `Entry.clear` | `:122-127`, `:544-551` | `clearHeld` frees both |
| `shutdown` | `:198-227` | does **not** clear held state (as today for `held_token`); process exit reclaims it. No change needed. |

Generations stay coherent because token, URL and headers are replaced in one
`replaceHeld` call, and a lease is copied in one `buildHeldLeaseLocked` call.
A waiter woken by `printed` takes the triple the connection holds at
`waitLocked`'s re-plan (`:361-385`), never a mix.

`gen` remains the only cross-generation identity; `base_url` is payload. This
matters for `ResendHasNewToken`-style reasoning in the TLA spec (section 9).

Deliberate non-change: `binding_identity` (`configured_provider.zig:226-245`)
still hashes the **static** `base_url`. A rotating proxy host must not rotate the
lease-table key, or every rotation would allocate a new `Entry` in the 32-slot
table (`command_auth.zig:131`, `:260-272`) and defeat single-flight. (inference)

---

## 4. URL construction sites

`grep '\.request_url(\|\.models_url(\|\.chat_url('` over `src/` finds three
call sites outside tests. Two of them are the configured transport and need the
lease; the third is libfx-only:

| Site | Builds | Action |
|---|---|---|
| `src/gateway/configured_transport.zig:251` | chat/completions, **all three protocols** (`openai-chat-completions`, `openai-responses`, `anthropic-messages`) via `Protocol.request_path()` (`configured_provider.zig:61-67`) | **switch** to `join_url(alloc, base_url, protocol.request_path())` |
| `src/gateway/configured_transport.zig:477` | `GET {base}/models` (`fetchModelIds`, `fetch_models: true`; reached from `src/gateway/chat_completions.zig:299` and `:391`) | **switch** to the lease base |
| `src/gateway/host_chat_completions.zig:87` | `chat_url` for libfx host-managed runtimes | unchanged — out of scope (section 7) |
| `src/core/config/configured_provider.zig:976,1057,1414,1417,1571` | tests | unchanged |

No other production URL construction exists for a configured connection:
`src/gateway/configured_responses.zig` only holds a test fixture at `:238`,
`client.zig` handles the Vercel gateway, and `xai_grok_models` /
`openai_codex_models` are separate providers.

`chat_completions.zig:205` is the only `transport.send` caller, so
Anthropic/Responses adapters inherit the change without touching their files.

---

## 5. The 401 replay path, proven

1. `post` returns a non-`ok` head; `send` sees `http_status == .unauthorized`
   (`configured_transport.zig:203-206`) and calls
   `command_auth.refused(identity, lease.gen)`.
2. `refused` → `command_token.refused` zeroes `state.cached` when it equals
   `sent` (`command_token.zig:90-95`), and `command_auth.zig:174` calls
   `entry.clearHeld()` — **token and URL both gone**.
3. `send` sets `result.failed.renews_credential_on_replay = true` (`:205`).
4. The agent reads it: `orchestrator.zig:11826-11827` computes
   `renews_on_replay`; `auth_transition.decideAuthReplay` returns
   `.refresh_and_replay` because `authentication_rejected`, `refreshable`,
   `delivery_safe`, `!already_replayed` (`auth_transition.zig:238-247`).
5. `orchestrator.zig:11837` short-circuits `renewed = renews_on_replay or …`
   (no out-of-process refresh for command auth) and immediately calls
   `streamMainCompletion` again with the same `model_request`
   (`:11850`) — a **new attempt**, no URL or token captured in the request.
   The compaction/title paths do the same in `text_completion.zig:573-598` and
   `:625-629` (`renews_on_replay` returns `true` without touching
   `self.api_key`).
6. That attempt re-enters `chat_completions.stream` (`:200-205`) →
   `transport.send` → `command_auth.token`. With `state.cached == 0`,
   `command_token.need` returns `start_and_wait`
   (`command_token.zig:46-50`), a fresh helper run prints
   `{token, base_url}`, `runTask` stores both under one generation, and
   `buildHeldLeaseLocked` copies both into the lease.
7. `post` joins the **new** base with the path (`:251`).

So one helper run after a 401 replaces both halves of the bundle, and the replay
is the only consumer. There is no code path that reuses the previous URL: the
lease is re-acquired from scratch, and the definition is never mutated.

`fetchModelIds` does not set `renews_credential_on_replay`; it calls `refused`
(`configured_transport.zig:442-444`) and returns `http_status`, so the next
catalog load starts a fresh run — same guarantee, one call later.

---

## 6. When the helper omits `base_url`

**Fall back to `definition.base_url`.** `lease.base_url == null` →
`definition.base_url` at `:202` and `:441`.

Reasons:

- Every existing helper in the wild and in tests prints only `{token}`; the
  change must be invisible to them (`command_helper.zig:296-302`,
  `configured_transport.zig:811-829`).
- `base_url` is a **required** settings field (`configured_provider.zig:515-519`,
  `check_fields:509`), so the fallback tier always exists and is always
  validated.
- It keeps the failure ordering sane: a helper that prints garbage still fails as
  `BadToken`/`BadBaseUrl`; a helper that prints nothing extra still works.

Do **not** add "base_url must come from the helper" this pass. It would need a
new schema field (rejected in section 8) and turns every existing helper into a
startup failure. If Junket later wants it, the one-line form is: after resolving
the lease, `if (definition.auth == .command and definition.require_helper_base_url and lease.base_url == null) return error.ConfiguredCommandAuthFailed;` — a settings flag plus a `check_fields` entry, a separate reviewed change.

The residual risk of silent fallback is a helper that *used* to print the URL and
stops (a script regression): the request then goes to the static host and fails
with the proxy's own error, not with a local one. Ranked as failure mode 2.

---

## 7. ACP / native vs libfx host-managed

**Confirmed: the ACP and native agent path uses `configured_transport`.**

| Link | Evidence |
|---|---|
| ACP provider set is the native set | `src/main.zig:2706` `var providers = builtin_providers.native;`; `src/acp/server.zig:4176` installs `startup.configured_providers.definitions` into `state.cfg.provider_set.definitions` |
| native configured bundle → `chat_completions.bundle` | `src/builtins/providers.zig:17-20` |
| `chat_completions.stream` → `transport.send` | `src/gateway/chat_completions.zig:20`, `:200-205` |
| ACP streams through `provider_set.select(...).agent_stream` | `src/acp/prompt.zig:299`, `src/acp/server.zig:882` |

`command_auth` is a process-global table (`src/core/auth/command_auth.zig:130-134`),
so ACP sessions share the same lease and the same refresh, including its
single-flight. That is desirable: two ACP sessions on one connection must not
run two helpers and see two edges. (inference)

**`src/gateway/host_chat_completions.zig` is out of scope.** It is built only for
libfx-style runtimes (`src/wasm_core_main.zig:52`, `src/napi_core_main.zig:54`),
it sends through a host transport with a host-added key (`:75-104`), and its
`Context.init` refuses any provider whose `auth != .none` or that sets
`fetch_models` (`:29-34`). `configured_transport.zig:22` already compiles
`command_auth` out under `build_options.libfx`, and `:190` returns
`ConfiguredCommandAuthUnavailable`. So a command-auth dynamic URL cannot exist in
that path, before or after this patch.

---

## 8. Caller-side migration

**No settings schema change.** `parse_auth` accepts exactly
`{"type","env","command"}` (`configured_provider.zig:578-599`) and the patch adds
no key. `check_fields` at `:509` is unchanged.

`~/.fx/settings.json` after the patch:

```json
{
  "providers": {
    "junket": {
      "protocol": "openai-chat-completions",
      "base_url": "https://proxy.example/v1",
      "auth": {
        "type": "command",
        "command": ["/home/me/.junket/bin/junket-cred"]
      },
      "fetch_models": true
    }
  }
}
```

Helper contract (stdout, one JSON object):

```json
{"token":"sk-short-…","base_url":"https://edge-17.proxy.example/v1","expires_at":1790000000}
```

- `base_url` optional; must be https, or http with `localhost` / `127.0.0.1` /
  `[::1]` (`configured_provider.zig:916-919`); ≤2048 bytes (`:14`, `:884`); no
  user, query, or fragment (`:889`).
- Unknown fields are ignored (`command_helper.zig:315-319`), so the proxy bundle
  can be printed verbatim. **But `maxToolRounds` is dropped** — the agent's
  tool-round cap is a different seam; this patch does not carry it (open
  question 2).
- One trailing slash is stripped by the validator, so `…/v1/` and `…/v1` both
  work (`:933`).

The static `base_url` keeps two jobs: required-field validation and the
fallback/placeholders tier. Document it as "fallback, not the live edge".

---

## 9. Tests

### `src/core/auth/command_helper.zig`

| Name | Asserts |
|---|---|
| `decode reads base_url beside its token` | `Output.base_url` = normalized, token unchanged |
| `decode strips one trailing slash from base_url` | `"https://h/v1/"` → `"https://h/v1"` |
| `decode refuses a base_url that is not https or loopback` | `http://h/v1`, `ftp://h`, `http://127.0.0.2` → `BadBaseUrl` |
| `decode refuses a base_url over the URL limit` | 2049 bytes → `BadBaseUrl` |
| `decode refuses a non-string or malformed base_url` | `5`, `""`, `"https://h/a b"`, `"https://u:p@h"` |
| `decode accepts the proxy bundle's other fields and keeps only base_url` | `apiKey`, `clientIp`, `maxToolRounds` ignored |
| `decoding a helper's base_url gives back no block that still holds it` | `ReleaseScan` needle inside the URL, as `:365-379` |

Extend the fuzz seed at `:606-614` with
`{"token":"t","base_url":"https://example.com/v1"}` and make
`expectWithinLimits` (`:244-253`) validate `output.base_url` with
`configured_provider.validate_url`.

### `src/core/auth/command_auth.zig`

| Name | Asserts |
|---|---|
| `a refreshed token carries the base_url printed with it` | run 1 `https://a/v1`, run 2 `https://b/v1`; lease 2 has `b` |
| `a helper that prints no base_url leaves the lease's base_url null` | `lease.base_url == null` |
| `refused drops the cached base_url with the token` | `refused(id, 1)` then `token()` → gen 2 URL, not gen 1 |
| `a helper that prints only a new token keeps its previous URL out of the lease` | gen 2 lease has null base (no leak of gen 1) |
| `token frees the base_url it copied when an allocation fails` | `checkAllAllocationFailures` over `token()` |

### `src/gateway/configured_transport.zig`

| Name | Asserts |
|---|---|
| `configured command auth sends to the base_url its helper printed` | server A is the settings base, server B the helper's; B sees `Bearer tok-1` and the payload |
| `configured command auth 401 replay sends to the new base_url and the new token` | helper prints `A`+tok-1, then `B`+tok-2; A answers 401, B answers 200; B's head has `Bearer tok-2` |
| `configured command auth falls back to the settings base_url when the helper prints none` | existing `:794-829` behaviour, named |
| `configured command auth fetchModelIds uses the helper's base_url` | second `CaptureServer` serves `/models`; `fetchModelIds` hits it |
| `configured command auth refuses a helper base_url that is not https` | `error.ConfiguredCommandAuthFailed`, no connection opened |

The replay test needs two `CaptureServer` instances (`:624-728` already supports
one per test); the helper script switches on its counter file (`:848`).

### TLA — `tests/tla/configured_provider/`

`ConfiguredAuth.tla` must model the bundle, not just the token:

| Change | Location | Purpose |
|---|---|---|
| `Tokens == [conn: Conns, gen: 1..MaxGen]` gains `url: 1..MaxGen`, set to the same generation in `HelperPrints` | `:51-52`, `:258-271` | the URL is printed by the same run |
| `Collect` copies `url` with `gen` | `:182-200` | waiters take the whole bundle |
| new bug `reuse_url` in `ASSUME Bug` | `:61-66` | a patch that keeps gen N's URL with gen N+1's token |
| new invariant `UrlFollowsToken == \A r \in Requests : used[r] # NoToken => used[r].url = used[r].gen` | near `:390` | catches a split replacement |
| new cfg `configured-auth-mutation-reuse-url.cfg` | directory | verdict `UrlFollowsToken` |
| `check.sh` verdict line | `check.sh` ConfiguredAuth block | registers the mutation |

`ConfiguredCatalog.tla` needs no change: it models *whose* token a request
carries (`TokenStaysWithItsConnection`), and the URL follows the token by
construction. `ConfiguredResume.tla` is unaffected because the resume binding
stays the settings' `base_url` (section 3).

---

## 10. Ranked failure modes

| # | Failure | Mechanism | Severity | Mitigation |
|---|---|---|---|---|
| 1 | **Stale URL cached outside the lease** | someone copies the effective URL into `Definition`, a provider bundle, or a session field at startup; requests keep hitting the old edge after rotation | high | keep the URL only in `Lease`; never add it to `Definition`; the join helper takes it as a parameter, so a static read has to pass `definition.base_url` explicitly |
| 2 | **Token/base_url mismatch across generations** | a future edit updates `held_token` and `held_base_url` in separate places, or `buildHeldLeaseLocked` copies one field from another generation; a woken waiter gets gen N URL with gen N+1 token | high | one `replaceHeld`, one `buildHeldLeaseLocked`; `reuse_url` TLA mutation + `UrlFollowsToken`; test "a helper that prints only a new token keeps its previous URL out of the lease" |
| 3 | **Helper output parsing** | `base_url` with a trailing slash produces `//chat/completions`; escapes/whitespace bypass a hand-rolled rule; duplicate `base_url` keys fail the whole decode (`duplicate_field_behavior = .@"error"`, `:46`); a 30 s/16 KiB helper still holds the lease | medium | validate then dupe the normalized slice; one validator; fuzz corpus; decode errors surface as `ConfiguredCommandAuthFailed`, not a crash |
| 4 | **Silent fallback masks a broken helper** | helper stops printing `base_url`; requests go to the static host and fail with the proxy's error | medium | document static base as fallback; optional strict flag later (section 6) |
| 5 | **Concurrency during rotation** | request R is mid-stream on edge A while R2's 401 rotates to edge B; R finishes on A or fails there | low | existing per-request `Lease` copy bounds the blast radius; no retry is added, same as today |
| 6 | **Model list from the old edge** | `provider_id` is `binding_identity` (`chat_completions.zig:53`), so the catalog cache does not notice a rotated URL and may serve the old edge's list until its TTL | low | accepted: the proxy's model list is stable across edges; note in docs |
| 7 | **A compromised helper points anywhere** | the helper already supplies the token; now it also supplies the host. Validation still allows only https/loopback (`:916-919`), but a hostile helper could target a loopback service | low | the helper runs as the user with the user's privileges, so this is not a new trust boundary; `fetch_models` and `base_url` are both user-enabled |
| 8 | **32-entry table exhaustion** | avoided by keeping the dynamic URL out of `binding_identity` | — | section 3 |

---

## 11. What breaks

| Change | Breaks |
|---|---|
| `validate_url` becomes `pub` with `BaseUrlError` | nothing; internal `try` widens to `ParseError`. Any downstream fork that matched on the old `ParseError` return type must widen. (inference) |
| `Output`, `Lease`, `Entry` gain a field | struct literals in tests that spell all fields: `command_auth.zig:467-478` is the only production literal; test literals use `.{ .token, .gen, .headers }`? grep shows none constructing `Lease` by hand outside the module. `command_helper.zig:296-362` construct `Output` only via `decode`. |
| `postAndClassify` / `post` / `fetchModelsWithAuth` gain a parameter | all call sites are inside `configured_transport.zig`; the test helper `sendTestCommandRequest:751-778` goes through `send`, unchanged |
| `replaceHeld` signature | three call sites: `:423` and the two tests at `:1047`, `:1183` |
| no settings change | existing `auth.command` helpers keep working; a mod-supplied connection also gains the feature for free (`working_dir` unchanged) |

---

## 12. Open questions

1. **`maxToolRounds` in the same bundle.** `decode` ignores it
   (`command_helper.zig:315-319`), so the agent round cap still comes from
   Junket's own settings. If the proxy bundle must drive it, that is a second
   seam (agent loop, not transport) and a separate patch.
2. **Does Junket need the strict mode** (fail if the helper omits `base_url`)?
   Only if the static fallback can point at a host that accepts the token, which
   a metered proxy should not.
3. **Should a rotated URL invalidate the model catalog cache?** Today it does
   not, by design (`provider_id` = static binding). Confirm the proxy serves one
   catalog across edges.
4. **`expires_at` in the proxy bundle** is named `milqAccessTokenExpiresAt` in
   the brief; the helper must translate it to epoch seconds for
   `decodeExpiry` (`command_helper.zig:76-81`). Worth stating in the helper's
   docs so a millisecond value is not rejected as `BadExpiry`.
5. **Windows/macOS** are out of scope for Junket, but `validate_url` is
   platform-neutral and `[::1]` handling (`:918`) is the only host rule; no
   change needed.
