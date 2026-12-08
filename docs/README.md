# Junket engineering notes

Junket is a fork of [junket](https://github.com/vercel-labs/fx) (Apache-2.0) at
commit `21f7415`, reworked into a Zig-only coding harness that talks to a model
provider of the operator's choosing. The code in `src/` is still upstream's at
this point; the documents here describe where it is going and why.

| Document | Read it when |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | You need the shape of the system, or where a change belongs |
| [BASELINE.md](BASELINE.md) | You need the build, binary, or test numbers this tree was measured at |
| [DECISIONS.md](DECISIONS.md) | You want to know why something is the way it is |
| [ROADMAP.md](ROADMAP.md) | You need the order of work and the gate that ends each phase |
| [research/](research/) | You need the file-level inventory behind a decision |

Nothing here overrides [RULES.md](../RULES.md) or [AGENTS.md](../AGENTS.md).
Research reports are evidence, not policy: they were written against upstream
and carry `path:line` citations that later commits will invalidate. When a
report and the code disagree, the code wins and the report is stale.
