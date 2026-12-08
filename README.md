# Junket

A coding agent that runs in your terminal, ships as one native binary, and speaks to your model provider and nothing else.

Junket is a fork of [fx](https://github.com/vercel-labs/fx), pinned at upstream commit `21f7415` and licensed under Apache-2.0. It keeps the part of fx that is hard to rebuild — a fast Zig agent harness with tools, subagents, MCP, and an embeddable core — and replaces what a metered-credit product needs: the credential layer, the CI, and eventually the name on the binary.

```
zig build            # needs Zig 0.17.1
./zig-out/bin/fx
```

## Status: pre-alpha, honest

Today Junket is fx plus three changes. Nothing here is finished, and the parts that are not finished are listed rather than implied.

| Area | Today | Target |
|---|---|---|
| Binary and profile | still `fx` and `~/.junket` | `junket` and `~/.junket` |
| Credential seam | a custom connection's sign-in helper may print a `base_url` that rotates with its token | a provider bundle that hands out a short-lived key for a short-lived host |
| CI | one Linux workflow: a changed-path job, a checks job, three unit-test shards, and a gate | same, with the rest of the gates rebuilt as they are needed |
| Network traffic | fx's own, mapped call by call in `docs/research/V1-network-calls.md` | the model request and nothing else |

The last row is the one that matters most and is the one furthest from done. There is no telemetry in this fork, but "no telemetry" is not the same as "no other traffic": the inherited program still has update checks and documentation links. The table of every outbound destination exists; deleting the rows that run without the user asking is the next deliverable. Claiming the promise before the deletions land would be the kind of thing this project exists to avoid.

## Why fork instead of patch

fx is already close to what this project wants: one static binary, a command layer fast enough that upstream budgets 2 ms for it, a permission system that reviews an action instead of interrogating you about each one, and a core other programs can embed. The gap is a provider shape it does not model: a metered plan where the base URL and the key are refreshed together. The upstream answer is a loopback proxy or a second process holding the credential. Junket's answer is one optional field on a lease that already has a generation, a refresh margin, single-flight refresh, and 401 renewal.

That change is small, which is the point. It is also the kind of change that needs a model rather than a test, because the bug it invites is a race between a rotating token and a cached host. `tests/tla/configured_provider/ConfiguredAuth.tla` checks it.

## Develop

Zig 0.17.1, no other runtime:

```
zig fmt src/
zig build
zig build test
```

The full suite takes about an hour on four cores, so CI runs it in three shards and this machine is for the change you are working on. `docs/DEVELOPMENT.md` has the short version.

The end-to-end tests under `tests/e2e/` use Bun and tmux, and the Linux workflow runs no end-to-end job, so a run of them is local evidence. The models under `tests/tla/` use Java and a pinned `tla2tools.jar`; CI runs the custom connection models when a change touches them, and `tests/tla/README.md` says how to run any of them by hand.

Read [AGENTS.md](AGENTS.md) before changing code. It is upstream's architecture document, and it is accurate about the code in `src/`, which is still upstream's: which module owns which behavior, how permissions and reviews work, and the rules a change has to satisfy. [CONTRIBUTING.md](CONTRIBUTING.md) describes how a change lands here, and [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) describes the local loop for a four core laptop.

## License and attribution

Apache-2.0, the same as upstream. [NOTICE](NOTICE) records the fork point and the upstream project. Junket's history starts with one import commit rather than a graft of upstream's, so that a review of this repository reviews this repository.
