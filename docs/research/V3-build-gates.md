# V3 build gates — Junket fork of fx

All paths are under `/tmp/fx` unless absolute. `path:line` is the citation.
Inference is marked `(inference)`. Nothing here was built: `/tmp/fx` stayed
read-only per `BRIEF.md:15`.

Measured on this machine:

```
$ zig version
0.17.0
$ command -v zig
/usr/bin/zig
```

The repo declares `0.17.1` (`build.zig.zon:28`), so `0.17.0` is below the
supported toolchain. `CONTRIBUTING.md:17` confirms `0.17.0` still builds fx
without a warning, but CI tests only `0.17.1` and the PGSO pipeline stops on any
other version. Pin `0.17.1`; do not treat a local `0.17.0` pass as a gate.

---

## 1. Build surface

`zig build` compiles one executable and installs it as `zig-out/bin/fx`.

| Item | Fact | Cite |
|---|---|---|
| Root source | `src/main.zig` | `build.zig:90` |
| Artifact | `fx`, libc linked, stack check/protector off | `build.zig:87-106` |
| Default install | `b.installArtifact(exe)` | `build.zig:112` |
| Output | `zig-out/bin/fx` | `build.zig:112`, `scripts/smoke-binary.sh:7` |
| Package deps | none: `.dependencies = .{}` | `build.zig.zon:34` |
| Package paths | `build.zig`, `build.zig.zon`, `LICENSE`, `src`, `THIRD_PARTY_NOTICES.md` | `build.zig.zon:44-50` |
| Build-time generated data | cold blobs, incl. Vercel `bring_back_script.txt` | `build_cold_blobs.zig:33` |
| Build-time corpus read | `tests/fuzz/targets.json` + `tests/fuzz/corpus/<target>/` | `build.zig:750`, `:788-820` |
| Git metadata | `git rev-parse`; falls back to `"unknown"` | `build.zig:626-642` |
| Google secret | option, env, or `.google-oauth-client-secret`; missing is `""` | `build.zig:717-732` |
| Default optimize | `standardOptimizeOption` | `build.zig:21` |
| CI optimize | `ReleaseSafe` | `.github/workflows/ci.yml:116`, `:405` |

Because `.dependencies` is empty (`build.zig.zon:34`), the only network step in
a clean build is installing Zig. `zig build --fetch` is unnecessary
(`build.zig.zon:35-37`).

### Steps that matter for gating

| Step | What it does | Cite |
|---|---|---|
| `zig build` | installs `fx` only | `build.zig:112` |
| `zig build test` | `run_exe_tests`, session-manager tests, hook tests, hook-surface tests, `fuzz_seed`, flight-recorder-lab tests, UI-activity bench tests, approval-review bench tests | `build.zig:200-205`, `:283`, `:359`, `:413-420` |
| `zig build test-fx` | only `run_exe_tests` | `build.zig:197-198` |
| `zig build install-test` | installs the PGSO test executable, does not run it | `build.zig:145-151` |
| `zig build fuzz` | replays fuzz targets; `--fuzz=N` searches | `build.zig:207-230` |
| `zig build pgso-ir` | LLVM bitcode for PGO/PGSO | `build.zig:422-431` |
| `zig build libfx-napi` | Node-API addon; needs Node headers | `build.zig:592-609`, `:615-620` |
| `zig build fx-core-wasm` | WASI surface, only with `-Dwasm-surface=core` | `build.zig:233-235`, `:515-529` |

`libfx-napi` and the wasm surfaces are opt-in: they are called only when
`napi_surface != .none` / `wasm_surface != .none` (`build.zig:233-238`), so the
default install does not need Node or a wasm target.

CI proves the widest set. It regenerates the test aggregator before every shard,
then runs `test` on shard 0 and `test-fx` on the rest
(`.github/workflows/ci.yml:106-116`). It also installs `zsh`, `bash`, `tmux`
before tests (`ci.yml:91-97`).

`test-fx` needs a fresh install because tests launch `zig-out/bin/fx` and one
test walks `src/` (`build.zig:131-136`). `zig build test` also depends on
install through `run_exe_tests` (`build.zig:131`).

---

## 2. Toolchain gate

`README.md:119` says Zig `0.17.1`. CI pins it in two jobs
(`.github/workflows/ci.yml:75-77`, `:136-138`) and bench pins it too
(`.github/workflows/bench.yml:51-53`). `CONTRIBUTING.md:17` records that
`0.17.0` builds but is not the tested version and breaks PGSO.

Install and pin:

```bash
set -euo pipefail
ver=0.17.1
prefix=/opt/zig-$ver
mkdir -p "$prefix"
# Archive name is the current Zig naming scheme (inference); check the index if 404.
curl -fL "https://ziglang.org/download/$ver/zig-x86_64-linux-$ver.tar.xz" \
  | tar -xJ --strip-components=1 -C "$prefix"
export PATH="$prefix:$PATH"
zig version            # must print 0.17.1
```

Gate evidence: `zig version`, `zig env`, and the tarball checksum recorded in the
Phase 0 log. Do not proceed on `0.17.0`.

---

## 3. Baseline build and test commands

Run from the fork root with `0.17.1` on `PATH`.

```bash
set -euo pipefail

# Fastest signal: build the shipped artifact.
zig build
test -x zig-out/bin/fx
./zig-out/bin/fx --version

# CI smoke: version, help, status --json, all with clean stderr.
scripts/smoke-binary.sh zig-out/bin/fx

# The gate that must pass before merge (CI parity; slower).
python3 -m scripts.unit_test_shards imports > src/unit_test_files.zig
zig build test -Doptimize=ReleaseSafe

# Release-shaped binary, baseline CPU (other machines run it).
zig build -Doptimize=ReleaseSafe -Dcpu=baseline
```

Expected pass:

- `zig build` exits 0 and leaves an executable `zig-out/bin/fx`
  (`build.zig:112`).
- `scripts/smoke-binary.sh` prints `fx --version: ok`, `fx help: ok`,
  `fx status --json: ok` and no stderr (`scripts/smoke-binary.sh:33-35`).
- `zig build test` exits 0. Do not accept a compile-only pass: the step runs
  the test executables (`build.zig:200-205`).
- `src/unit_test_files.zig` is unchanged after regeneration. If it changes,
  commit it; `check` fails when it names a missing file or omits a test file
  (`scripts/unit_test_shards.py:11-18`, `:337-361`).

Optional deeper gates, not required to call V3 buildable:

```bash
zig build test -Dsanitize-thread=true        # ThreadSanitizer
zig build test-session-manager
zig build fuzz -Dfuzz-target=vercel_stream  # only while the target exists
```

Fast loop while deleting: `zig build test-fx`. It skips the session manager and
fuzz seed (`build.zig:197-198`).

---

## 4. Vercel deletion impact

The Vercel surface is **84 files**: 19 under `src/core/runner/vercel/`, 3
`src/gateway/vercel_*.zig`, 5 under `sdk/`, 2 test drivers, and 55 fuzz corpus
files. Count from `find . -path '*vercel*' -type f` on this checkout.

Code coupling is not one folder. It spans the runner, gateway, auth, usage,
upgrade, commands, UI, build script, generated test lists, boundary script, TLA
models, and e2e fixtures.

| Surface | Files / lines | Coupled to | What breaks if deleted naively |
|---|---|---|---|
| Remote runner | `src/core/runner/vercel/*` (19 files), incl. `bring_back_script.txt` and `testdata/*` | `src/core/runner/setup_host.zig:10,26`; `src/core/runner/setup.zig:8`; `src/core/runner/runner_main.zig:12,1231`; `src/core/runner/runner.zig:125` | `runner.zig` and `setup_host` fail to compile; test imports fail |
| Runner facade | `src/core/runner/runner.zig` | imported by `src/tools/shell/shell.zig:43`, `src/core/tooling/tool_runtime.zig:39`, `tool_dispatch.zig:7`, `tool_admission.zig:35`, `src/core/execution/router.zig:10`, `local_executor.zig:8`, `managed_execution.zig:13`, `src/core/app/app_commands.zig:31`, `src/main.zig:67` | shell/tool placement loses its policy type; cannot just `rm` the folder |
| Remote setup | `src/core/runner/setup_host.zig`, `setup.zig`, `runner_main.zig`, `remote_slot.zig`, `consent.zig`, `config_write.zig`, `sha256.zig` | `policy.zig:11-21`, `launch.zig:9`, `runner.zig:98-116` | `runner.zig` exports `RemoteHost`, `RemoteCall`, `ensureRemote`; `shell.zig:1841-1851` calls them |
| Build blob | `build_cold_blobs.zig:33` | `src/core/shared/cold_blob.zig:106-109`; `runner_main.zig:79,128` | configure reads the `.txt`; generated `cold_blobs.bring_back_*` symbols disappear |
| Generated tests | `src/unit_test_files.zig:430-441`, `:442-453`, `:702-704` | generated by `python3 -m scripts.unit_test_shards imports` | every test build imports deleted files |
| Fuzz | `src/fuzz_targets.zig:121-122`, `:137-145`; `tests/fuzz/targets.json:164-172`; `tests/fuzz/corpus/vercel_*` (55 files) | `build.zig:207-230`, `:788-820` | `fuzz_targets` imports deleted tests; unregistered corpus folders fail configure |
| Boundary check | `scripts/check_boundaries.py:250` names `src/core/runner/vercel/test_server.zig` | `thread-start` rule | check exits 2 when the file is gone |
| Gateway “vercel” helpers | `vercel_protocol.zig`, `vercel_model_policy.zig`, `vercel_failure_diagnostics.zig` | `chat_completions.zig:12-13`, `responses_permission_reviewer.zig:7`, `host_stream_provider.zig:6-8`, `xai_grok.zig:18`, `openai_codex.zig:14`, `google_gemini.zig:18`, `main.zig:107` | these are generic protocol/model/diagnostic helpers; deleting them breaks every configured-provider path |
| Gateway default | `src/gateway/client.zig:278` `https://ai-gateway.vercel.sh`; Vercel headers at `:281-283` | configured and built-in transports | generic HTTP client must stay; only the default host/headers go |
| Usage | `src/usage/usage.zig:24-33`; `src/core/app/usage_host.zig:25,170,178`; `/usage` at `src/builtins/commands.zig:937`; `/credits` at `:955` | `app_commands.zig:1038` opens the dashboard | commands and timer paths reference the hosts |
| Auth | `src/core/auth/credentials.zig:67,296,1853`; `auth_runtime.zig:7514`; `provider_catalog.zig:21` | `fx login`, `/login`, provider picker | removing Vercel OIDC leaves dangling provider enum and UI rows |
| Update | `src/core/upgrade/upgrade_helpers.zig:86` `https://releases.fx.sh`; `main.zig:1141` | `FX_AUTO_UPGRADE` at `main.zig:968` | auto-upgrade still runs unless disabled or removed |
| Feedback | `src/core/feedback/runtime.zig:3`; `app_commands.zig:521-536`; `/feedback` at `commands.zig:951` | browser opener | string remains in binary and UI |
| Token Pass | `src/ui/render_engine/transcript_blocks.zig:4130` | rendered notice | `fx.sh/token-pass` remains in binary |
| `/sandbox` | `commands.zig:964`; dispatch `main.zig:4559,4713` | `policy.subcommand`, `runBuiltin` | removing files first leaves the subcommand calling missing code |
| TLA / e2e | `tests/tla/runner/*`, `tests/tla/usage/*`, `tests/tla/auth/*`; `tests/e2e/*vercel*`, `usage-fakes.ts`, `tui-startup.test.ts:1124-1197` | e2e runs in CI (`ci.yml:1512-1791`); the three TLA sets are local models | stale models/tests fail locally; e2e fails in CI even when the Zig build passes |

The three `src/gateway/vercel_*` files are **not** Vercel-only:
`vercel_protocol.zig` is imported as `review_messages` by chat completions
(`chat_completions.zig:12`) and responses review
(`responses_permission_reviewer.zig:7`); `vercel_model_policy.zig` is imported by
Grok, Codex, Gemini, and the host stream provider (`host_stream_provider.zig:6-8`,
`xai_grok.zig:18`, `openai_codex.zig:14`, `google_gemini.zig:18`). Rename them;
do not delete them.

The generic gateway client is also required: `configured_transport.zig:10`
imports `client.zig`, and `chat_completions.zig:19` does too. Only
`default_gateway_base_url` and the `x-vercel-*` headers are Vercel-specific
(`client.zig:278-283`).

---

## 5. Safe deletion order

The rule: **make remote unreachable → remove its tests/build inputs → replace
the policy seam → delete files → rename generic helpers → remove outbound
surfaces.** Each numbered step ends in a state where `zig build` and
`zig build test-fx` compile.

### D0 — Freeze the baseline

```bash
git status --short
git rev-parse HEAD
zig build -Doptimize=ReleaseSafe
zig build test -Doptimize=ReleaseSafe
```

Record pass/fail, wall time, and `sha256sum zig-out/bin/fx`. If the baseline is
red, stop. Do not attribute later failures to deletion.

### D1 — Make remote unreachable (no file deletion)

1. Drop the built-in runner dispatch: `main.zig:4559` and `main.zig:4713`.
2. Drop `/sandbox` from the command registry: `commands.zig:964`, `:1097`.
3. Leave `experimental.sandbox_execution` default off; do not add a new path to
   it.

`zig build` still compiles; `fx` can no longer start a remote runner from the
CLI or slash menu.

### D2 — Remove test and build references

1. Remove runner/Vercel imports from `src/unit_test_files.zig:430-441`,
   `:442-453`, `:702-704`.
2. Remove Vercel fuzz imports from `src/fuzz_targets.zig:121-122`, `:137-145`.
3. Remove the nine Vercel targets from `tests/fuzz/targets.json:164-172` and
   delete `tests/fuzz/corpus/vercel_*`.
4. Remove `scripts/check_boundaries.py:250`.

Do **not** run `unit_test_shards imports` yet; it would re-add the files. At this
point `zig build test-fx` must still compile because the import lines are gone.

### D3 — Replace the policy seam

This is the only wide refactor; land it atomically with D4.

- `src/tools/shell/shell.zig:1841-1851`: replace `remoteCall`/`ensureRemote` with
  a local refusal or local execution. There is no remote path after D1.
- `src/core/runner/runner.zig:98-116`: remove `setup_host` and the remote
  exports (`RemoteHost`, `RemoteCall`, `ensureRemote`, login/refusal texts).
  Keep `policy.load`, `decide`, `launch.invocation`, and the types imported by
  `tool_admission.zig` and `router.zig`.
- `src/core/runner/policy.zig:11-21`: drop `consent`, `remote_slot`,
  `runner_main`, `sha256`, `setup_host`, `vercel`. Keep `Policy`, `load`,
  `loadForProcess`, `decide`, `Refusal`, `Placed`, `PlaceError`, `repoKey`.
- `src/core/runner/launch.zig:9,100`: replace `runner_main.contract_version`
  with a local constant.
- Keep `decide.zig` for local admission; it imports only config, environment,
  and wildcard (`decide.zig:5-9`).

Green gate: `zig build test-fx` passes with all Vercel files still on disk but no
longer imported by the production facade.

### D4 — Delete the remote runner

Delete, in this order:

1. `src/core/runner/vercel/` (19 files).
2. `setup_host.zig`, `setup.zig`, `runner_main.zig`, `remote_slot.zig`,
   `consent.zig`, `config_write.zig`, `sha256.zig`, `flags.zig` if unreferenced.
3. Trim `policy.zig`, `launch.zig`, `runner.zig` test blocks.
4. `build_cold_blobs.zig:33`: remove the `bring_back` emission.
5. `src/core/shared/cold_blob.zig:106-109,148-151,178`: remove the `bring_back`
   blob and its tests.
6. `src/main.zig`: remove the now-dead `runBuiltin` import/dispatch.

Then regenerate and verify:

```bash
python3 -m scripts.unit_test_shards imports > src/unit_test_files.zig
zig fmt src/
git diff --exit-code src/unit_test_files.zig  # only the intended lines
zig build test-fx
```

If step 4 lands before step 5, the generated `cold_blobs` module loses symbols
that `cold_blob.zig` still references, so compile fails.

### D5 — Rename generic gateway helpers

Rename in one commit, update imports in the same commit:

| Old | New | Import sites to update |
|---|---|---|
| `src/gateway/vercel_protocol.zig` | `src/gateway/review_messages.zig` | `chat_completions.zig:12`, `responses_permission_reviewer.zig:7`, `host_stream_provider.zig:6`, `vercel_failure_diagnostics.zig:2` |
| `src/gateway/vercel_model_policy.zig` | `src/gateway/model_policy.zig` | `main.zig:107`, `xai_grok.zig:18`, `openai_codex.zig:14`, `host_*.zig`, `google_gemini.zig:18` |
| `src/gateway/vercel_failure_diagnostics.zig` | `src/gateway/failure_diagnostics.zig` | `host_stream_provider.zig:8`, `main.zig:6611` |

Then remove the Vercel default host and headers from `client.zig:278-283`, and
repoint `web_search_runtime.zig:43` (`https://ai-gateway.vercel.sh/v4/ai/language-model`)
at the fork proxy or set it empty so `web_search` reports unavailable.

`zig build test-fx` must pass after each rename.

### D6 — Remove the remaining outbound surfaces

Delete or repoint, one surface per commit:

1. `/usage` + `/credits`: `usage/usage.zig`, `usage_host.zig`,
   `commands.zig:937,955`, `app_commands.zig:1038`.
2. Vercel login: `provider_catalog.zig:21`, `credentials.zig:67,296,1853`,
   `auth_runtime.zig:7514`, picker rows in `tui-startup.test.ts:1124-1197`.
3. Update: `upgrade_helpers.zig:86`; either repoint `cdn_base` to the fork or
   delete `core/upgrade/*` and `main.zig:1141`.
4. Feedback: `feedback/runtime.zig:3`, `app_commands.zig:521-536`,
   `commands.zig:951`.
5. Token Pass notice: `transcript_blocks.zig:4130`.
6. Slack: `slack/install.zig:82-83`, `mcp_host/slack.zig:12` (only if Slack is
   out of product scope).

After D6, run the privacy gate and the egress gate below. Delete or rewrite
`tests/tla/runner`, `tests/tla/usage`, `tests/tla/auth`, and the Vercel e2e
files in the same wave. The TLA sets are not wired into CI, but they model
removed code; e2e does run in CI (`.github/workflows/ci.yml:1512-1791`).

---

## 6. Egress audit (`strace`)

### What it proves

Every outbound `connect(2)` made by `fx` and its threads/children goes to
loopback or an allowlisted host. It does not prove TLS SNI or HTTP `Host`; a
connection to an allowlisted IP on any port passes. Pair it with the privacy
`strings` gate for the host names compiled into the binary.

fx funnels HTTP through `std.http.Client` with its own proxy wrapper
(`src/core/shared/net_proxy.zig:1-15`) and its own TCP connect
(`src/core/shared/net_connect.zig:1-25`). `-f` is mandatory because fx starts
threads and child processes.

### `scripts/egress-audit.sh` (test-only; never in the shipped path)

Requires `strace`, `python3`, `getent`. The Python stub is a test fixture only;
it is not part of `fx`.

```bash
#!/usr/bin/env bash
# Test-only egress gate. Fails when fx connects anywhere but loopback or the
# allowlist. Usage:
#   ALLOW=.gate/egress-allowlist.txt scripts/egress-audit.sh
#   scripts/egress-audit.sh --self-test
set -euo pipefail

FX=${FX:-./zig-out/bin/fx}
PORT=${PORT:-18080}
OUT=${OUT:-.gate/egress}
ALLOW=${ALLOW:-.gate/egress-allowlist.txt}
WORK=$(mktemp -d)
STUB_PID=
cleanup() { [ -n "$STUB_PID" ] && kill "$STUB_PID" 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT

mkdir -p "$OUT" "$WORK/home/.fx"
: > "$OUT/allow.ip"

if [ -f "$ALLOW" ]; then
  while IFS= read -r host; do
    [ -z "$host" ] && continue
    case "$host" in \#*) continue ;; esac
    getent ahosts "$host" 2>/dev/null | awk '{print $1}' >> "$OUT/allow.ip" || true
    getent ahostsv6 "$host" 2>/dev/null | awk '{print $1}' >> "$OUT/allow.ip" || true
  done < "$ALLOW"
fi
# System resolver: DNS itself is not product egress, but it must be named.
if [ -r /etc/resolv.conf ]; then
  awk '/^nameserver/ {print $2}' /etc/resolv.conf >> "$OUT/allow.ip" || true
fi
sort -u -o "$OUT/allow.ip" "$OUT/allow.ip"

parse_trace() { # $1 = trace file; prints violating addresses
  grep -E 'connect\(.*(AF_INET|AF_INET6)' "$1" 2>/dev/null \
    | grep -oE 'sin_addr=inet_addr\("[^"]+"\)|sin6_addr=inet_pton\(AF_INET6, "[^"]+"\)' \
    | sed -E 's/.*"([^"]+)".*/\1/' \
    | grep -vE '^(127\.|::1$|::ffff:127\.|0\.0\.0\.0$|::$)' \
    | grep -vxF -f "$OUT/allow.ip" || true
}

if [ "${1:-}" = "--self-test" ]; then
  # TEST-NET-1: routed nowhere, but connect(2) is still attempted and traced.
  strace -f -qq -e trace=connect -o "$OUT/selftest.connect" \
    python3 -c 'import socket; s=socket.socket(); s.settimeout(1); s.connect(("192.0.2.1", 9))' || true
  if [ -z "$(parse_trace "$OUT/selftest.connect")" ]; then
    echo "egress-audit self-test: FAIL (parser missed 192.0.2.1)" >&2
    exit 1
  fi
  echo "egress-audit self-test: ok"
  exit 0
fi

# 1. Commands that must make no connections at all.
for name in version help; do
  strace -f -qq -e trace=connect -o "$OUT/$name.connect" \
    env -i PATH=/usr/bin:/bin HOME="$WORK/home" TERM=dumb \
      FX_AUTO_UPGRADE=0 FX_DISABLE_KEYCHAIN=1 FX_NO_OPEN_BROWSER=1 \
      "$FX" --"$name" >"$OUT/$name.stdout" 2>"$OUT/$name.stderr" || true
done

# 2. One model turn, pointed only at the loopback stub.
cat > "$WORK/home/.fx/settings.json" <<JSON
{
  "providers": {
    "audit": {
      "protocol": "openai-chat-completions",
      "base_url": "http://127.0.0.1:$PORT/v1",
      "auth": { "type": "none" },
      "model_metadata": { "audit-model": {} }
    }
  },
  "provider": "audit",
  "models": { "audit": "audit-model" }
}
JSON

STUB_MARK="$WORK/stub.saw-post" python3 - "$PORT" <<'PY' &
import http.server, os, sys
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path.endswith("/models"):
            body = b'{"data":[{"id":"audit-model","object":"model"}]}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers(); self.wfile.write(body)
        else:
            self.send_error(404)
    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0")); self.rfile.read(n)
        open(os.environ["STUB_MARK"], "w").write("1")
        chunks = [
          'data: {"id":"a","object":"chat.completion.chunk","created":1,"model":"audit-model","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n',
          'data: {"id":"a","object":"chat.completion.chunk","created":1,"model":"audit-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for c in chunks:
            self.wfile.write(c.encode()); self.wfile.flush()
http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
STUB_PID=$!
for _ in $(seq 1 50); do
  python3 - "$PORT" <<'PY' && break
import socket, sys
s = socket.socket(); s.settimeout(0.1)
try: s.connect(("127.0.0.1", int(sys.argv[1])))
except OSError: sys.exit(1)
PY
  sleep 0.1
done

strace -f -qq -e trace=connect -o "$OUT/ask.connect" \
  env -i PATH=/usr/bin:/bin HOME="$WORK/home" TERM=dumb \
    FX_AUTO_UPGRADE=0 FX_DISABLE_KEYCHAIN=1 FX_NO_OPEN_BROWSER=1 \
    "$FX" ask --provider audit --model audit-model "reply with ok" \
    >"$OUT/ask.stdout" 2>"$OUT/ask.stderr" || true

if [ ! -f "$WORK/stub.saw-post" ]; then
  echo "egress-audit: FAIL (workload never reached the loopback stub)" >&2
  cat "$OUT/ask.stderr" >&2
  exit 2
fi

# 3. Verdict.
violations=$(cat "$OUT"/*.connect | parse_trace /dev/stdin)
if [ -n "$violations" ]; then
  echo "egress-audit: FAIL (non-allowlisted destinations):" >&2
  cat "$OUT"/*.connect | grep -E 'connect\(.*(AF_INET|AF_INET6)' >&2
  exit 1
fi

printf 'egress-audit: ok (all connects loopback/allowlisted; %s traced)\n' \
  "$(cat "$OUT"/*.connect | grep -c 'connect(' || true)"
```

Notes for the reviewer:

- `env -i` drops `http_proxy`/`https_proxy`, so a proxy env var cannot hide the
  destination (`net_proxy.zig:1-15`). If the operator needs a proxy, add its
  host to `ALLOW` and re-run.
- `FX_AUTO_UPGRADE=0` is honored at startup (`main.zig:968-972`,
  `env_settings.zig:48-50`).
- `FX_NO_OPEN_BROWSER=1` prevents browser opens (`login_flow.zig:2158`).
- The loopback `base_url` is allowed because configured providers require https
  except localhost (`configured_provider.zig:916-919`; `BRIEF.md:30`).
- The stub answers `GET /v1/models` in case catalog fetch runs; set
  `"fetch_models": false` in the provider if the proxy has no catalog.
- A pass with the stub never reached is a **failure**, not a pass. The script
  checks `stub.saw-post`.

### Expected output

Pass:

```
egress-audit: ok (all connects loopback/allowlisted; 3 traced)
```

Fail:

```
egress-audit: FAIL (non-allowlisted destinations):
4242 connect(7, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("76.76.21.21")}, 16) = 0
```

Self-test must pass first:

```
$ scripts/egress-audit.sh --self-test
egress-audit self-test: ok
```

If `strace` is unavailable or ptrace is blocked, the gate is **unproven**; do not
mark it passed.

---

## 7. Outbound connection inventory

Every host the shipped binary can reach, and how to stop it. “Switch” means the
supported user-facing control; “delete” means Phase 1 removes the code.

| # | Host | Trigger | Cite | Switch / action |
|---|---|---|---|---|
| 1 | `ai-gateway.vercel.sh` | default gateway base, chat, `/v1/models`, warmup, `web_search` default | `client.zig:278`, `:832`; `main.zig:921-925`; `web_search_runtime.zig:43` | select a configured provider; `FX_GATEWAY_BASE_URL` accepts only loopback (`gateway_base_url.zig:49-68`, `:87`); delete default host in Phase 1 |
| 2 | `api.vercel.com` | usage report, remote runner API | `usage_host.zig:25`; `runner/vercel/transport.zig:13` | do not open `/usage`; delete runner; delete usage in Phase 1 |
| 3 | `vercel.com` | device login / OAuth token | `auth_runtime.zig:7514`; `credentials.zig:1853` | do not run `fx login`; use configured provider `auth` (`configured_provider.zig:56-79`); delete Vercel login |
| 4 | `releases.fx.sh` | auto-upgrade / `fx upgrade` | `upgrade_helpers.zig:86`; `main.zig:1141` | `FX_AUTO_UPGRADE=0` (`main.zig:968`); delete or repoint `cdn_base` |
| 5 | `chatgpt.com` | Codex model endpoint + usage | `openai_codex.zig:21`; `usage_host.zig:170` | do not select ChatGPT; do not open usage; delete provider |
| 6 | `cli-chat-proxy.grok.com` | Grok endpoint + usage | `xai_grok.zig:21`; `usage_host.zig:178` | do not select Grok; delete provider |
| 7 | `auth.openai.com` | ChatGPT OAuth token/revoke | `chatgpt_oauth.zig:26-28` | do not run ChatGPT login; delete provider |
| 8 | `accounts.google.com`, `oauth2.googleapis.com` | Google OAuth authorize/token | `google_oauth.zig:32-34` | do not run Google login; delete provider |
| 9 | `generativelanguage.googleapis.com` | Gemini API | `google_gemini.zig:22` | do not select Gemini; delete provider |
| 10 | `auth.x.ai`, `accounts.x.ai` | xAI OAuth | `grok_oauth.zig:24-27`; `browser_callback.zig:890` | do not run Grok login; delete provider |
| 11 | `fx.sh` | `/feedback`, Token Pass notice | `feedback/runtime.zig:3`; `transcript_blocks.zig:4130` | do not run `/feedback`; delete both strings |
| 12 | `slack.com` | Slack install OAuth | `slack/install.zig:82-83` | do not run `/slack`; delete integration |
| 13 | `mcp.slack.com` | Slack MCP server | `mcp_host/slack.zig:12` | do not add Slack MCP; delete preset |
| 14 | configured MCP server URLs | MCP tool call | user config | ship no MCP config; `/mcp remove` |
| 15 | `web_fetch` target | `web_fetch` tool | `tools/web/fetch.zig:48-70` | place tool out of the toolbox or deny it (`tool_placement.web_search` analogue); keep allowlist policy |
| 16 | `web_search` gateway URL | `web_search` tool | `tool_runtime.zig:406`; `web_search_runtime.zig:43` | `tool_placement.web_search=toolbox` off / no backend; requires gateway selection |
| 17 | system DNS resolver | any hostname connect | `net_connect.zig:1-25` | unavoidable for hostnames; use IP literals or `/etc/hosts` in the audit; gate allowlists resolver IPs |
| 18 | configured provider `base_url` | every model turn | `configured_transport.zig:251`; `BRIEF.md:31` | this is the one intended egress; allowlist only this host in Phase 1 |

Test-only overrides (compiled in, loopback-only):

- `FX_TEST_GATEWAY_CHAT_URL`, `FX_TEST_GATEWAY_MODELS_URL`,
  `FX_TEST_GATEWAY_CREDITS_URL` (`client.zig:275-277`).
- `selectE2eGatewayUrl` refuses anything that is not loopback HTTP
  (`client.zig:3905-3908`; `gateway_base_url.zig:49-68`).

There is no PostHog/Sentry/Segment/Amplitude/Datadog egress. Host-pattern
search over `src/*.zig` returns zero; the `datadog`/`sentry` words are MCP test
fixtures in `capability_retrieval.zig:529-634`, not hosts. Local telemetry is
`src/core/agent/runtime/telemetry.zig` (no network in it); the `telemetry` name
does not imply collection.

---

## 8. Privacy grep + `strings` gate

### `scripts/privacy-gate.sh` (test-only)

```bash
#!/usr/bin/env bash
# Test-only. Fails when product analytics or removed Vercel/fx.sh hosts survive
# in source or in the shipped binary. Usage:
#   scripts/privacy-gate.sh [repo-root] [binary]
set -euo pipefail

ROOT=${1:-.}
BIN=${2:-zig-out/bin/fx}
ALLOW=${PRIVACY_ALLOW:-}   # optional extended-regex allowlist for binary hits
fail=0

report() { # $1=label, $2=hits
  local label=$1 hits=$2
  if [ -n "$hits" ]; then
    printf '\n[%s]\n%s\n' "$label" "$hits" >&2
    fail=1
  fi
}

# 1. Analytics hosts (host patterns only; avoids "segment"/"entry" false positives).
hits=$(grep -rniE 'posthog\.com|sentry\.io|segment\.(io|com)|amplitude\.com|mixpanel\.com|datadoghq\.com|google-analytics\.com|googletagmanager\.com|clarity\.ms' \
  "$ROOT/src" --include='*.zig' 2>/dev/null || true)
report "analytics hosts in src" "$hits"

# 2. Removed product hosts and the Vercel word in source.
hits=$(grep -rniE 'vercel|releases\.fx\.sh|ai-gateway\.vercel\.sh|api\.vercel\.com|chatgpt\.com|cli-chat-proxy\.grok\.com|auth\.openai\.com|auth\.x\.ai|slack\.com|mcp\.slack\.com|fx\.sh' \
  "$ROOT/src" --include='*.zig' 2>/dev/null || true)
report "removed hosts in src" "$hits"

# 3. Hosts compiled into the binary.
if [ -x "$BIN" ] || [ -f "$BIN" ]; then
  hits=$(strings -a "$BIN" \
    | grep -iE 'posthog|sentry|segment\.io|amplitude|mixpanel|datadoghq|google-analytics|googletagmanager|vercel|releases\.fx\.sh|chatgpt\.com|cli-chat-proxy\.grok\.com|auth\.openai\.com|auth\.x\.ai|slack\.com|fx\.sh' \
    | sort -u || true)
  if [ -n "$ALLOW" ]; then
    hits=$(printf '%s\n' "$hits" | grep -vE "$ALLOW" || true)
  fi
  report "removed hosts/analytics in $BIN" "$hits"
else
  echo "privacy-gate: binary not found: $BIN" >&2
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  echo "privacy-gate: FAIL" >&2
  exit 1
fi
echo "privacy-gate: ok"
```

Pass criteria:

- `privacy-gate: ok`.
- Zero hits for `vercel`, `fx.sh`, and the OAuth/model hosts in `src/`.
- Zero hits in `strings zig-out/bin/fx` for the same list.
- The binary may still contain `fx` itself, `127.0.0.1`, and the one proxy host.
  Put only that host in `PRIVACY_ALLOW`, never `vercel|fx\.sh`.

Why host patterns and not bare words: `datadog` and `sentry` appear in MCP
tool-name fixtures (`capability_retrieval.zig:529-634`) and `segment` appears in
`appendSegment`/`seedCachedDaysEntry`; a bare-word gate would fail on unrelated
code. The host list is the real invariant.

Run order: `privacy-gate.sh` after `zig build`; `strings` needs the artifact.

---

## 9. Phase 0 reviewer checklist (baseline / design)

- [ ] `/tmp/fx` untouched: no `zig build`, no cache writes, no git writes
      (`BRIEF.md:15`).
- [ ] Toolchain is `0.17.1`, not the machine's `0.17.0`
      (`build.zig.zon:28`; `README.md:119`; `CONTRIBUTING.md:17`; `ci.yml:77`).
- [ ] Baseline `zig build -Doptimize=ReleaseSafe` passes; artifact exists
      (`build.zig:112`).
- [ ] Baseline `zig build test -Doptimize=ReleaseSafe` passes, not just compiles
      (`build.zig:200-205`).
- [ ] `src/unit_test_files.zig` regenerates clean: `git diff --exit-code`
      (`ci.yml:106`; `unit_test_shards.py:11-18`).
- [ ] Zero dependencies confirmed: `build.zig.zon:34`; no network needed after
      Zig install.
- [ ] Egress inventory reviewed; the only allowed host is the metered proxy
      (`configured_transport.zig:251`; `BRIEF.md:31`).
- [ ] Egress gate self-test passes (`--self-test`), then a **red** control
      (non-allowlisted destination) is detected.
- [ ] Privacy gate baseline recorded; expected pre-deletion failures are listed,
      not waived.
- [ ] Deletion order reviewed: D1–D6, with D3+D4 as one atomic change.
- [ ] Build-time Vercel couplings identified: cold blob
      (`build_cold_blobs.zig:33`), generated tests (`unit_test_files.zig:442-453`),
      fuzz (`fuzz_targets.zig:137-145`), boundary (`check_boundaries.py:250`).

## 10. Phase 1 reviewer checklist (post-deletion / merge)

- [ ] `zig fmt --check src/` passes (`CONTRIBUTING.md:75-81`).
- [ ] `python3 -m scripts.unit_test_shards check <N>` passes
      (`unit_test_shards.py:30-32`).
- [ ] `python3 -B -m scripts.check_boundaries thread-start` and the other rules
      listed in `scripts/check_boundaries.py:296` pass.
- [ ] `zig build -Doptimize=ReleaseSafe -Dcpu=baseline` passes
      (`ci.yml:405`).
- [ ] `scripts/smoke-binary.sh zig-out/bin/fx` passes
      (`scripts/smoke-binary.sh:33-35`).
- [ ] `zig build test -Doptimize=ReleaseSafe` passes (`ci.yml:116`).
- [ ] `scripts/egress-audit.sh` passes; the stub was reached; no non-allowlisted
      connect; `strace` log archived.
- [ ] `scripts/privacy-gate.sh` passes; no `vercel`, `fx.sh`, or analytics hosts
      in `src/` or `strings zig-out/bin/fx`.
- [ ] `fx ask` works against the metered proxy with the credential bundle; no
      Vercel login, no update check, no `/usage` call.
- [ ] TLA `runner`, `usage`, `auth` specs are deleted or rewritten; they are
      local models, not CI jobs, so run them explicitly before deleting.
- [ ] e2e passes in CI after Vercel fixtures are removed
      (`ci.yml:1512-1791`; `tests/e2e/ci-run-files.sh`).
- [ ] e2e fixtures asserting Vercel rows/login text are deleted or rewritten
      (`tests/e2e/tui-startup.test.ts:1124-1197`; `usage-fakes.ts:71`).
- [ ] Docs no longer tell users to run `fx login vercel` or `/feedback`
      (`README.md:112-130`; `CONTRIBUTING.md:20-35`).
- [ ] One commit per D-gate; D3+D4 squashed; reviewable diff, no drive-by
      changes.

---

## 11. Open questions

1. Does Junket ship updates at all? If not, delete `core/upgrade/*` instead of
   repointing `releases.fx.sh` (`upgrade_helpers.zig:86`).
2. Does the metered proxy expose `/v1/models`? If not, set `"fetch_models": false`
   in the provider and remove the catalog path (`client.zig:832`).
3. Does the proxy need `stream_options` and tool use? `supports_tool_use`
   defaults false (`chat_completions.zig:231`; `BRIEF.md:34`).
4. Is `/usage` replaced by a proxy-specific meter, or removed?
5. Are Slack/MCP integrations in scope? If not, delete the presets
   (`slack/install.zig:82-83`; `mcp_host/slack.zig:12`).
6. Does the fork keep the `gateway` provider as a fallback, or only the
   configured provider? If only configured, `client.zig:278` and warmup
   (`main.zig:921-925`) can go.
