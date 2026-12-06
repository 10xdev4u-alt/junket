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
| Binary and profile | still `fx` and `~/.fx` | `junket` and `~/.junket` |
| Credential seam | a custom connection's sign-in helper may print a `base_url` that rotates with its token | a provider bundle that hands out a short-lived key for a short-lived host |
| CI | one Linux job, ReleaseSafe unit tests, plus the TLC gate over the custom connection models | same, with the rest of the gates rebuilt as they are needed |
| Network traffic | fx's own, mapped call by call | the model request and nothing else |

The last row is the one that matters most and is the one furthest from done. There is no telemetry in this fork, but "no telemetry" is not the same as "no other traffic": the inherited program still has update checks and documentation links. A table of every outbound destination, with the ones that go, is the next deliverable. Claiming the promise before the table exists would be the kind of thing this project exists to avoid.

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

The end-to-end tests under `tests/e2e/` use Bun and tmux. The models under `tests/tla/` use Java and a pinned `tla2tools.jar`; CI runs them, and `tests/tla/README.md` says how to run one by hand.

Read [AGENTS.md](AGENTS.md) before changing code. It is the upstream architecture document and it is accurate for this tree: which module owns which behavior, how permissions and reviews work, and the rules a change has to satisfy. Two things differ here. The repository is public from the first commit rather than after a stripping phase, and every change lands through a pull request that CI has passed, because a 4-core laptop is not a place to run a 20,000-test suite.

## License and attribution

Apache-2.0, the same as upstream. [NOTICE](NOTICE) records the fork point and the upstream project. Junket's history starts with one import commit rather than a graft of upstream's, so that a review of this repository reviews this repository.
