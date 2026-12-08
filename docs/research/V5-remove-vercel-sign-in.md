# V5 — Removing the Vercel sign-in and team list

Plan for #57, under #15 / #3. Read at `58fb0d1`. Every citation was checked by
reading the line it names; no live provider traffic was used.

Reachability model: `isHostManaged` is `auth_mode == .host_managed`
(`src/core/auth/auth_runtime.zig:3086`). The interactive app defaults to
`.local` (`src/core/app/app_entry_runtime.zig:79`), and `src/wasm_term_main.zig`
never sets an auth mode, so the `fx-term` WASM TUI takes the local path. The
ACP/WASM cores do set `.host_managed` (`src/wasm_core_main.zig:79`,
`src/napi_core_main.zig:790`); that is the D-20 host route and is untouched.

## 1. User-reachable Vercel sign-in

### 1a. Live paths to remove

WASM TUI `/login` → Vercel device sign-in → team picker. This is the only
interactive Vercel sign-in that runs.

- `src/core/app/app_auth_runtime.zig:542-557` — `runLoginCommand`; the WASM
  branch calls `beginSignIn` at `:555-557`.
- `src/core/app/app_auth_runtime.zig:2952` — `beginSignIn`.
- `src/core/auth/auth_runtime.zig:3747-3752` — `openSignInPicker` and
  `openSignInPickerFromRoot`.
- `src/core/auth/auth_runtime.zig:3785-3809` — `openSignInPickerWithParent`;
  `.fx_login => self.sign_in_flow.start(...)` at `:3793`.
- `src/core/auth/login_flow.zig:865-876` (`SignInRuntime.start`), `:1391`
  `prepareLogin`, `:1418` `completeSignIn`, `:1438-1444` `saveSignIn` (the only
  writer of a saved `fx_login`).
- `src/core/app/app_auth_runtime.zig:1389-1416` — the `.vercel` completion
  consumer, which opens the team picker at `:1407`.
- `src/ui/footer/picker_presentation.zig:638` (`Sign in with Vercel`), `:469-474`
  (`vercelOpenLabel`), `:651` device page.
- `src/core/auth/auth_runtime.zig:2408` — `.login => "Sign in with Vercel"`.

`junket teams`:

- `src/core/cli/cli_surface.zig:929` dispatch, `:2221-2312` handler, `:2244`
  `login_flow.runTeams`.
- `src/core/auth/login_flow.zig:1712-1741` `runTeams`, `:1749-1771`
  `loadTeamSelection`, `:2271-2400` `fetchTeams*` / `parseTeamsPage`,
  `:2438-2545` `selectTeam*` and the picker, endpoint `:36`
  `https://api.vercel.com/v2/teams`.
- `src/core/cli/cli_surface.zig:1310` `CliTeamValidationContext`, `:1332`
  `gatewayReadyForTeams`, `:1341` `validateCliTeamCredential`, `:1500`,
  `:1508`, `:2262-2292`.

Attached team state on a saved session. A saved `fx_login` requires a team
(`src/core/auth/credentials.zig:252-257`), so removing sign-in strands surfaces
that only sign-in could repair:

- `src/core/auth/auth_runtime.zig:2610-2618` — `.fx_login` help: "Run /login to
  repair this source".
- `src/core/cli/doctor_probes.zig:739`, `:1029` — "`junket teams`" as the fix.
- `src/core/output/output_contracts.zig:3233` and
  `src/ui/footer/model_menu_presentation.zig:427` — "Choose a Vercel team to
  load its private models."

Team copy that sign-in produces: `src/core/app/app_auth_runtime.zig:176-177`,
`:204`, `:267`, `:1401`, `:1411`, `:2419`, `:2478`, `:2489`, `:2551-2552`,
`:2692`, `:2795`, `:2847`, `:2856`; `src/core/agent/runtime/orchestrator.zig:6477-6491`;
`src/core/cli/cli_surface.zig:2084-2092`; `src/builtins/commands.zig:492`.

### 1b. Dead Vercel branches to delete

These cannot run, but they keep Vercel types alive:

- `src/core/cli/cli_surface.zig:1479` — `.gateway => login_flow.runLogin(...)`
  is unreachable: `parseLoginProvider` / `parseLoginArgs` use
  `provider_catalog.parse` (`:299-303`, `:315-336`), which returns null for
  `vercel`, `gateway`, and `ai-gateway`
  (`src/core/auth/provider_catalog.zig:119-121`). `runLogin`
  (`login_flow.zig:1531-1598`) and `cli_surface.zig:2084-2092` are dead with it.
- Staged picker "Change team": `auth_runtime.zig:857`, `:871`, `:2044`,
  `:2171-2230`, `:2282`, `:2351`, `:2361-2378`, `:2414`, `:2436-2461`,
  `:3407-3425`, `:3550`, `:3611-3646`, `:3813-3850`, `:4135-4205`. Only
  `openSetupHub` opens the staged `.auth_picker`, and it has no production
  caller.
- Inline `/provider` team column: `src/core/app/provider_picker_runtime.zig:445-449`,
  `:467-470`, `:559`, `:609-643`, `:797-826`. Unreachable because
  `providerMethods(.gateway)` is empty and the gateway is excluded from
  `entries` (`src/core/auth/provider_picker_catalog.zig:159-165`,
  `provider_catalog.zig:20-46`).
- `src/core/app/app_auth_runtime.zig:1226`, `:1231`, `:2265`, `:2435-2900`.
- CLI `.teams` residue: `src/core/slash_commands/command_specs.zig:24`,
  `src/builtins/commands.zig:489-492`, `:651`, `cli_surface.zig:112`,
  `:1319-1362`.
- Team picker strings: `picker_presentation.zig:21-22`, `:36-50`, `:90`, `:98`,
  `:210-242`.

## 2. What must stay (D-19 and D-20)

Do not touch these; they are host-managed-gateway dependencies, not sign-in.

D-20, gateway as a host route (`docs/DECISIONS.md:308`):

- `src/core/config/model_provider.zig` — `ProviderId.gateway` (`:9`, `:22`),
  `parse("gateway")` (`:123-127`), `hostManagesRoute` (`:164-166`),
  `authorizesCredential(.gateway, .fx_login)` (`:178-186`).
- `src/core/auth/provider_catalog.zig` — `gateway_entry` (`:83-98`),
  `find(.gateway)` (`:107-108`), and `parse` returning null for the names
  (`:74-84`).
- `src/core/gateway/provider_set.zig:16`, `:157`;
  `src/core/gateway/provider_bundle_testing.zig:243`; `src/main.zig:2535`;
  `src/napi_core_main.zig:737`; `src/wasm_core_main.zig:104`;
  `src/acp/server.zig:722-728`.
- `Bundle.AuthStrategy.vercel` — written at those sites, never read. Leave it.
- `src/core/app/app_auth_runtime.zig:543-546` and
  `src/core/cli/cli_surface.zig:2042-2044` — the `host_managed` guard. This is
  D-20 behaviour and stays verbatim.

D-19, wire identity (`docs/DECISIONS.md:260`): `originator=fx`,
`x-grok-client-identifier=fx`, `referrer=fx`, `com.vercel.*`,
`extern "fx"`. None are in the sign-in path.

Saved-session compatibility:

- `credentials.Source.fx_login` and the `CatalogAuthenticatedSource.fx_login`
  mapping: `credentials.zig:43-84`, `:252-257`, `:534-564`, `:623`, `:649-668`,
  `:677-680`, `:758`, `:787`, `:941`, `:1267-1280`.
- `src/core/auth/oauth_session.zig` in full: `issuer` (`:22`),
  `kept_team_file_name` (`:30`), save/load, `:1027-1034`, `:1080`
  `loadKeptTeam`, host store/keychain paths, keychain deferral
  (`startup_state.zig:679-689`).
- Logout and revocation: `login_flow.zig:1783-1930`, pending revocation
  `.fx_login`, `auth_runtime.zig:1401`, `:1506`, `auth_transition.zig:49`,
  `:71-96`.
- `auth_transition.SignInCompletionAction.vercel` (`:170-196`) stays; it is
  keyed on `ProviderId.gateway`, not the sign-in payload. Only
  `login_flow.SignInCompletion.vercel` goes.
- `types.validGatewayTeam` / `displayGatewayTeam`
  (`src/core/shared/types.zig:2888-2904`).
- `oauth.zig` and `browser_callback.zig`.
- `startup_state.gatewayTeam` (`:198-201`) and `gatewayTeamStatus`
  (`auth_runtime.zig:2787`).

Out of scope: `src/core/runner/vercel/*`, `setup_host.zig` "Vercel team"
prompts, `sandbox_team` settings, `src/core/app/usage_host.zig:25`, and
`tests/evals/live-vercel-runner.ts`. None call `login_flow` team code.

## 3. Edit order

Leaf first, so each step deletes only unreachable code. Tests change in the
same step as the code they cover; `zig build test` is green after each.

Step 1 — delete `junket teams`:

- `cli_surface.zig`: `.teams` parse arm (`:929`), `teams:` field (`:112`), the
  `.teams =>` handler (`:2221-2312`), `CliTeamValidationContext` (`:1310-1330`),
  `gatewayReadyForTeams` (`:1332-1339`), `validateCliTeamCredential`
  (`:1341-1349`), `:1500`, `:1508`, the comments at `:1319-1362`. Keep
  `StdoutHangupWatch` (used at `:1224`, `:1233`, `:1660`).
- `command_specs.zig:24` — drop `teams` from `TopLevelKind`.
- `commands.zig:489-492`, `:651` — drop the registration and help row.
- Tests: `command_specs.zig:2528`, `:2602`; `tests/e2e/cli.test.ts:86`,
  `:1634-2500`, `:10633-10714`;
  `tests/tla/drivers/cli_hangup/cli_hangup.test.ts:937-962`;
  `tests/e2e/tui-auth-source-selection.test.ts:2837`, `:5072`, `:5121`,
  `:10396-10480`; `tests/e2e/doctor.test.ts:251`.

Step 2 — retire the WASM `/login` Vercel entry point:

- `auth_runtime.zig:3785-3809`: `.fx_login` no longer starts a sign-in.
  Delete the Vercel call in `openSignInPickerFromRoot` (`:3751-3752`) and
  `openSignInPicker` (`:3747-3748`), or point them at one explicit failure.
- `app_auth_runtime.zig:555-557`: the WASM branch writes the new unavailable
  notice (§4) instead of `beginSignIn`.
- Update `tests/e2e/tui-auth-source-selection.test.ts:2985`, `:3143-3158`,
  `:3519-3525`, `:8500`, and the fake-login fixtures at `:278`.

Step 3 — delete the team surfaces, now unreachable:

- `app_auth_runtime.zig`: `.vercel` completion arm (`:1389-1416`),
  `applyPickerChoice` team cases (`:1226`, `:1231`), `:2265`, the teams block
  `:2435-2900`, team branches in `writeLoginError` (`:3454-3457`), team copy
  from §1a, tests `:286-389`, `:4751-5011`, `:4789`, `:5647`.
- `provider_picker_runtime.zig:445-449`, `:467-470`, `:559`, `:643`, `:797-826`,
  `:1020`.
- `auth_runtime.zig`: `PickerStage.change_team` / `.team`, `Choice.team`,
  `PickerView` team fields (`:2271-2489`), `TeamListPurpose` / `TeamListTask` /
  `GatewayTeamCheck` (`:2044-2230`), `beginTeamList` / `takeTeamList`
  (`:3407-3425`), `openTeamPicker` (`:3611`), `openTeamSignIn` (`:3813`),
  transitions (`:4135-4205`), tests `:6346-6641`.
- `picker_presentation.zig`: team query/header (`:21-50`), `.change_team` /
  `.login` labels (`:90`, `:98`), team rows (`:210-242`), `vercelOpenLabel`
  (`:469-474`), `Sign in with Vercel` (`:638`); tests `:2441`, `:2474-2479`,
  `:2628-2655`, `:2753`, `:2791`.
- Delete `src/core/team_readiness/team_readiness.zig`, its imports
  (`login_flow.zig:24`, `auth_runtime.zig:15`, `app_auth_runtime.zig:16`,
  `provider_picker_runtime.zig:14`, `sign_in_trace.zig:32`,
  `cli_surface.zig:32`, `main.zig:6151`, `src/unit_test_files.zig:582`),
  `scripts/check-team-readiness-boundary.sh`,
  `scripts/check_boundaries.py:498-500`, `tests/tla/team_readiness/`,
  `tests/tla/README.md:68`.

Step 4 — delete the `login_flow` sign-in and team internals:

- Remove `teams_endpoint` and the team constants (`:36-46`), `Team` /
  `SelectedTeam` / `TeamSelection` (`:76-187`), `TeamChecker` / `checkTeams*`
  (`:189-526`), `TeamValidator` / `validateAndSelectTeam` (`:536-567`),
  `SignInCompletion.vercel` (`:589-610`; the `deinit` reset sentinel becomes
  `undefined`, matching `TeamSignInRequest.deinit` at `auth_runtime.zig:2101`),
  `TeamSignInOptions` / `withTeamQuery` / `addTeamToDevice` (`:712-780`),
  `startTeamSignIn` / `completeTeamSignIn` / `saveTeamSignIn`
  (`:886-1502`), `runLogin` (`:1531-1598`), `keepUnsavedLogin` /
  `savedLoginTeam` / `startingTeam` / `take_login_session` (`:1603-1710`),
  `runTeams` / `loadTeamSelection` / `selectedTeamText` (`:1712-1771`),
  `fetchTeams*` / `parseTeams*` / `selectTeam*` / `pickTeamFromLines` /
  `teamPickerRow` / `selectTeamInteractive` / `canUseInteractiveTeamPicker`
  (`:2271-2553`).
- Update the three peer `saveSignIn` switches that list `.vercel`:
  `chatgpt_oauth.zig:320`, `grok_oauth.zig:340`, `google_oauth.zig:502`; and
  `DiscardedSignIn.ofCompletion` (`login_flow.zig:801-811`).
- `cli_surface.zig:1479`: `.gateway => return error.VercelLoginRetired`, keeping
  the switch exhaustive, plus a test that `junket login vercel` is a usage
  failure.
- Keep `pickRow` / `renderPickerRows` / `pickerFrame` / `pickerLine` only if
  `pickRow` is still used by `pickLoginProviderDefault` (`cli_surface.zig:353-363`).
- Tests: `login_flow.zig:429-526`, `:3046-3358`, `:3753-4260`, `:5236-5243`;
  `auth_transition.zig:254-330`; `credentials.zig:1303-1316`.

Step 5 — copy sweep. Apply §4 and update every assertion that compares those
strings: `credentials.zig:309-310`, `:1304-1316`; `auth_runtime.zig:5733`,
`:5768-5769`; `tests/e2e/cli.test.ts:86`; `tests/e2e/acp.test.ts:15931`;
`tests/e2e/tui-auth-source-selection.test.ts`.

Step 6 — full sweep. `grep -rn "vercel\|Vercel" src --include=*.zig` and confirm
every remaining hit is on the §2 keep-list or in a test fixture that builds a
saved session. Then sweep `tests/e2e/{cli,acp,doctor,config-persistence,tui-slash-menu,tui-render-replay,tui-render-stress,tui-compaction-activity,web-fetch-permission-progress,web-search-permission-progress,auth-refresh}.test.ts`.

## 4. Replacement copy

The current CLI string is already wrong: it tells users to run
`junket login vercel --api-key`, which `parseLoginArgs` rejects
(`cli_surface.zig:328-333`).

- `credentials.missing_credential_message` (`credentials.zig:296`):
  "junket needs access to Vercel AI Gateway. Set AI_GATEWAY_API_KEY, or run
  junket login to sign in with Google, Codex, or Grok."
- `credentials.missing_interactive_credential_message` (`:297`):
  "junket needs access to Vercel AI Gateway. Set AI_GATEWAY_API_KEY, or run
  /provider to choose a provider and how it signs in."
- `auth_runtime.zig:2610-2618` (`.fx_login`): CLI — "The saved Vercel AI
  Gateway session could not be loaded. Set AI_GATEWAY_API_KEY, or run junket
  logout to remove it; no other credential was selected." Interactive — same
  with `/logout`.
- `doctor_probes.zig:739`, `:1029`: replace "junket teams" with "set
  AI_GATEWAY_API_KEY".
- `output_contracts.zig:3233`, `model_menu_presentation.zig:427`: "This saved
  Vercel AI Gateway session has no team, so only public models load. Set
  AI_GATEWAY_API_KEY for private models."
- `provider_catalog.zig:92`: "AI Gateway billing and API keys".
- `app_auth_runtime.zig:3452-3458`: delete the `.fx_login` tail; keep
  `else => "Sign-in failed. The current credential is unchanged."`
- `orchestrator.zig:6477-6491`: delete the "Wrong team? … choose another team"
  sentence; keep the team name for diagnostics.
- New WASM notice (replaces `:555-557`): "This build cannot sign in to Vercel.
  Set JUNKET_API_KEY through createFxTerminal(), or AI_GATEWAY_API_KEY for the
  gateway."

## 5. Risks

1. A saved `fx_login` becomes unrepairable and undeletable. `junket login
   vercel`, `junket logout vercel`, and `/logout vercel` are rejected
   (`cli_surface.zig:388-391`, `app_auth_runtime.zig:4204-4209`), and
   `logout_usage` / `slug_choices` exclude the gateway. Today `/login` can
   replace the session; after this change it cannot. Companion fix: admit
   `gateway` to the logout provider set only, so `junket logout gateway` and
   `/logout gateway` call the existing `login_flow.logout(.gateway, ...)`
   (`login_flow.zig:1783-1805`).
2. Refresh still reaches `vercel.com`. `oauth_session.issuer` (`:22`) is the
   refresh base for saved sessions. Sign-in no longer reaches it, but a legacy
   session's token refresh does. Scope the acceptance check to the sign-in
   paths, or accept the refresh call explicitly.
3. The host-managed route and `.fx_login` share `ProviderId.gateway` and
   `authorizesCredential` (`model_provider.zig:178-186`). Keep the enum, the
   null-from-`parse` boundary, and `find(.gateway)`.
4. Removing `SignInCompletion.vercel` is the only atomic edit. Do not delete
   the variant before Step 4.
5. `junket provider gateway` still prepares a credential; `.subscription` is
   false for it (`cli_surface.zig:1697`). Acceptable under D-20; cover it with
   one test so it does not start a sign-in later.
6. Sandbox and remote-runner "Vercel team" copy is a different feature
   (`src/core/runner/setup_host.zig:587-809`, `settings_keys.zig:227`,
   `config_runtime.zig:95`). A global copy sweep must not rewrite it.
7. Teamless saved sessions degrade to public-only
   (`credentials.zig:252-257`, `oauth_session.zig:1080`). §4 explains the new
   copy.
8. Boundary checks and TLA are coupled to `team_readiness`. Delete
   `scripts/check_boundaries.py:498-500`,
   `scripts/check-team-readiness-boundary.sh`, `tests/tla/README.md:68`,
   `main.zig:6151`, and `src/unit_test_files.zig:582` with the module.
9. `junket usage` still calls `api.vercel.com` (`usage_host.zig:25`). It is
   credits, not sign-in, and is tracked by #56.
