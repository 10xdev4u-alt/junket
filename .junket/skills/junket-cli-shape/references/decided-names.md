# Decided names

Names the maintainers already settled. Reuse them; don't add another spelling. "Planned" means not built yet: design toward it, but don't tell users to run it.

## Groups and verbs

| Concept | Name | Status |
|---|---|---|
| List verb | `list`, with `ls` in every group | Partly built |
| Remove verb | `remove`, with `rm` in every group | `remove` built, `rm` planned |
| Sessions | One `junket session` group with `list`, `last`, `resume`, `recover`, and `convert`, also reached as `junket sessions`. `junket session <last\|id>` reads one session | Planned as one group |
| Models | `junket model list`, also reached as `junket models` | Planned |

SKILL.md's table "Built today and planned" says what works today.

## Resume

| Spelling | Opens | Status |
|---|---|---|
| `junket -c`, `junket --continue` | The session you last worked in interactively | Keep |
| `junket -r [last\|<id>]`, `junket --resume [last\|<id>]` | One flag in short and long form. With no value, the session picker, the same list as `/resume`. `last` opens the newest saved session, and an ID opens that one | Keep |
| `junket session resume [last\|<id>]` | The newest saved session (also with no value), or an exact one | Keep |
| `junket ask --resume <last\|<id>>` | Same, for one-shot runs | Keep |
| `/resume` | Inside a session | Keep |
| `junket --resume-last`, `junket --resume-<id>`, hidden `junket resume`, the `--id <id>` forms, `junket ask --resume-id`, `--resume --last` | Duplicates of the above | Removed. Each fails with exit 2 and names its replacement |

"Newest" includes sessions `junket ask` created; "where I left off" doesn't, because `junket ask` never records the remembered session.

## Permission mode

| Surface | Name |
|---|---|
| Setting | `permission_mode`: `ask`, `auto`, or `full-access` (legacy `yolo` is read until junket 0.0.18, never written) |
| Flag | `--permission-mode <mode>`, with aliases `--ask`, `--auto`, `--full-access`, `--yolo` |
| Env var | `JUNKET_PERMISSION_MODE` |
| Slash command | `/permissions [ask\|auto\|full-access\|reset]` |
| Read-only view | `junket permissions` |

## Scopes

| Word | Means |
|---|---|
| `--global` | The profile, `~/.junket/settings.json` |
| `--workspace` | This folder's entry in the profile |
| `--project` | A committed file in the repo, only for commands that write one (`junket mcp` and `.mcp.json`) |

Removed. `junket mcp --profile` fails with exit 2 and names `--global`. `/allowlist user` and `/allowlist local` are refused with the usage line, which names `global` and `workspace`.

## Settings and their surfaces

| Concept | Name |
|---|---|
| Settings command | `junket config list\|get\|set\|unset\|schema`; `--global`, `--workspace` (list and get), `--show-origin` |
| Generic per-run override | `junket ask --config key=value`, with the keys `junket config set` takes |
| Sound | `sound.turn_end`, `sound.attention_required`, `sound.max` (the older `notifications.*` is read until junket 0.0.18); `/sound on\|off\|max` and `JUNKET_SOUND` are presets for the group |
| Status line | `status_line.*` (the older `statusLine` is read until junket 0.0.18) |
| Experiments | `experimental.<name>`; none today |
| Home | `JUNKET_HOME` (default `~/.junket`) |
| Test hooks | `JUNKET_TEST_*` |
| Save a default model | `/model` in a session saves it to the profile. `junket config set` refuses the model keys and points there |
| User aliases | `alias.<name>` (planned); there is no `/alias` command until then |

## Accounts

| Concept | Name |
|---|---|
| Sign in, including pasting an AI Gateway key | `junket login [vercel\|codex\|grok]` |
| Paste an AI Gateway API key | `junket login vercel --api-key`; in a session, `/login` offers sign-in or an API key. Removed. `junket setup` fails with exit 2 and names `junket login vercel --api-key`; `/setup` is refused and names `/provider` |
| Choose the active provider | `junket provider <name>`, `/provider` |

## Other

| Concept | Name |
|---|---|
| Shell completion | `junket completion bash\|zsh\|fish` |
| Settings JSON Schema | `junket config schema [--project]`, served at `https://github.com/10xdev4u-alt/junket` and `https://github.com/10xdev4u-alt/junket` |
| MCP servers | `junket mcp` (stays the command) |
| Usage and spend | `junket usage`, `/usage` |
| Terminal rendering counters | `/stats` |
| Exit codes | 0 success, 1 failure, 2 usage error |
| Start a session with a first prompt | `junket "<prompt>"`, one quoted argument; after a resume target, `junket -c "<prompt>"` or `junket -r <id\|last> "<prompt>"` |
| Run one request and exit | `junket ask "<prompt>"`; `-p` and `--print` only point to it |
| Versioned JSON | `--json=v2` when a shape must change |
