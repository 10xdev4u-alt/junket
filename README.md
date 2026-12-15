# Junket

A coding agent for your terminal: one native binary, written in Zig, that talks
to the model provider you choose and nothing else.

Junket is a fork of [fx](https://github.com/vercel-labs/fx), pinned at upstream
commit `21f7415` and licensed under Apache-2.0. It keeps the hard part — a fast
Zig agent harness with tools, subagents, MCP, ACP, and an embeddable core — and
replaces the name, the profile, and the provider model. [NOTICE](NOTICE) records
the fork point and the upstream copyright.

## Install

The release carries a Linux x86_64 binary and one checksum file:

```sh
gh release download v0.2.0 --repo 10xdev4u-alt/junket -p 'junket-*'
sha256sum -c junket-0.2.0-x86_64-linux.sha256
chmod +x junket
./junket --version
```

`junket` is the binary; the tarball carries it with `LICENSE`, `NOTICE`, and
`CHANGELOG.md`. Both files are covered by the checksum. The binary targets
baseline x86_64 and glibc 2.17, so it runs on any x86_64 Linux.

To build from source instead:

```
zig build            # Zig 0.17.1
./zig-out/bin/junket
```

## What changed from upstream

This release is the rename and the first half of the strip, not a finished
product. The differences you can see today:

| Surface | Upstream | Junket |
|---|---|---|
| Binary | `fx` | `junket` |
| Profile | `~/.fx` | `~/.junket` |
| Environment | `FX_*` | `JUNKET_*` |
| Project config | `.fx.json` | `.junket.json` |
| Terminal store | `fx-process-v1` | `junket-process-v1` |
| Rex resume | `resume.trust.fx`, `fx.lua` | `resume.trust.junket`, `junket.lua` |

The old profile is moved to the new name by `rename(2)` on first run, so a saved
login, settings, sessions, and history survive the upgrade. `JUNKET_HOME`
overrides the location and skips the move. `docs/DECISIONS.md` D-19 lists every
other token: what was renamed, and which ones deliberately were not because
another program owns a copy (the ACP `_meta.fx` namespace, `extern "fx"` host
symbols, `libfx_*`, OAuth wire values, and the reserved `fx` theme).

The built-in Vercel AI Gateway provider is gone from the provider catalog and
from the startup default. With one configured connection, startup chooses it;
with none, onboarding runs; with several, Junket asks instead of guessing
(D-18). The `gateway` provider name survives only as the host-managed route
that saved credentials can name; a person cannot parse or select it (D-20).

## Status: v0.2.0, honest

What is not done, and where it is tracked:

| Area | Today | Tracked |
|---|---|---|
| Metered provider | command auth can carry a rotating `base_url` with the token, but no real metered endpoint has exercised it | #2, #12, #4 |
| Vercel surfaces | removed: no sign-in, team picker, usage dashboard, or remote runner; a saved session can still renew through its own issuer (D-25) | done (#3, #15, #57) |
| End-to-end suite | the Bun and tmux suite runs in CI, one matrix job per file; every top-level suite file is either in the matrix or named with the reason it cannot run on a configured connection | #83 |
| GUI | deferred; the render surface is the seam | #5 |

## Privacy

There is no telemetry: no analytics SDK, no usage ping, no crash upload, no
"anonymous" counters. That is a code property, not a promise in a policy: the
only outbound calls are the model request and the features a person starts
themselves — a provider sign-in, an MCP server, a skill install, a configured
sandbox run, or a GitHub publish. `docs/research/V1-network-calls.md` is the
destination table this project measures against.

## Develop

Zig 0.17.1, no other runtime:

```
zig fmt src/
zig build test
```

The full suite is large; CI runs it in three shards plus a build gate on Linux.
`docs/DEVELOPMENT.md` has the short version, and [AGENTS.md](AGENTS.md) is the
architecture document: which module owns which behavior, how permissions and
reviews work, and the rules a change has to satisfy. [CONTRIBUTING.md](CONTRIBUTING.md)
describes how a change lands here.

The end-to-end tests under `tests/e2e/` use Bun and tmux. They are not part of
the Linux workflow yet (#40): CI does not install Bun or tmux for this job, and
it does not pass the suite a built binary. Run them by hand after `zig build`:

```
cd tests/e2e
bun install
bun test
```

`bun test cli.test.ts`, `bun test tui-*.test.ts`, and the other file names in
that directory run one group. The tests look for the binary at `zig-out/bin/junket`
and drive it through tmux, so a headless machine needs tmux on `PATH`. The TLA+
models under `tests/tla/` use Java and a pinned `tla2tools.jar`;
`tests/tla/README.md` says how to run one.

## License and attribution

Apache-2.0, the same as upstream. Junket is not affiliated with, endorsed by, or
supported by Vercel. The names "Vercel", "fx", and "Vercel AI Gateway" are
trademarks of their owners and are used only to identify the origin of this
work.
