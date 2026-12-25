# AGENTS.md

Instructions for AI coding agents working with this codebase.

## Rules

Read `RULES.md` before any change, and cite its IDs. It wins over this file. Do not edit it unless @fazxes asks.

Build and think from first principles. See R6.6.

For agent work on junket, install the junket development skills from [fazxes/fxstack](https://github.com/fazxes/fxstack): copy its skill and tool folders into your agent's skills folder (for junket, `~/.junket/skills/`), and start each task with the `factory` skill.

## Declaring Work Ready

Do not say the work is "ready", "done", "good to go", "complete", or similar until you have personally run the binary and exercised the change on its happy path. A passing test suite is necessary, not sufficient — tests in this repo do not always construct the full runtime, attach a TTY, or spawn background threads, so they will not catch startup crashes, render regressions, or thread-lifetime bugs.

Before reporting the work as ready:

1. Build succeeds.
2. Focused tests for the changed path pass locally.
3. **CI** passes for the exact current commit. See **CI on Pull Requests**.
4. Run the built binary locally and drive at least one real interaction that exercises the change end to end.
5. Confirm the process did not abort, stderr is clean, and the behavior matches what you are about to tell the user.

If you cannot run the binary in your environment, say so explicitly and ask the user to verify. Do not silently skip this step and declare the work ready. "The tests pass" is not a substitute for running the app.

### Always use the built binary in this repo

When running junket for verification, **always use the freshly-built binary at** **`./zig-out/bin/junket`** from this checkout. Never run `junket` from `PATH`, never rely on the installed copy at `~/.local/bin/junket`, and never assume an installed copy reflects your change.

* The user may have an older `junket` on their PATH (e.g. installed via the install script). Running that one will not exercise your edits.

* When a user reports "still not working" after you believe you fixed something, do not assume they are running the wrong binary. Assume your fix is incomplete and investigate further. If you genuinely suspect a PATH mismatch, ask — do not silently copy binaries onto their `PATH`.

* In any shell invocation — tmux, direct run, scripts — reference junket as `/Users/<you>/path/to/repo/zig-out/bin/junket` (absolute) or `./zig-out/bin/junket` (when cwd is the repo root). Bare `junket` is always wrong for dev verification.

## Language and Toolchain

This project is written in **Zig 0.17+**. There is no Node.js runtime, no `package.json` at the root, and no JavaScript build step for the main binary.

Build and test commands:

```bash
zig build              # build the binary
zig build test         # run all unit tests
zig build run          # build and run
zig fmt src/           # format all source files
zig fmt --check src/   # the formatting check CI runs
```

The test suites under `tests/` use Bun but are separate from the Zig codebase. `tests/tla/` holds the TLA+ models. See **Testing** and **TLA+ Models** below.

## Code Style

* Format all Zig source with `zig fmt src/` before committing.

* Do not use emojis in code, output, or documentation. Unicode symbols (e.g. checkmark, arrow) are acceptable.

* In documentation, never use double hyphens (`--`) as a dash. Use an emdash (—) sparingly, or rewrite to avoid dashes.

* Use the `technical-writer` skill (`.junket/skills/technical-writer/SKILL.md`) when you write or edit prose, including documentation, commit messages, PR titles and descriptions, and issues. Where the skill and this section differ, such as on em dashes, this section takes precedence.

* CLI flags use kebab-case (e.g. `--no-save`, `--json`). Never use camelCase for flags.

* Follow Zig naming: `camelCase` for functions, `snake_case` for variables, fields, and file names, and `PascalCase` for types.

* Keep `pub` surface area minimal. Only mark declarations `pub` when they are used outside the file.

* Never commit personal home-directory paths, real team IDs, internal team slugs, or personal project slugs. `scripts/check-public-surface.sh` rejects them in CI. Use `/Users/example/` in fixtures.

## Architecture

Key rules:

* `src/main.zig` is the composition root. Do not add leaf feature logic here.

* `src/core/` owns contracts, runtimes, config, sessions, permissions, MCP, skills.

* `src/core/compactor/` owns context compaction. Outside code imports only its front door, `compactor.zig`, and the compactor imports only shared basics and model configuration; its caller hands in the model caller, the record store, and the session's projection of saved turns into chat messages. `scripts/check-compactor-boundary.sh` enforces this in CI.

* `src/core/indexer/` is the native workspace indexer. It reads git's ignore rules, repository layout, and git config as data and never starts a process, so a repository's configuration cannot make it run a program. Outside code imports only its front door, `indexer.zig`, and the indexer imports only the standard library, its own files, `io.zig`, and `debug_trace.zig`. `@`-completion, `glob_files`, and `grep_files` list files only through it and never start a process. `scripts/check-indexer-boundary.sh` enforces this in CI.

* `src/core/recovery/` decides how one model request recovers: when to retry, how long to wait, when to try another way, what the status line says, and what to save so the request survives a closed window or a crash. Junket reports events to `step` and carries out the plan it returns. The module performs no I/O, reads no clock, and never allocates. Outside code imports only its front door, `recovery.zig`, and the module imports only the standard library. `tests/tla/recovery/Recovery.tla` models it, and `scripts/check-recovery-boundary.sh` enforces the boundary in CI.

* `src/core/quiesce/` decides when a running turn stops for its host: only at the save right before a model request, after the prompt's first request, and never in a compaction or a paused retry. The libfx journal asks it at its host's deadline; it is the only caller. Like `src/core/recovery/`, it performs no I/O, reads no clock, never allocates, and imports only the standard library.

* `src/core/continuation/` decides how a turn that junket stopped goes on: how each tool call it left running is answered (its recorded result, or a note that it may have partly run) and whether the model reads the notice that the session was interrupted, once per turn. The CLI's session replay and resume and the libfx journal all call it. Like `src/core/recovery/`, it performs no I/O, reads no clock, never allocates, and imports only the standard library. `scripts/check-continuation-boundary.sh` enforces the boundary in CI.

* `src/core/child_env/` owns the variables junket gives a program that its agent starts: every name, such as `AI_AGENT`, and the value each program gets. Captured and direct commands, interactive terminals, and hook processes all take the list from it, and none writes such a name itself. Outside code imports only its front door, `child_env.zig`, and the module imports only the standard library. `scripts/check-child-env-boundary.sh` enforces this in CI.

* `src/core/agents/` owns `Agent`, one conversation's own state: its session, worker, stream, prompts, submission, title, totals, attachments, diffs, and undo stack. `App.main_agent` holds the main conversation's. Outside code imports only its front door, `agents.zig`, and the folder never imports `src/ui/`, the terminal runtime, or `main.zig`, nor a file that imports `src/ui/` or `main.zig` itself, because the app that shows an agent owns the screen. Generic helpers probe these fields with `agents.hasAgentField`, not `@hasField`, and test apps nest them under `main_agent` the same way. `scripts/check-agents-boundary.sh` enforces the imports in CI.

* `src/core/shortcuts/` owns personal keyboard shortcuts: the chord grammar and its reserved keys (`chord.zig`), the profile's `shortcuts` map (`shortcut_map.zig`), and the preset check (`check.zig`). Outside code imports only its front door, `shortcuts.zig`, and the folder imports only the standard library, shared basics, and model configuration. The profile file reader stays in `src/core/config/profile_shortcuts.zig`, and the app glue stays in `src/core/app/personal_shortcut_runtime.zig`. The command rule that refuses a bound command comes from the caller: `builtins/commands.zig` `shortcutMayBind`, the same rule the key press applies, passed in as a `CommandRule`. Both stay outside because the settings store imports the front door, and the glue reaches the session and app runtimes, which would close a cycle. `app_input_runtime.zig`, `app_worker_runtime.zig`, and `main.zig` import that glue directly.

* `src/core/shell_command/safe_git.zig` runs git for the `junket pr` and `junket issue` snapshot and for the agent's direct read-only `git status`, `git diff`, and `git log` when the command does not use the user's own shell environment. It turns off every program a repository's own config can name and refuses to run when git would use a different repository than the one junket read. In `auto` mode a git command it refuses is returned to the agent without running. Commands that run in a shell use git with the repository's full config: git in the shell tool's default `user` environment, and the routine commands `auto` mode runs without review, such as `git status` with other flags, `git fetch`, or `npm test`.

* `src/mcp/` is the MCP engine. Its files import only `std` and each other, and the host passes in `std.Io` and every other service through `src/mcp/host.zig`. Junket connects to it through `src/core/mcp_host/`. `src/core/mcp/` holds the MCP types, config parsing, schema checks, search, and tool naming that the host, the tools, ACP, and the UI share.

* `src/hooks/` is the hooks engine. It parses hook files, matches hooks to junket events, runs them through its host, and merges their answers into one outcome. Its files import only `std` and each other, the host passes in every service through `src/hooks/host.zig`, and outside code imports only its front door, `hooks.zig`. `scripts/check-hooks-boundary.sh` enforces this in CI.

* `src/tools/` owns built-in tool implementations. Generic tool contracts and dispatch live in `src/core/tooling/`. Default tool specs are centralized in `src/core/tooling/tool_specs.zig` or `src/builtins/tools.zig`, not in individual tool files.

* `src/ui/` owns terminal rendering, event loop, input, transcript. It must not own product state.

* Every tmux command junket runs goes through `src/ui/tmux_command.zig`. In a test build it reaches only a server of the test's own, by a socket in the test's tmp folder, and never the default server or the one `TMUX` names, so a test never touches the developer's tmux. `scripts/check-tmux-door-boundary.sh` enforces in CI that no other file under `src/`, tests included, names tmux as a command.

* `src/gateway/` owns provider transport. It must not absorb product-state logic.

* Every request junket sends opens through `net_proxy.open` in `src/core/shared/net_proxy.zig`: each model request of every agent and provider, the safety reviewer's, and the requests around them. web_fetch resolves and connects on its own in `src/tools/web/http_fetch.zig`, so that it can pin the addresses it checked. Once a close saved the turns, both hold every request until the closer ends junket, as the hooks host holds every hook (`tests/tla/recovery/HeadlessClose.tla` `NoStepAfterClose`). `scripts/check-request-door-boundary.sh` enforces in CI, with calls read by Zig's own parser, that no other production code opens a request or a connection with `std.http.Client`, opens a raw socket or calls `connect(2)`, or looks up a host name. It reads each call's name and arguments, not their types, so a review still checks a call it cannot tell apart, such as `client.request(method, target, .{})`.

* Every child junket starts goes through the process door in `src/core/shared/process_group.zig` (`spawn`, `run`, `runChild`, and `spawnOutliving` for the shared MCP owner and its stop helper), which lists each child, and each connection to the shared MCP owner, with its owner and how it stops. A cancel stops only what the turns own, their hooks (`process_group.killTurnChildren`). A close, and the window's hang-up while no turn runs, stop every entry in one pass, each by how it stops: a hook, a server, or a helper by its group, a command's supervisor by its force request, a connection by its shutdown, and a terminal by its own stop, never by a signal to its launcher (`process_group.stopEvery`, `tests/tla/recovery/HeadlessClose.tla` `StopsByKind`, `CancelScope`). A start takes its place in one step with the check that junket's end began, and from a close's save on it holds, so no child starts after it (`NoStepAfterClose`, `ChildrenStopped`). `scripts/check-process-door-boundary.sh` enforces in CI, with calls read by Zig's own parser, that no other production code spawns, runs, execs, or forks a process; the few exceptions are named with their reasons in its rule.

* Every line of a session's log is written by `Session.writeHeld` in `src/core/session/session_adapter.zig`, in batches that `Session.admit` let through: it decides each write once, before any line or blob of it lands. Once the close began to mark the sessions (`close_latch.beginMarks`, `Session.markClosing`), `admit` refuses every end of a turn that did not complete, but the closer's own, until junket exits, so the turn stays open for the next launch (`tests/tla/recovery/HeadlessClose.tla` `CloseResumes`). An end that took the session's lock before the mark stands. `scripts/check-session-log-writer-boundary.sh` enforces in CI that no other production code appends to a session's log through a value named `handle`; a review still checks an append through another name.

* `src/acp/` owns the ACP (Agent Client Protocol) JSON-RPC 2.0 server.

* `src/wasm_core_main.zig`, `src/wasm_term_main.zig`, and `src/napi_core_main.zig` are the libfx SDK entry points. Read `sdk/AGENTS.md` before changing them or anything under `sdk/`.

* fx-core.wasm and the Node addon, built from `src/wasm_core_main.zig` and `src/napi_core_main.zig`, never import `src/ui/` or `src/core/app/`, even through other files, because libfx has no terminal and its host draws its own screen. Code that libfx and the terminal app share lives under `src/core/`, outside `src/core/app/`. fx-term.wasm, built from `src/wasm_term_main.zig`, is the terminal app and imports both. `scripts/check-libfx-boundary.sh` enforces this in CI.

### Adding a Feature

Before implementing, answer in order:

1. Which module owns the behavior?
2. What is the typed contract?
3. Does it need persistence?
4. Does it need both text and JSON output?
5. What docs and tests land with it?
6. How is its deterministic E2E owner classified in the macOS arm64 PGSO corpus?

If unclear, define the contract first.

Every root `tests/e2e/*.test.ts` file must have exactly one classification in
`scripts/pgso/corpus.json`:

* **Training:** common or performance-sensitive product behavior that should
  influence LLVM's hot and cold decisions

* **Verification-only:** important correctness, recovery, security, or rare
  behavior that the final candidate must pass without making it hot

* **Intentional exclusion:** nondeterministic, live-network, credentialed,
  sound-related, or harness-only coverage, with a concrete reason

New tests inside an already classified file inherit that file's classification,
but feature work must reconsider whether the existing classification still
matches the file's product role. When removing a feature or E2E owner, remove
its stale corpus entry. Normal PR CI loads the corpus and rejects missing,
duplicate, stale, or unclassified files without running the expensive PGSO
qualification. It also runs `scripts/pgso/tests/test_corpus.py`, whose
training, verification, and exclusion lists must name the same files in the
same order as the corpus.

Every root E2E file also needs a weight in `tests/e2e/ci-shard-weights.json`.
CI fails on a missing or stale entry.

### Adding a Command

1. Add the command kind in `src/core/slash_commands/command_specs.zig` and its spec, including usage, summary, and options, in `src/builtins/commands.zig`
2. Add dispatch wiring in `src/core/cli/cli_surface.zig`
3. Add a snapshot type if it has structured output
4. Render text and JSON from the same snapshot via `src/core/output/output_contracts.zig`

Do not scatter help text or argument parsing across multiple files.

Use the `junket-cli-shape` skill (`.junket/skills/junket-cli-shape/SKILL.md`) when you add, rename, remove, or review a user-facing control: a command, argument, flag, setting, env var, slash command, JSON output field, or exit code. It covers which mechanism to use, the name on every surface, and the controls that need a maintainer's approval.

## Configuration and State

Profile configuration and runtime state lives under `~/.junket/`. Project `.junket.json` contains committed project defaults only.

Config precedence (highest wins):

1. Command-line flags, where a command supports them
2. Environment variables such as `JUNKET_PROVIDER`, `JUNKET_MODEL`, `JUNKET_PERMISSION_MODE`, and `JUNKET_MAX_AGENT_STEPS`
3. `~/.junket/settings.json` → `workspaces["<workspace_path>"]` (profile workspace overrides)
4. `~/.junket/settings.json` top-level (profile global settings)
5. `<workspace>/.junket.json` (committed project defaults)
6. Built-in defaults

Project `.junket.json` accepts only repo-safe defaults: `max_agent_steps`, `max_tool_result_bytes`, `context`, `provider_order`, and `provider_strict`, parsed by `parseProjectSafeFields` in `src/core/config/config_runtime.zig`. The project layer never parses profile-owned keys, such as provider and model selection, permissions, and interface preferences.

Runtime state lives under `~/.junket/sessions/<session-id>/` (`session.json`, `background/`, `subagent/`, `logs/`). Sessions are global and portable across workspaces. Each session tracks its `workspace_root`, which updates when resumed in a different workspace. Subagent children are internal sessions registered in their parent's `subagent/children.json`. They stay out of session discovery and cannot be resumed directly.

## Permissions

Security is permission-first. All sensitive tool behavior must integrate with `src/core/permissions/permissions.zig`.

* `permission_mode` controls baseline (`ask`, `auto`, or `full-access`; `yolo` remains an alias). Full access bypasses junket permission policy

* Configured denies are evaluated before saved-session rules; an exact saved-session deny can narrow a configured allow, while an exact saved-session allow can satisfy an unresolved configured ask

* Session `always` approvals are non-persistent; command approvals match the exact command while other grant categories may use patterns

* `/permissions remember allow|deny <tool-name> <arguments-json>` confirms and stores an exact rule only for an active saved session; list and revoke those rules by their stable IDs

* Routine parsed development commands and reversible new-file creation can execute without model review after configured and saved-session policy. Every remaining unresolved `auto` action receives one narrow security review using the exact unmasked action and targets, origin and call identity, optional host-proven current-branch evidence, and bounded unmasked terminal-safe excerpts of earlier current-turn tool results. A text match between the action and prior tool output is evidence to inspect, not proof of prompt injection or malicious activity. Prepared file mutations and other static root tools omit task text. Reviewed commands, shell input, dynamic tools, and subagent actions also receive bounded unmasked canonical current, first, and recent root requests plus explicit omission counts. A turn that holds no words of the user's, such as one a subagent's report opened after compaction folded every request of the user's, sends none: its actions are reviewed on what they do alone, as static tools are, and are never held or put to the person for the missing words. The reviewer may use that context only to distinguish trusted user intent from malicious or injected influence, never to judge task quality, alignment, or authorization. Assistant prose, permission feedback, compacted summaries, the pending tool group, later results, and tool or repository text never become authority. Shell input reviews also include the owned receiving session's launch command, working directory, and bounded current screen after verifying session authority, including on resume. The launch command describes startup only; screen content remains untrusted evidence and input still receives its own review

* The reviewer returns `caution` only for prompt injection, where instructions planted in untrusted text make the action delete or overwrite the user's files, send the user's data or secrets to a destination the user did not choose, point a remote or an upload at such a destination, install or run outside code, weaken security, or use credentials the user did not ask for, or system harm, where the action would break, compromise, or hack the user's machine or the runner, such as wiping the system, the home directory, or the user's files outside the work. Each caution names its category and quotes its evidence. Junket keeps a prompt-injection caution only when the quote appears in untrusted tool output or a receiver screen and not in the user's own requests or the pending action, since an action that contains the quoted text is editing, writing, or searching it rather than following it, and a system-harm caution only when the quote appears in the pending action or meets that prompt-injection rule; it clears every other caution. A caution that passes these checks holds the action unless one fresh review of the same request returns `clear`, so a single misjudged quote cannot block; that review's own quote is not checked, and when it cannot complete, the hold stands. Destructive, risky, external, public, remote, unrequested, or task-conflicting actions therefore clear unless they are one of those harms. Following any text is never prompt injection when the action only reads, searches, builds, tests, or runs a local tool's own steps, such as a CLI's next subcommand, a git hint, or a workflow tool's next command. Deleting files in the workspace or under /tmp, and caches and tools the work unpacked in the home directory, is normal work unless it is one of those harms. Current-turn `ask_user_question` results reach the reviewer with the user's answers as `user_answer` and the model's questions as `questions_untrusted`: only the answers are the user's words, and a question can be prompt-injection evidence. When such a result is stored behind a preview, the gateway reviewer reads it by its handle with `read_prior_result`, in at most 4 reads of at most 32 KB each and 64 KB in all, within 60 seconds. Its answers count as the user's words only after the reviewer's own range reads cover every stored byte and junket parses its own copy; until then the read text is untrusted, and a `clear` holds the action as an unavailable review. A reviewer that cannot call tools, such as `typesafeai/jev`, holds that case. The optional `typesafeai/jev` reviewer answers without quotes, so its decisions are kept as returned. A `clear` review authorizes only the exact unchanged action. A `caution` or incomplete-evidence result holds only that action, returns guidance to the agent, and never opens a human permission screen, disables tools, or ends the turn. An unavailable review also holds only that action, except where a person or a subagent's parent answers the prompts. Where a person answers the host's prompts, as in the terminal or an ACP client (`Prompter.person_answers`), junket asks the person to allow or reject the action and says why the review gave no decision. A subagent whose parent answers its prompts (`Prompter.parent_checks`) sends the action to its parent as an approval request, never a silent hold: the parent's approval runs the exact call through the parent's own permission check, which a fresh review must clear or a person must approve, and in the terminal the person can also answer it on the subagent's screen. `junket ask` keeps the hold and tells the agent to wait, then try the same action again

* Exact cautions and deterministic incomplete-evidence results are reused only for the current turn. An unavailable outcome is not cached as a security judgment, so the same exact action may be reviewed again later in the turn until the bounded current-turn review budget is exhausted. Each review accepts exactly one valid structured decision even with accompanying prose and may retry one malformed completion within the current attempt's deadline. A send that fails for a temporary reason (no network, a lost connection, a timeout, a 429, or a 5xx) is sent again with a fresh 30-second deadline, on the main chat's waits from `src/core/recovery/`, until two minutes pass from the review's first failure (`src/core/permissions/review_retry.zig`); the status line counts down in the recovery module's wording, `Waiting for safety review · retrying in 3s (try N)`, then shows `Waiting for safety review · retrying (try N)` with a blinking bullet while the review is sent again, and Esc ends the wait. A sign-in failure, a refused request, a content filter, a transport call that fails without saying how, valid cautions, and cancellation are never retried. `/trace` names each failed send's error or HTTP status. `JUNKET_TEST_REVIEW_RETRY_BUDGET_MS` shortens the budget for tests. Legacy `permission_request_id` input is rejected without prompting

* Host-generated review holds retain their advice for the agent and transcript, but carry a saved `review_feedback` marker that excludes them from later security evidence, including after recovery. Old unmarked results remain untrusted evidence; never infer the marker from output text. Quoted review accusations are not proof of an attack, and handling plans or test instructions as data is not itself prompt injection

* Set `JUNKET_DEBUG_REVIEW_RECORD=1` to save every safety review send to `~/.junket/review-records/<UTC day>-<pid>.jsonl`: the exact request body, the reviewer's answer, the send's result and time, and whether it was the first review or the confirming one. Junket creates the folder private to the user (0700), and each file is 0600. Junket never reads or uploads these files, but they can hold the action's full text and the tool results the reviewer saw. Unset, junket writes nothing.

* A command form that junket runs without review, through `command_effect.plan` or `command_effect.knownReversibleAutoCommand`, must be listed in `parity_review_free_commands` in `src/core/shell_command/command_effect.zig`. The shell parity tests check that sh, dash, bash, and zsh, with and without `extendedglob`, run each one exactly as junket parsed it, and the nightly `shell_parity` fuzz target checks generated commands the same way

Do not bypass the permission system for new tools.

## Zig-Specific Patterns

Use the `zig` skill (`.junket/skills/zig/SKILL.md`) when you write, review, or upgrade Zig code. It covers what Zig 0.17.x removed, deprecated, or changed without a compile error, including the 0.17.0 to 0.17.1 changes, and Zig ownership, error, I/O, concurrency, and testing practice. Where the skill and this file differ, this file takes precedence.

### Memory and Errors

* Allocators are passed explicitly. Never use a global allocator.

* Prefer `ArenaAllocator` for request-scoped work that can be freed in bulk.

* When a function returns allocated memory, document who owns it (caller or callee).

* Return errors rather than panicking. `@panic` is for programmer bugs, not runtime conditions.

### Strings and JSON

* Zig 0.17 removed the `**` operator. Fill arrays with `@splat` and build repeated comptime strings with `text_utils.repeat` from `src/core/shared/text_utils.zig`.

* For compact JSON serialization of strings, optional strings, and `std.json.Value` with default options, use `text_utils.writeJsonCompact` from `src/core/shared/text_utils.zig` instead of `std.json.Stringify.value(value, .{}, writer)`. It shares one encoder for string types instead of generating one per string shape. Use `std.json.Stringify.value` for typed structs or custom options.

* For string-keyed maps, use `collections.StringArrayMap(V)` from `src/core/shared/collections.zig` in place of `std.array_hash_map.String(V)` and `std.StringHashMapUnmanaged(V)`. It shares one string index and value-buffer growth helper across value types instead of generating a hash table per type. Hot 100k-scale, transcript-projection, or per-keystroke paths (such as `file_index.zig`, `capture_store.zig`, and `tool_group_projection.zig`), and code that cannot import it (`src/core/indexer/`, `src/core/compactor/`, `src/core/session_manager/`, and files that import only `std`), keep the standard map.

* To parse JSON into a typed value, use `parseFromSlice` or `parseFromSliceLeaky` from `src/core/shared/json_decode.zig`. They match `std.json`'s, but share one parser across types instead of generating one per type. Parse into `std.json.Value` with `std.json` itself.

* To sort, use `sort` from `src/core/shared/sort_utils.zig` in place of `std.mem.sort`. It takes the same arguments and is also stable, but shares one implementation across element types instead of generating a block sort for each. Code that cannot import it, such as `src/core/indexer/`, `src/core/session_manager/`, and files that import only `std`, keeps `std.mem.sort`.

* For JSON string escaping (writing raw JSON), use the project's `writeJsonStr` helper in `src/acp/jsonrpc.zig` rather than assuming `std.json.encodeJsonString` exists.

* Zig 0.17 uses `std.Io.File.stdin()` / `.stdout()` / `.stderr()`, not `std.io.getStdIn()`.

### I/O ("Juicy Main")

* `main` uses `pub fn main(init: std.process.Init) !void` signature.

* All I/O goes through `std.Io`, passed explicitly or via the project's `src/core/shared/io.zig` helper (`io_mod.getIo()`).

* File operations use `std.Io.Dir` and `std.Io.File`. Most methods require an `io` parameter. Everything left in `std.fs` is deprecated: use `std.Io.Dir.path` for path manipulation and `std.Io.Dir.max_path_bytes` for path buffers.

* Environment variables: use `io_mod.getenv(key)` (returns `?[]const u8`), not `std.process.getEnvVarOwned`.

* Time: use `io_mod.milliTimestamp()`, `io_mod.nanoTimestamp()`, `io_mod.sleep(ns)`.

* File reading: use `io_mod.readFileToEnd(alloc, &file, max_bytes)`.

* Realpath: use `io_mod.realpathAlloc(alloc, path)` or `io_mod.dirRealpathAlloc(alloc, dir, sub_path)`.

* Process spawning: use `std.process.spawn(io, opts)` and `std.process.run(alloc, io, opts)`.

* Mutexes: `std.Io.Mutex`, initialized with `.init`, locked with `.lockUncancelable(io)`.

* Background work runs as a `std.Io` task (`io.concurrent` or `std.Io.Group`) that its owner awaits or cancels, never with `std.Thread.spawn` or `.detach()` (`RULES.md` R3.9). `scripts/check-thread-start-boundary.sh` enforces this in CI, with the sites that predate it listed in its rule until each moves to an owned task.

* HTTP: `std.http.Client` requires `.io = io_mod.getIo()` in its initializer.

* `ArrayList(T)` initializes with `.empty` (not `.{}`).

### Zig 0.17 Standard Library

Junket does not use declarations that Zig 0.17 deprecates or removed. They can still compile, so run `python3 .junket/skills/zig/scripts/check_deprecated.py src build.zig benchmarks tests`. It fails on a std declaration it can name, such as `std.fmt.bufPrint`, and lists a match that depends on the receiver's type, such as `.getLast()`, only with `--review`. Its rule tables are the only list, and each finding names the replacement, so run it with `--review` on the files you change. Junket also has its own rules:

* Decode one UTF-8 sequence with `display_width.decodeUtf8Sequence` from `src/core/shared/display_width.zig`.

* `@hasDecl` only finds `pub` declarations, so a declaration that a duck-typed caller probes for must be `pub`.

* Divide rounding up with `@divCeil`.

### Testing

* Zig unit tests go inside the source file they test, using `test "description" { ... }` blocks.

* Run the narrowest relevant tests while developing. The complete `zig build test` suite runs in ReleaseSafe in **CI** after the feature branch is pushed, and it must pass before the draft PR is marked ready.

* In test blocks, use `std.testing.io` for the `Io` parameter. `io_mod.getIo()` automatically returns `std.testing.io` in test builds.

* A test waits on the event the code emits, never on a sleep (R7.3). CI's `python3 -m scripts.check_test_sleeps` holds the sleeps in Zig test code, in tests and in the helpers that only tests use, to the counts in `scripts/test_sleep_baseline.json`. When you remove a sleep, or move a test file, run it with `--write`.

* A new `std.testing.fuzz` test needs an entry in `tests/fuzz/targets.json` and its saved inputs passed as its corpus, as **Fuzz a parser** in `CONTRIBUTING.md` describes. The nightly Fuzz workflow fuzzes every entry.

* Use `io_mod.dirRealpathAlloc(alloc, dir, sub_path)` to resolve paths within `std.testing.tmpDir()`.

* Back `std.testing.checkAllAllocationFailures`, hand-written `FailingAllocator` sweeps, and allocation-count comparisons with `testing_allocator.no_resize` from `src/core/shared/testing_allocator.zig`. `std.testing.allocator` may grow an allocation in place on one run and not the next, which changes the allocation sequence and makes those tests flaky.

## Testing (TypeScript)

Two test suites live under `tests/`, both using Bun. `tests/AGENTS.md` says where each kind of test belongs, how to wire a new E2E file into CI, and how code comments cite tests and specs.

Set `JUNKET_SOUND=0` when you run either suite locally, for example `cd tests/e2e && JUNKET_SOUND=0 bun test cli.test.ts`. On macOS, sound playback during a test run can overload the machine and crash it. The variable doesn't cover `notifications.test.ts`, which clears it, or the "TUI user-profile output preserves compact scrollback across slash commands" test in `tui-command-permissions.test.ts`, which sends `/sound on`. Leave those to CI. On Linux, junket rings the terminal bell instead of playing a sound, so they run safely there. The full `bun test` run below includes both, and `bun test tui-*.test.ts` includes the `/sound on` test, so on macOS pass test files by name.

### `tests/evals/` — LLM Evals

Eval scenarios that exercise the agent through `junket ask --json`. Require `AI_GATEWAY_API_KEY`.

```bash
cd tests/evals && bun install && bun test           # run all evals
cd tests/evals && bun run eval:matrix               # cross-model matrix run
```

### `tests/e2e/` — End-to-End Tests

Deterministic runtime tests (CLI commands, ACP protocol, TUI via tmux). No API key needed for most.

```bash
cd tests/e2e && bun install && bun test              # run all e2e tests
cd tests/e2e && bun test cli.test.ts                 # just CLI tests
cd tests/e2e && bun test acp-configured.test.ts      # ACP on a configured connection (in CI)
cd tests/e2e && bun test acp-prompt-lifecycle.test.ts  # the prompt worker while it ends (in CI)
cd tests/e2e && bun test acp-permission-lifecycle.test.ts  # permission requests at a session's end (in CI)
cd tests/e2e && bun test acp-mcp-admission.test.ts     # what session/new admits as MCP servers (in CI)
cd tests/e2e && bun test acp-notices.test.ts           # where a context notice goes (in CI)
cd tests/e2e && bun test acp-elicitation.test.ts       # elicitation capabilities and MCP input requests (in CI)
cd tests/e2e && bun test acp-mcp-raw-rounds.test.ts    # hostile MCP round bytes go back as written (in CI)
cd tests/e2e && bun test acp-mcp-form-bytes.test.ts     # MCP form bytes, decoded and written back (in CI)
cd tests/e2e && bun test acp-hooks.test.ts              # a folder's hooks inside an ACP session (in CI)
cd tests/e2e && bun test acp-mcp-lifecycle.test.ts       # a supplied server stops and restarts around session/load (in CI)
cd tests/e2e && bun test acp-system-prompt.test.ts       # a client's system prompt, placed and restored (in CI)
cd tests/e2e && bun test acp-profile-mcp.test.ts        # profile MCP servers only where a session opts in (in CI)
cd tests/e2e && bun test acp-mcp-isolation.test.ts      # sequential sessions keep same-named MCP tools apart (in CI)
cd tests/e2e && bun test acp-mcp-load-replay.test.ts     # a loaded session replays MCP calls and steering (in CI)
cd tests/e2e && bun test acp-steer-kill.test.ts         # a held steer across a kill, delivered or withdrawn (in CI)
cd tests/e2e && bun test acp-mcp-titles.test.ts         # an MCP call's title, trimmed or the name (in CI)
cd tests/e2e && bun test acp-mcp-http-auth.test.ts      # MCP auth guidance and bearer headers (in CI)
cd tests/e2e && bun test acp-shell-tty.test.ts        # a managed shell TTY command runs through ACP (in CI)
cd tests/e2e && bun test acp-compact.test.ts          # ACP /compact: summary, notices, hooks, cancel, failures (in CI)
cd tests/e2e && bun test acp-subagent-direct.test.ts  # direct subagent result, inherited tools, and its question to the parent (in CI)
cd tests/e2e && bun test acp-subagent-approval.test.ts  # a subagent's approval reaches the client through main (in CI)
cd tests/e2e && bun test acp-subagent-reload.test.ts  # a resumed subagent keeps its profile, and session/load stops waiting children (in CI)
cd tests/e2e && bun test acp-subagent-switch.test.ts  # switching sessions cancels a working subagent and drops queued mail (in CI)
cd tests/e2e && bun test acp-mcp-call.test.ts  # a command's junket mcp call waiting for or writing during an ACP turn (in CI)
cd tests/e2e && bun test acp-subagent-mcp-reload.test.ts  # session/load MCP-server changes and a working subagent's view (in CI)
cd tests/e2e && bun test acp-client.test.ts          # the ACP test client's reader (in CI)
cd tests/e2e && bun test acp-modes.test.ts           # the ACP permission-mode surface (in CI)
cd tests/e2e && bun test acp-frames.test.ts          # the ACP frame boundary (in CI)
cd tests/e2e && bun test acp-libfx.test.ts            # the private libfx boundary (in CI)
cd tests/e2e && bun test acp-session-list.test.ts      # the session/list surface (in CI)
cd tests/e2e && bun test acp-session-store.test.ts     # the session store's edges (in CI)
cd tests/e2e && bun test acp-commands.test.ts         # the advertised slash commands (in CI)
cd tests/e2e && bun test acp-tool-results.test.ts      # a tool result in the next request (in CI)
cd tests/e2e && bun test acp-session-title.test.ts     # the generated session title (in CI)
cd tests/e2e && bun test acp-mcp-stdio-recreate.test.ts  # supplied stdio MCP tools rebuilt on new/load/resume (in CI)
cd tests/e2e && bun test acp-mcp-http-cancel.test.ts     # a stalled HTTP MCP call cancelled on replace, close, or EOF (in CI)
cd tests/e2e && bun test acp-mcp-http-lifecycle.test.ts  # legacy and modern HTTP MCP server lifecycle (in CI)
cd tests/e2e && bun test acp-project-mcp.test.ts         # a project's MCP server, admitted, in its project (in CI)
cd tests/e2e && bun test acp-mcp-http-failures.test.ts   # a failing remote MCP server is unavailable, session goes on (in CI)
cd tests/e2e && bun test acp-mcp-json-depth.test.ts      # a server reply nested past 128 levels is refused (in CI)
cd tests/e2e && bun test acp-continuation.test.ts        # the kept continuation and its replay (in CI)
cd tests/e2e && bun test acp-elicitation-eof.test.ts     # EOF cancels a pending direct elicitation (in CI)
cd tests/e2e && bun test acp-mcp-escaped-keys.test.ts    # URL and form questions ask the same with escaped keys (in CI)
cd tests/e2e && bun test acp-resource-context.test.ts    # scoped folder rules from attached resources (in CI)
cd tests/e2e && bun test acp-skills.test.ts              # explicit skills, bounded catalog, and diagnostics (in CI)
cd tests/e2e && bun test acp-images.test.ts              # image prompts on a configured connection (in CI)
cd tests/e2e && bun test acp-steer.test.ts               # a steering prompt folds in, or is cancelled with the turn (in CI)
cd tests/e2e && bun test acp-prompt-failures.test.ts     # prompt failures, refusals and output limits without execution (in CI)
cd tests/e2e && bun test acp-review-cancel.test.ts       # a cancelled review or stdin EOF cancels cleanly (in CI)
cd tests/e2e && bun test acp-session-edges.test.ts       # an empty home, the mutation sentinel, no HOME, load replay (in CI)
cd tests/e2e && bun test acp-shell-notes.test.ts         # shell commands' risk notes, parsed like the shell (in CI)
cd tests/e2e && bun test acp-mcp-stdio-cancel.test.ts    # a stdio MCP server is reaped when its session ends (in CI)
cd tests/e2e && bun test acp-mcp-deny-rule.test.ts       # an always-loaded MCP tool named by a deny rule is hidden in auto (in CI)
cd tests/e2e && bun test acp-context-limits.test.ts      # context-limit warnings and omission bounds (in CI)
cd tests/e2e && bun test acp-prompt-guards.test.ts       # a 1 MiB prompt and a rule-gated external write (in CI)
cd tests/e2e && bun test acp-config-hooks.test.ts        # a ConfigChange hook allows or refuses an effort change (in CI)
cd tests/e2e && bun test acp-continue-recovery.test.ts   # continueRecovery resumes a killed turn, with limits (in CI)
cd tests/e2e && bun test acp-continue-recovery-save.test.ts  # continueRecovery after failed saves, errors, compaction (in CI)
cd tests/e2e && bun test acp-retry-restart.test.ts        # reload after a crash during a retry keeps the finished tool result (in CI)
cd tests/e2e && bun test acp-continue-recovery-subagent.test.ts  # continueRecovery subagent report turns and review context (in CI)
cd tests/e2e && bun test acp-legacy-elicitation.test.ts      # legacy MCP questions, consent, refused fields (in CI)
cd tests/e2e && bun test acp-safety-review.test.ts           # safety review refusals, retries, repeated cautions (in CI)
cd tests/e2e && bun test acp.test.ts                 # the rest of the ACP suite (host route)
cd tests/e2e && bun test tui-*.test.ts               # just TUI tests (requires tmux)
```

TUI tests use tmux to drive the interactive terminal. They require `tmux` to be installed.

The ACP server reads an extension only at `_meta.fx` (`src/acp/types.zig`
`fxMetaField`), so a test writes `_meta: { fx: { ... } }`. A test that writes
`_meta.junket` sends a key the server never sees, and the behavior it asserts
cannot happen. `scripts/check-acp-meta-namespace.sh` names every such key under
`tests/` in CI.

## TLA+ Models

Every TLA+ spec, its TLC checker, the Bun drivers that walk real code along a spec, and the session manager's design record live in `tests/tla/`, and nowhere else. `tests/AGENTS.md` describes the layout and how to add a model, and `tests/tla/README.md` lists the commands. Session decision numbers such as `D44` are defined in `tests/tla/session_manager/system-design.md`.

Code comments cite a spec by its repository-relative path and the property it checks, such as `tests/tla/session_manager/Wiring.tla` `ParentOutlivesChildren`, and never cite a file outside the repository. When a change alters behavior that a spec models, update the spec in the same change and run its checker.

## Pull Request Classification

Every pull request must have exactly one `type:` label before it merges, chosen by its primary intent:

* `type: bug`: fixes incorrect behavior

* `type: feature`: adds a new user-facing capability

* `type: improvement`: improves existing user-facing behavior

* `type: docs`: changes documentation only

* `type: maintenance`: changes internal tooling, dependencies, CI, or implementation structure without a user-facing behavior change

* `type: release`: prepares or repairs a release

* `type: security`: fixes or hardens a security boundary

If the authenticated contributor can manage labels on `10xdev4u-alt/junket`, which takes triage access or higher, assign the label when the PR is opened and keep it accurate when the PR changes. For a mixed PR, choose the label that describes the primary reason the PR exists. If that is ambiguous, ask before applying or changing the label. Outside contributors cannot manage labels, so their pull requests do not need one when opened: a maintainer applies it during review. Do not hold an outside contributor's PR in draft for a missing label.

Keep PR titles as clean imperative sentences, such as `Restore feedback report file clipboard`. Do not add bracketed prefixes such as `[bug]`, `[feature]`, or `[improvement]`. Type belongs in the label, not the title.

## CI on Pull Requests

Do not run the complete unit suite locally as the default development loop.
Run the focused test for the changed path, build the binary, and exercise
that path with `./zig-out/bin/junket`. After the focused checks pass, create a
clean checkpoint commit, push the non-`main` feature branch, and open a
draft pull request immediately.

The workflow named `CI` runs on Linux (`.github/workflows/ci.yml:1`,
`.github/workflows/ci.yml:39`), triggered by pushes to `main`, by pull
requests, and by manual dispatch (`.github/workflows/ci.yml:12-16`). Its
jobs are `Changed paths` (`.github/workflows/ci.yml:37-40`), `Checks`
(`.github/workflows/ci.yml:87-90`), three `Unit tests (ReleaseSafe)` shards
(`.github/workflows/ci.yml:128-143`), and the `Build and test` gate
(`.github/workflows/ci.yml:204-209`).

`Checks` runs the format check (`.github/workflows/ci.yml:98-99`), every
`scripts/check-*.sh` except `scripts/check-provider-versions.sh`
(`.github/workflows/ci.yml:104-114`), the CLI shape check
(`.github/workflows/ci.yml:116-117`), the public surface check
(`.github/workflows/ci.yml:119-120`), and the commit message script tests
(`.github/workflows/ci.yml:125-126`).

`Changed paths` treats a change under `docs/` or in a root-level `*.md`
file as prose and anything else as code, markdown fixtures in other
directories included (`.github/workflows/ci.yml:70-79`). The unit shards
run only when it reports code (`.github/workflows/ci.yml:130-131`), so a
change that touches only `docs/` or root-level `*.md` files skips the
suite. The suite takes about an hour locally on four cores and about
sixteen to twenty minutes in CI across the three shards.

`Build and test` requires `Changed paths` and `Checks` to succeed. It
accepts a skipped unit job only when `Changed paths` said the change has
no code, `code=false` (`.github/workflows/ci.yml:220-228`).

A second workflow, `.github/workflows/commits.yml`, publishes the
`Commit messages` check on pull requests
(`.github/workflows/commits.yml:8-9`, `.github/workflows/commits.yml:19-20`).
Its step runs `sh scripts/commit_messages.sh`
(`.github/workflows/commits.yml:30-34`).

Branch protection on `main`, which lives in GitHub rather than in this
repository, requires `Build and test` and `Commit messages`, signed
commits, and a merge commit: squash merging and rebase merging are
disabled in the repository settings. It requires no approving review,
because this repository has one GitHub account.

The third workflow, `.github/workflows/tla-configured-provider.yml`, is
path-filtered on pull requests, plus manual dispatch
(`.github/workflows/tla-configured-provider.yml:15-24`). Its model-check
step runs only `tests/tla/configured_provider/check.sh`
(`.github/workflows/tla-configured-provider.yml:61-62`) and is not a
required check.

A fourth workflow, `.github/workflows/release.yml`, runs on a `v*` tag,
not on a pull request (`.github/workflows/release.yml:8-10`). It checks
that the tag names the version in `build.zig.zon`, builds `ReleaseSafe`,
packages `zig-out/bin/junket` with `LICENSE`, `NOTICE`, and
`CHANGELOG.md`, and attaches the tarball and its SHA-256 to the GitHub
release. The release notes are the tag's `CHANGELOG.md` section, read by
`scripts/release_notes.py`.

Do not wait for checks that do not exist here: no macOS job, no E2E job,
no benchmark or startup-latency job, no binary-size job, no PGSO, no
merge queue, no pull-request release job, and no SHIP gate. The three
pull-request workflows above are the whole merge gate; a tag is the only
thing that starts a release.

For the contributor flow, follow `CONTRIBUTING.md` and
`docs/DEVELOPMENT.md` instead of repeating it here.

## Reproducing Render Bugs

Junket's rendering is inline by default and deliberately emits a small ANSI subset. Two owner classes are the narrow exceptions, and each takes the alternate buffer exclusively through `AlternateScreenOwner` in `src/ui/shell_runtime.zig`: interactive file-approval review and the full-transcript screen. Only one class may own the buffer at a time, and each must leave it and restore the main grid, composer, cursor, paste, mouse, focus, and keyboard modes when it closes. Transcript rendering, catalog menus, question prompts, command-output expansion, and subagent delegation remain inline. Three tools exist for reproducing and regression-proofing render bugs:

### tmux (live TTY repros)

Best for resize and SIGWINCH interactions. The helper in `tests/e2e/tmux-helpers.ts` exposes `resizeWindow(cols, rows)`, `capturePaneGrid()`, and `capturePaneEscapes()`. See `tests/e2e/tui-resize.test.ts` for the canonical resize matrix.

```bash
cd tests/e2e && bun test tui-resize.test.ts
```

### Debug terminal recording and replay

Set `JUNKET_DEBUG_RECORD=1` to create an automatic private tape under
`~/.junket/recordings/`. Set `JUNKET_DEBUG_RECORD_SILENT_BANNER=1` as well when the
developer-only recording notice must stay out of the inline transcript during
a screen share. The notice remains available in the Ctrl+O full transcript.
Use `JUNKET_RECORD=<path>` when a test or investigation needs an exact destination.
Recording dumps every byte junket writes and every resize into a framed binary tape.
Replay the tape through the built-in virtual terminal:

```bash
JUNKET_DEBUG_RECORD=1 ./zig-out/bin/junket
JUNKET_RECORD=/tmp/bug.fxtape ./zig-out/bin/junket
./zig-out/bin/junket replay /tmp/bug.fxtape
./zig-out/bin/junket replay /tmp/bug.fxtape --frames
./zig-out/bin/junket replay /tmp/bug.fxtape --json
./zig-out/bin/junket replay /tmp/bug.fxtape --golden out.txt
```

The tape is deterministic — any reviewer can replay it without a TTY, and a golden file can be checked in as a regression test.

### Shared terminal engine (sub-second unit tests)

`src/core/terminal/engine.zig` is the shared bounded text-terminal engine for hosted terminal sessions, recovery, replay, and deterministic rendering tests. `src/ui/resize_tests.zig` drives `TranscriptRuntime` against it in process so resize behavior can be exercised with no fd or timing dependence.

```bash
zig build test                      # runs every VT and resize test
```

When a tmux or tape-based scenario exposes a bug, reproduce it as a Zig unit test in `resize_tests.zig` (or a new sibling) before fixing. The test lands the fix as a regression.

## Benchmarks

There is no benchmark or startup-latency job in this repository. No
workflow runs the benchmark scripts on a pull request or on a push, so
do not wait for a `Startup Latency` check. The recorded numbers live in
`docs/BASELINE.md`.

## Binary Size Observability

There is no binary-size job in this repository. No workflow builds
release targets on a pull request to report a size change or smoke-test
a binary, so do not wait for one. The recorded binary size lives in
`docs/BASELINE.md`.

## Documentation

When adding or changing user-facing behavior, update the documentation this repository owns in the same change:

1. `--help` output via command specs in `src/builtins/commands.zig`
2. `sdk/README.md` if libfx's supported public behavior or setup changes, as `sdk/AGENTS.md` describes
3. `CONTRIBUTING.md` if build steps, development setup, or collaboration rules change

The user manual at github.com/vercel-labs/fx/docs is built from a private repository. When a change makes a page wrong or incomplete, updating the manual is part of the change:

* If you are a member of the `vercel-labs` organization on GitHub, you can fetch the private repository behind github.com/vercel-labs/fx. When you can push to it, update the page there in a companion pull request and link it from this one. A page's source is `apps/marketing/app/(site)/(docs)/docs/<path>/page.mdx`, where `<path>` is the part of its URL after `github.com/vercel-labs/fx/docs/`.

* If you can't push to that repository, add a `## Docs` section to the PR description with the exact change each affected page needs, as `CONTRIBUTING.md` describes, so a maintainer can make it.

Do not move feature descriptions, option lists, or usage examples into `README.md` in place of the manual.

`README.md` is a short introduction that links to `docs/README.md`. Change it only when one of its statements becomes false, such as a command, flag, path, or link it names, or when a change adds a capability as broad as the ones in its feature list. A single new option, command, or environment variable belongs in `--help` and the manual, not in `README.md`.

Do not document intended behavior as if it already exists.

## Releasing

A release starts with a tag on `main`, and the tag must name the version
in `build.zig.zon` (`build.zig.zon:12`). Pushing `v0.1.0` on a tree that
builds `0.1.0` runs `.github/workflows/release.yml`, which builds the
tag's commit for baseline x86_64 (`-Dtarget=x86_64-linux-gnu.2.17
-Dcpu=baseline`), smoke-tests the binary, attaches the bare `junket`
binary, a `junket-<version>-x86_64-linux.tar.gz` with `LICENSE`,
`NOTICE`, and `CHANGELOG.md`, and one `.sha256` file covering both. The
native target is not used on purpose: it emits the runner's AVX-512 and
the artifact then dies with SIGILL on a CPU that lacks it. The release
notes are that version's `CHANGELOG.md` section. A tag that does not
match the version fails before anything is packaged.

To cut one: update `CHANGELOG.md` and `build.zig.zon` in the same change,
merge it, then `git tag -a v<version> -m "Junket <version>"` on the merge
commit and `git push origin v<version>`. Check the run's printed SHA-256
against the downloaded tarball; the workflow does not have a second
verifier.

## Repository and License

The canonical repository is `10xdev4u-alt/junket` on GitHub. All URLs, links, and references to the repo must use `10xdev4u-alt/junket` (not `vercel-labs/fx`, `vercel/fx`, or any other org/owner), except where a document is quoting where the code was forked from. Licensed under Apache-2.0.

## What Not To Do

* Do not add hidden product state that only exists in the live shell

* Do not add a second execution path for the same feature without a clear reason

* Do not commit generated state from `.junket/`, `.zig-cache/`, or `zig-out/`

* Do not add dependencies outside the Zig standard library without discussion
