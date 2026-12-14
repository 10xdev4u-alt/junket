// e2e-matrix
import { afterEach, describe, expect, test } from "bun:test";
import { createConfiguredProviderFixture, completion as configuredCompletion, toolCompletion as configuredToolCompletion } from "./fixtures/chat-completions";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JUNKET_BIN, runFx } from "../evals/eval-helpers";
import { savedSessionIds, sessionDir, storeRoot } from "./saved-sessions";
import { readStatusPanel } from "./info-panel";
import {
  composerContains,
  FAKE_GATEWAY_MODEL,
  hasEmptyComposer,
  startFakeGateway,
  TmuxSession,
  tmuxAvailable,
  turnSettled,
  shellQuote,
} from "./tmux-helpers";

const TIMEOUT = 20_000;
const NO_AUTH = {
  AI_GATEWAY_API_KEY: "",
  VERCEL_OIDC_TOKEN: "",
  JUNKET_MODEL: undefined,
  NO_COLOR: "1",
};

const serialTest = test.serial;

/** The names of the checks `junket doctor --json` failed, in order. */
function failedDoctorChecks(stdout: string): string[] {
  return JSON.parse(stdout).checks
    .filter((check: { status: string }) => check.status === "fail")
    .map((check: { name: string }) => check.name);
}
const SELECTED_COMPLETION_SGR = "\x1b[1m\x1b[38;5;255m";

function selectedModelStageRow(paneEscapes: string, label: string): string | null {
  return paneEscapes.split("\n").find((line) => {
    const visible = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").trim();
    return line.includes(SELECTED_COMPLETION_SGR) && visible === label;
  }) ?? null;
}

async function waitForSelectedModelStage(
  active: TmuxSession,
  label: string,
  timeoutMs: number,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last: string | null = null;
  while (Date.now() < deadline) {
    last = selectedModelStageRow(await active.capturePaneEscapes(), label);
    if (last !== null) return last;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for selected model option ${label}; last=${last}`);
}

async function disablePromptHistory(
  session: TmuxSession,
  settingsPath: string,
): Promise<void> {
  await session.sendText("/settings");
  await session.waitForText("←→ change", TIMEOUT);
  await session.sendLiteral("prompt history");
  await session.waitForPane(
    (pane) => pane.includes("Prompt history") && !pane.includes("Status line context"),
    TIMEOUT,
  );
  await session.sendKeys("Left");
  const deadline = Date.now() + TIMEOUT;
  let enabled: unknown;
  while (Date.now() < deadline) {
    if (existsSync(settingsPath)) {
      enabled = JSON.parse(readFileSync(settingsPath, "utf8")).prompt_history?.enabled;
      if (enabled === false) break;
    }
    await Bun.sleep(25);
  }
  if (enabled !== false) throw new Error("Timed out disabling prompt history");
  await session.sendKeys("Escape");
  await session.waitForPane(
    (pane) => hasEmptyComposer(pane) && !pane.includes("←→ change"),
    TIMEOUT,
  );
}

function tree(root: string, relative = ""): string[] {
  const path = relative ? join(root, relative) : root;
  const entries = readdirSync(path, { withFileTypes: true });
  const result: string[] = [];
  for (const entry of entries) {
    const child = relative ? join(relative, entry.name) : entry.name;
    result.push(child);
    if (entry.isDirectory()) result.push(...tree(root, child));
  }
  return result.sort();
}

function migrationSnapshotPath(home: string, field: string): string {
  const backups = join(home, ".junket", "backups");
  const name = `settings.json.preference-migration.${field}.json`;
  expect(readdirSync(backups)).toContain(name);
  return join(backups, name);
}

function clearedPaneWithoutAllowlistRules(pane: string): boolean {
  return (
    hasEmptyComposer(pane) &&
    !pane.match(/[*✓!✗⊘i] allowlist:/) &&
    !pane.includes("user *")
  );
}

describe.skipIf(!tmuxAvailable())("config persistence", () => {
  let session: TmuxSession | null = null;
  let secondSession: TmuxSession | null = null;

  afterEach(async () => {
    await session?.kill();
    await secondSession?.kill();
    session = null;
    secondSession = null;
  });

  serialTest("a profile folder other users can write is tightened, loaded, and noted once", async () => {
    const root = mkdtempSync(join(tmpdir(), "fx-loose-profile-"));
    const gateway = startFakeGateway([]);
    try {
      const home = join(root, "home");
      const workspace = join(root, "workspace");
      const profile = join(home, ".junket");
      const settingsPath = join(profile, "settings.json");
      mkdirSync(profile, { recursive: true });
      mkdirSync(workspace);
      // What `mkdir ~/.junket` and an editor leave behind under umask 0002.
      chmodSync(profile, 0o775);
      writeFileSync(settingsPath, JSON.stringify({ permission_mode: "auto" }) + "\n");
      chmodSync(settingsPath, 0o664);
      const env = {
        ...NO_AUTH,
        HOME: home,
        AI_GATEWAY_API_KEY: "test-key",
        JUNKET_GATEWAY_BASE_URL: gateway.baseUrl,
        JUNKET_GATEWAY_CHAT_URL: gateway.chatUrl,
        JUNKET_MODEL: FAKE_GATEWAY_MODEL,
      };
      const launch = async (label: string) => {
        const stderrPath = join(root, `${label}-stderr.log`);
        session = await TmuxSession.create({ cwd: workspace, env, stderrPath });
        await session.waitForComposer(TIMEOUT);
        await Bun.sleep(300);
        const pane = await session.captureFullScrollback();
        await session.kill();
        session = null;
        expect(readFileSync(stderrPath, "utf8")).toBe("");
        return pane;
      };

      const first = await launch("first");
      expect(first).toContain("note: Other users could write to ~/.junket");
      // The settings loaded, so nothing reports a configuration issue.
      expect(first).not.toContain("configuration issue");
      // No one else can write to either any more.
      expect(statSync(profile).mode & 0o022).toBe(0);
      expect(statSync(settingsPath).mode & 0o022).toBe(0);

      const second = await launch("second");
      expect(second).not.toContain("Other users could write");
      expect(second).not.toContain("configuration issue");
    } finally {
      await session?.kill();
      session = null;
      gateway.stop();
      rmSync(root, { recursive: true, force: true });
    }
  }, TIMEOUT * 3);

  serialTest("configured provider interactive unsafe profile permits inspection but blocks model sends", async () => {
    const fixture = createConfiguredProviderFixture();
    const profile = join(fixture.home, ".junket");
    const target = join(fixture.home, "profile-target");
    try {
      renameSync(profile, target);
      symlinkSync(target, profile);
      session = await TmuxSession.create({ cwd: fixture.workspace, env: fixture.env });
      await session.waitForComposer(TIMEOUT);
      await session.sendText("must not send with an unreadable profile");
      await session.waitForText("restart junket before sending a message", TIMEOUT);
      expect(fixture.requests).toHaveLength(0);
      rmSync(profile);
      renameSync(target, profile);
      await session.sendKeys("C-u");
      await session.sendText("must still not send until restart");
      await Bun.sleep(300);
      await session.kill();
      session = null;
      expect(fixture.requests).toHaveLength(0);
    } finally {
      await session?.kill();
      session = null;
      fixture.close();
    }
  }, TIMEOUT * 2);

  serialTest("configured provider interactive resume isolates keys and honors process selection", async () => {
    const fixture = createConfiguredProviderFixture();
    try {
      (fixture.settings.providers.local as any).auth = { type: "bearer", env: "JUNKET_TEST_LOCAL_TOKEN" };
      fixture.save();
      const env = { ...fixture.env, JUNKET_TEST_LOCAL_TOKEN: "local-only-token" };
      // A session keeps a --provider flag; JUNKET_PROVIDER applies to one run.
      const created = await runFx(["ask", "--json", "--provider", "remote", "remember remote"], { cwd: fixture.workspace, env });
      if (created.code !== 0) throw new Error(created.stdout + created.stderr);
      const id = JSON.parse(created.stdout).session_id;
      for (const [index, override] of [undefined, "local"].entries()) {
        session = await TmuxSession.create({ cmd: `${JSON.stringify(JUNKET_BIN)} --resume ${JSON.stringify(id)}`, cwd: fixture.workspace, env: { ...env, JUNKET_PROVIDER: override } });
        await session.waitForComposer(TIMEOUT);
        await session.sendText(`resume check ${index}`);
        await session.waitForPane((pane) => pane.includes("local reply") && hasEmptyComposer(pane) && turnSettled(pane), TIMEOUT);
        const until = Date.now() + TIMEOUT;
        while (fixture.requests.length < index + 2 && Date.now() < until) await Bun.sleep(20);
        expect(fixture.requests).toHaveLength(index + 2);
        expect(fixture.requests[index + 1].authorization).toBe(override ? "Bearer local-only-token" : "Bearer own-provider-token");
        expect(fixture.requests[index + 1].body.model).toBe(override ? "local-model" : "remote-model");
        expect(await session.captureFullScrollbackEscapes()).toContain(`resume check ${index}`);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;
      }
    } finally {
      await session?.kill();
      session = null;
      fixture.close();
    }
  }, TIMEOUT * 3);

  serialTest("configured provider interactive resume cannot borrow a key when its own is missing", async () => {
    const fixture = createConfiguredProviderFixture();
    try {
      (fixture.settings.providers.local as any).auth = { type: "bearer", env: "JUNKET_TEST_LOCAL_TOKEN" };
      fixture.save();
      const env = { ...fixture.env, JUNKET_TEST_LOCAL_TOKEN: "local-only-token" };
      // A session keeps a --provider flag; JUNKET_PROVIDER applies to one run.
      const created = await runFx(["ask", "--json", "--provider", "remote", "remember remote"], { cwd: fixture.workspace, env });
      if (created.code !== 0) throw new Error(created.stdout + created.stderr);
      const id = JSON.parse(created.stdout).session_id;
      session = await TmuxSession.create({ cmd: `${JSON.stringify(JUNKET_BIN)} --resume ${JSON.stringify(id)}`, cwd: fixture.workspace, env: { ...env, JUNKET_TEST_PROVIDER_TOKEN: undefined } });
      await session.waitForText("Configured provider authentication is unavailable", TIMEOUT);
      await session.waitForComposer(TIMEOUT);
      await session.sendText("must not send with the startup key");
      await Bun.sleep(500);
      expect(fixture.requests).toHaveLength(1);
      expect(await session.captureFullScrollback()).not.toContain("Connect ChatGPT");
      await session.kill();
      session = null;
    } finally {
      await session?.kill();
      session = null;
      fixture.close();
    }
  }, TIMEOUT * 2);

  serialTest("configured provider interactive chat and compaction stay on the local connection", async () => {
    let replies = 0;
    let read = false;
    const fixture = createConfiguredProviderFixture(body => {
      if (!body.tools?.length) return configuredCompletion(body.model, "provider summary");
      // The first turn reads a file, so compaction has work to summarize.
      if (!read) {
        read = true;
        return configuredToolCompletion(body.model, "read_file", { path: "notes.txt" }, "local-read");
      }
      return configuredCompletion(body.model, `local reply ${++replies}`);
    });
    writeFileSync(join(fixture.workspace, "notes.txt"), "notes\n");
    fixture.settings.providers.local.model_metadata["local-model"].context_window = 65536;
    fixture.settings.providers.local.model_metadata["local-model"].max_output_tokens = 4096;
    fixture.save();
    const stderrPath = join(fixture.home, "stderr.log");
    try {
      session = await TmuxSession.create({ cwd: fixture.workspace, env: fixture.env, stderrPath });
      await session.waitForComposer(TIMEOUT);
      for (let turn = 1; turn <= 5; turn++) {
        await session.sendText("remember context " + "detail ".repeat(500));
        await session.waitForPane((pane) => pane.includes(`local reply ${turn}`) && hasEmptyComposer(pane) && turnSettled(pane), TIMEOUT);
      }
      expect(fixture.requests).toHaveLength(6);
      const status = await readStatusPanel(session, TIMEOUT);
      expect(status.fields.Provider).toBe("local");
      expect(status.fields["Endpoint (configured)"]).toBe(fixture.settings.providers.local.base_url);
      await session.waitForComposer(TIMEOUT);
      await session.sendText("/compact");
      const until = Date.now() + TIMEOUT;
      let committed = false;
      while (Date.now() < until) {
        // The summary is saved inline on the session's compaction line.
        if (existsSync(storeRoot(fixture.home))) committed = savedSessionIds(fixture.home).some(id => {
          const log = join(sessionDir(fixture.home, id), "log.jsonl");
          return existsSync(log) && readFileSync(log, "utf8").includes("provider summary");
        });
        if (committed) break;
        await Bun.sleep(25);
      }
      if (!committed) throw new Error(`compaction did not commit; requests=${JSON.stringify(fixture.requests.map(request => ({ bytes: JSON.stringify(request.body).length, tools: request.body.tools?.length, messageBytes: JSON.stringify(request.body.messages).length })))}\n${(await session.captureFullScrollback()).slice(-1500)}`);
      expect(fixture.requests.length).toBeGreaterThanOrEqual(7);
      expect(fixture.requests.every(request => request.authorization === null && request.path === "/v1/chat/completions")).toBe(true);
      const scrollback = await session.captureFullScrollbackEscapes();
      expect(scrollback).toContain("local reply");
      await session.sendText("/quit");
      await session.waitForSessionEnd(TIMEOUT);
      session = null;
      expect(readFileSync(stderrPath, "utf8")).toBe("");
    } finally {
      await session?.kill();
      session = null;
      fixture.close();
    }
  }, TIMEOUT * 3);

  serialTest(
    "user preferences migrate globally and load in another project",
    async () => {
      const fixture = createConfiguredProviderFixture();
      fixture.settings.providers.local.model_metadata["anthropic/claude-opus-4.7"] = {
        context_window: 262144,
        max_output_tokens: 8192,
        supports_tool_use: true,
        reasoning_efforts: {
          high: { reasoning_effort: "high" },
        },
      };
      fixture.settings.providers.local.model_metadata["local-alt"] = {
        context_window: 262144,
        max_output_tokens: 8192,
        supports_tool_use: true,
      };
      fixture.save();
      const home = fixture.home;
      const workspaceA = fixture.workspace;
      const workspaceB = join(home, "workspace-b");
      const stderrAPath = join(home, "stderr-a.log");
      const stderrBPath = join(home, "stderr-b.log");
      mkdirSync(workspaceB);
      const workspaceARoot = realpathSync(workspaceA);
      const workspaceBRoot = realpathSync(workspaceB);
      const projectABytes = "{\"project_future\":{\"name\":\"a\"}}\n";
      const projectBBytes = "{\"project_future\":{\"name\":\"b\"}}\n";
      writeFileSync(join(workspaceA, ".junket.json"), projectABytes);
      writeFileSync(join(workspaceB, ".junket.json"), projectBBytes);
      const settingsPath = fixture.settingsPath;
      const legacy = JSON.parse(readFileSync(settingsPath, "utf8"));
      legacy.future_global = { nested: "preserve-me" };
      legacy.workspaces = {
        [workspaceARoot]: {
          permission_mode: "ask",
          effort: "low",
          prompt_history: { enabled: true, future: "keep-a-history" },
          status_line: {
            sandbox: false,
            context: false,
            session: false,
            workspace: false,
            future: "keep-a-status",
          },
          future_workspace: { nested: "a" },
        },
        [workspaceBRoot]: {
          permission_mode: "ask",
          effort: "high",
          prompt_history: { enabled: true, future: "keep-b-history" },
          status_line: {
            sandbox: false,
            context: false,
            session: false,
            workspace: false,
            future: "keep-b-status",
          },
          future_workspace: { nested: "b" },
        },
      };
      writeFileSync(settingsPath, JSON.stringify(legacy) + "\n", { mode: 0o600 });

      try {
        session = await TmuxSession.create({
          cwd: workspaceARoot,
          env: fixture.env,
          stderrPath: stderrAPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        await session.sendKeys("BTab");
        await session.waitForText("auto ·", TIMEOUT);
        await session.sendLiteral("/model opus");
        await session.waitForText("anthropic/claude-opus-4.7", TIMEOUT);
        const beforeModelCommit = JSON.parse(readFileSync(settingsPath, "utf8"));
        expect(beforeModelCommit).not.toHaveProperty("model");
        // The migrated override's effort is not one this model lists; the
        // first row is the model's default effort.
        await session.sendKeys("Enter");
        await session.waitForText("default", TIMEOUT);
        await session.sendKeys("Down");
        await session.sendKeys("Enter");
        await session.waitForText("* Switched to anthropic/claude-opus-4.7", TIMEOUT);
        await session.sendText("/statusline context");
        await session.waitForText("* statusline: context:", TIMEOUT);
        await session.sendText("/statusline session");
        await session.waitForText("* statusline: session:", TIMEOUT);
        await session.sendText("/statusline workspace");
        await session.waitForText("* statusline: workspace:", TIMEOUT);
        await disablePromptHistory(session, settingsPath);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        const stored = JSON.parse(readFileSync(settingsPath, "utf8"));
        expect(stored.models.local).toBe("anthropic/claude-opus-4.7");
        expect(stored.permission_mode).toBe("auto");
        expect(stored.effort).toBe("auto");
        expect(stored.prompt_history).toMatchObject({ enabled: false });
        expect(stored.status_line).toMatchObject({
          context: true,
          session: true,
          workspace: true,
        });
        expect(stored.future_global).toEqual({ nested: "preserve-me" });
        for (const [workspaceRoot, futureWorkspace, historyFuture, statusFuture] of [
          [workspaceARoot, "a", "keep-a-history", "keep-a-status"],
          [workspaceBRoot, "b", "keep-b-history", "keep-b-status"],
        ] as const) {
          const override = stored.workspaces[workspaceRoot];
          expect(override).not.toHaveProperty("permission_mode");
          expect(override).not.toHaveProperty("effort");
          expect(override.prompt_history).toEqual({ future: historyFuture });
          expect(override.status_line).toEqual({ sandbox: false, workspace: false, future: statusFuture });
          expect(override.future_workspace).toEqual({ nested: futureWorkspace });
        }
        expect(readFileSync(join(workspaceA, ".junket.json"), "utf8")).toBe(projectABytes);
        expect(readFileSync(join(workspaceB, ".junket.json"), "utf8")).toBe(projectBBytes);

        const migrationSnapshots = [
          "permission_mode",
          "effort",
          "prompt_history_enabled",
          "statusline_context",
          "statusline_session",
        ].map((field) => migrationSnapshotPath(home, field));
        for (const snapshotPath of migrationSnapshots) {
          expect(statSync(snapshotPath).mode & 0o777).toBe(0o600);
        }

        session = await TmuxSession.create({
          cwd: workspaceBRoot,
          env: fixture.env,
          stderrPath: stderrBPath,
        });
        const startup = await session.waitForText("auto · opus 4.7", TIMEOUT);
        expect(startup).not.toContain("adaptive");
        expect(startup).not.toContain("⚡︎ fast");
        await session.sendText("/settings");
        const pane = await session.waitForText("←→ change", TIMEOUT);
        expect(pane).toContain("anthropic/claude-opus-4.7");
        expect(pane).toContain("Prompt history");
        await session.sendKeys("Escape");
        await session.waitForPane(
          (current) =>
            hasEmptyComposer(current) && !current.includes("←→ change"),
          TIMEOUT,
        );
        await session.sendText("/statusline");
        const statusline = await session.waitForText("Context  ", TIMEOUT);
        expect(statusline).toContain("Status line");
        expect(statusline).not.toContain("Sandbox");
        expect(statusline).toContain("Context");
        expect(statusline).toContain("Session");
        expect(statusline).toContain("off  on");
        await session.sendKeys("Escape");
        await session.waitForComposer(TIMEOUT);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        session = await TmuxSession.create({
          cwd: workspaceBRoot,
          env: {
            ...fixture.env,
            JUNKET_MODEL: "local-alt",
          },
          stderrPath: stderrBPath,
        });
        await session.waitForText("local-alt", TIMEOUT);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        const afterOverride = JSON.parse(readFileSync(settingsPath, "utf8"));
        expect(afterOverride.models.local).toBe("anthropic/claude-opus-4.7");
        expect(readFileSync(stderrAPath, "utf8")).toBe("");
        expect(readFileSync(stderrBPath, "utf8")).toBe("");
      } finally {
        await session?.kill();
        session = null;
        fixture.close();
      }
    },
    120_000,
  );

  serialTest(
    "unscoped allowlist stays local while explicit user rules cross projects",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-config-permission-scopes-"));
      try {
        const home = join(root, "home");
        const workspaceA = join(root, "workspace-a");
        const workspaceB = join(root, "workspace-b");
        const stderrAPath = join(root, "stderr-a.log");
        const stderrBPath = join(root, "stderr-b.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspaceA);
        mkdirSync(workspaceB);
        const workspaceARoot = realpathSync(workspaceA);
        const workspaceBRoot = realpathSync(workspaceB);
        writeFileSync(
          join(home, ".junket", "settings.json"),
          JSON.stringify({
            permission: {
              " bash ": {
                " padded * ": "allow",
              },
            },
          }) + "\n",
          { mode: 0o600 },
        );

        session = await TmuxSession.create({
          cwd: workspaceARoot,
          env: { ...NO_AUTH, HOME: home },
          stderrPath: stderrAPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        await session.sendText('/allowlist add command "local-a *"');
        await session.waitForText("(scope=workspace)", TIMEOUT);
        await session.sendText('/allowlist global add command "user *"');
        await session.waitForText("(scope=global)", TIMEOUT);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        const afterA = JSON.parse(
          readFileSync(join(home, ".junket", "settings.json"), "utf8"),
        );
        expect(afterA.permission.bash["user *"]).toBe("allow");
        expect(afterA.workspaces[workspaceARoot].permission.bash["local-a *"]).toBe(
          "allow",
        );
        expect(afterA.workspaces).not.toHaveProperty(workspaceBRoot);

        session = await TmuxSession.create({
          cwd: workspaceBRoot,
          env: { ...NO_AUTH, HOME: home },
          stderrPath: stderrBPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        await session.sendText("/allowlist view workspace");
        await session.waitForText(
          "* allowlist: workspace persistent allow rules: (none)",
          TIMEOUT,
        );
        await session.sendText("/allowlist view global");
        await session.waitForText("user *", TIMEOUT);
        await session.sendText('/allowlist global remove command "padded *"');
        await session.waitForText("* allowlist: removed command", TIMEOUT);
        await session.sendText("/clear");
        await session.waitForPane(
          clearedPaneWithoutAllowlistRules,
          TIMEOUT,
        );
        await session.sendText("/allowlist view effective");
        const inherited = await session.waitForText("user *", TIMEOUT);
        expect(inherited).toContain("* allowlist: effective persistent allow rules:");

        await session.sendText('/allowlist add command "local-b *"');
        await session.waitForText("(scope=workspace)", TIMEOUT);
        await session.sendText("/allowlist view global");
        const shadowed = await session.waitForText(
          "global rules are shadowed by workspace settings",
          TIMEOUT,
        );
        expect(shadowed).toContain("user *");
        await session.sendText("/clear");
        await session.waitForPane(
          clearedPaneWithoutAllowlistRules,
          TIMEOUT,
        );
        await session.sendText("/allowlist view effective");
        const localEffective = await session.waitForText("local-b *", TIMEOUT);
        expect(localEffective).not.toContain("user *");

        await session.sendText('/allowlist global remove command "user *"');
        await session.waitForText("* allowlist: removed command", TIMEOUT);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        const afterB = JSON.parse(
          readFileSync(join(home, ".junket", "settings.json"), "utf8"),
        );
        expect(afterB.permission).toEqual({});
        expect(afterB.workspaces[workspaceARoot].permission.bash["local-a *"]).toBe(
          "allow",
        );
        expect(afterB.workspaces[workspaceBRoot].permission.bash["local-b *"]).toBe(
          "allow",
        );
        expect(readFileSync(stderrAPath, "utf8")).toBe("");
        expect(readFileSync(stderrBPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    90_000,
  );

  serialTest(
    "legacy output settings remain inert and output text follows prompt admission",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-config-output-shadow-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace");
        const stderrPath = join(root, "stderr.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspace);
        const workspaceRoot = realpathSync(workspace);
        const projectBytes =
          "{\"output_level\":{\"legacy\":true},\"future\":{\"keep\":true}}\n";
        // legacy-file: nothing reads `.fx.json`, so the run must leave the file alone.
        writeFileSync(join(workspace, ".fx.json"), projectBytes);
        const unrelatedWorkspace = join(root, "unrelated-workspace");
        const settingsBytes =
          JSON.stringify({
            output_level: { legacy: true },
            workspaces: {
              [workspaceRoot]: {
                output_level: ["quiet", 7],
                future_workspace: { keep: true },
              },
              [unrelatedWorkspace]: {
                model: 123,
                future_workspace: { preserve: true },
              },
            },
          }) + "\n";
        writeFileSync(
          join(home, ".junket", "settings.json"),
          settingsBytes,
          { mode: 0o600 },
        );

        session = await TmuxSession.create({
          cwd: workspaceRoot,
          env: { ...NO_AUTH, HOME: home },
          stderrPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        await session.sendText("/output quiet");
        await session.waitForText("junket needs access to Vercel AI Gateway", TIMEOUT);
        expect(composerContains(await session.capturePane(), "/output quiet")).toBe(
          true,
        );
        await session.sendKeys("C-u");
        await session.waitForPane(hasEmptyComposer, TIMEOUT);
        await session.sendText("/statusline context");
        await session.waitForText("* statusline: context:", TIMEOUT);
        await session.waitForStableComposer(TIMEOUT);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        const stored = JSON.parse(
          readFileSync(join(home, ".junket", "settings.json"), "utf8"),
        );
        expect(stored.output_level).toEqual({ legacy: true });
        expect(stored.status_line).toMatchObject({ context: true });
        expect(stored.workspaces[workspaceRoot]).toEqual({
          output_level: ["quiet", 7],
          future_workspace: { keep: true },
        });
        expect(stored.workspaces[unrelatedWorkspace]).toEqual({
          model: 123,
          future_workspace: { preserve: true },
        });
        // legacy-file: the inert file's bytes are the assertion's subject here.
        expect(readFileSync(join(workspace, ".fx.json"), "utf8")).toBe(projectBytes);
        expect(readFileSync(stderrPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  serialTest(
    "Escape keeps the model picker dismissed until the model trigger restarts",
    async () => {
      const fixture = createConfiguredProviderFixture();
      fixture.settings.providers.local.model_metadata["xai/grok-build-0.1"] = {
        context_window: 262144,
        max_output_tokens: 8192,
        supports_tool_use: true,
      };
      fixture.save();
      const stderrPath = join(fixture.home, "stderr.log");
      try {
        session = await TmuxSession.create({
          cwd: fixture.workspace,
          env: fixture.env,
          stderrPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        await session.sendLiteral("/model");
        await session.sendKeys("Tab");
        await session.waitForText("xai/grok-build-0.1", TIMEOUT);

        await session.sendKeys("Escape");
        await session.waitForPane(
          (pane) =>
            composerContains(pane, "/model") &&
            !pane.includes("xai/grok-build-0.1"),
          TIMEOUT,
        );
        await session.sendLiteral("x");
        await session.waitForPane(
          (pane) =>
            composerContains(pane, "/model x") &&
            !pane.includes("xai/grok-build-0.1"),
          TIMEOUT,
        );

        await session.sendKeys("C-u");
        await session.sendLiteral("/model");
        await session.sendKeys("Tab");
        await session.waitForText("xai/grok-build-0.1", TIMEOUT);

        await session.sendKeys("C-u");
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;
        expect(readFileSync(stderrPath, "utf8")).toBe("");
        expect(fixture.requests).toHaveLength(0);
      } finally {
        await session?.kill();
        session = null;
        fixture.close();
      }
    },
    30_000,
  );

  test(
    "Fast indicator follows the model for a configured connection",
    async () => {
      const cases = [
        {
          label: "normal",
          model: "local-model",
          fastMode: false,
          modelBound: true,
          expectedFastIndicator: false,
        },
        {
          label: "unbound-toggle",
          model: "local-model",
          fastMode: true,
          modelBound: false,
          expectedFastIndicator: false,
        },
        {
          label: "intrinsic",
          model: "local-fast",
          fastMode: false,
          modelBound: true,
          expectedFastIndicator: true,
        },
      ] as const;

      for (const testCase of cases) {
        const fixture = createConfiguredProviderFixture();
        fixture.settings.permission_mode = "auto";
        fixture.settings.models.local = testCase.model;
        fixture.settings.providers.local.model_metadata[testCase.model] = {
          context_window: 262144,
          max_output_tokens: 8192,
          supports_tool_use: true,
        };
        (fixture.settings as any).fast_mode = testCase.fastMode;
        (fixture.settings as any).fast_mode_model_bound = testCase.modelBound;
        fixture.save();
        const stderrPath = join(fixture.home, "stderr.log");

        try {
          session = await TmuxSession.create({
            cwd: fixture.workspace,
            env: fixture.env,
            stderrPath,
          });
          const before = await session.waitForText(`auto · ${testCase.model}`, TIMEOUT);
          expect(before.includes("⚡︎")).toBe(testCase.expectedFastIndicator);

          await session.sendText("/model");
          await session.waitForText(testCase.model, TIMEOUT);
          await session.sendKeys("Escape");
          const settled = await session.waitForStableComposer(TIMEOUT);
          expect(settled.includes("⚡︎")).toBe(testCase.expectedFastIndicator);

          await session.sendText("/quit");
          await session.waitForSessionEnd(TIMEOUT);
          session = null;
          expect(readFileSync(stderrPath, "utf8")).toBe("");
        } finally {
          await session?.kill();
          session = null;
          fixture.close();
        }
      }
    },
    60_000,
  );

  test(
    "Fast command rejects an intrinsic Fast alias on a configured connection",
    async () => {
      const fixture = createConfiguredProviderFixture();
      fixture.settings.models.local = "local-fast";
      fixture.settings.providers.local.model_metadata["local-fast"] = {
        context_window: 262144,
        max_output_tokens: 8192,
        supports_tool_use: true,
      };
      (fixture.settings as any).fast_mode = false;
      fixture.save();
      const initialSettings = readFileSync(fixture.settingsPath, "utf8");
      const stderrPath = join(fixture.home, "stderr.log");
      try {
        session = await TmuxSession.create({
          cwd: fixture.workspace,
          env: fixture.env,
          stderrPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        await session.sendText("/fast");
        const pane = await session.waitForText(
          "This model does not come with a fast mode.",
          TIMEOUT,
        );
        expect(pane).toContain("⚡︎");
        expect(fixture.requests).toHaveLength(0);
        expect(readFileSync(fixture.settingsPath, "utf8")).toBe(initialSettings);

        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;
        expect(readFileSync(stderrPath, "utf8")).toBe("");
      } finally {
        await session?.kill();
        session = null;
        fixture.close();
      }
    },
    30_000,
  );

  test(
    "settings reasoning effort changes without mutating the selected model",
    async () => {
      const fixture = createConfiguredProviderFixture();
      fixture.settings.providers.local.model_metadata["zai/glm-5.2"] = {
        context_window: 262144,
        max_output_tokens: 8192,
        supports_tool_use: true,
        reasoning_efforts: {
          low: { reasoning_effort: "low" },
          medium: { reasoning_effort: "medium" },
        },
      };
      fixture.settings.models.local = "zai/glm-5.2";
      (fixture.settings as any).effort = "low";
      fixture.save();
      const stderrPath = join(fixture.home, "stderr.log");
      try {
        session = await TmuxSession.create({
          cwd: fixture.workspace,
          env: fixture.env,
          stderrPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        await session.sendText("/settings");
        await session.waitForText("←→ change", TIMEOUT);
        await session.sendLiteral("reason");
        const effortSetting = await session.waitForText("Reasoning effort", TIMEOUT);
        expect(effortSetting).toContain("low");
        await session.sendKeys("Right");

        let stored = JSON.parse(readFileSync(fixture.settingsPath, "utf8"));
        const persistenceDeadline = Date.now() + TIMEOUT;
        while (stored.effort !== "medium" && Date.now() < persistenceDeadline) {
          await Bun.sleep(25);
          stored = JSON.parse(readFileSync(fixture.settingsPath, "utf8"));
        }
        expect(stored.models.local).toBe("zai/glm-5.2");
        expect(stored.effort).toBe("medium");
        expect(session.paneStatus()).toEqual({ dead: false, status: null });
        expect(await session.capturePane()).toContain("medium");

        await session.sendKeys("Escape");
        await session.waitForComposer(TIMEOUT);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        expect(readFileSync(stderrPath, "utf8")).toBe("");
        expect(fixture.requests).toHaveLength(0);
      } finally {
        await session?.kill();
        session = null;
        fixture.close();
      }
    },
  );

  test(
    "Fable 5 xhigh picker selection persists without fast mode",
    async () => {
      const fixture = createConfiguredProviderFixture();
      fixture.settings.providers.local.model_metadata["anthropic/claude-fable-5"] = {
        context_window: 1_000_000,
        max_output_tokens: 128_000,
        supports_tool_use: true,
        reasoning_efforts: {
          high: { reasoning_effort: "high" },
          xhigh: { reasoning_effort: "xhigh" },
        },
      };
      fixture.settings.models.local = "anthropic/claude-fable-5";
      fixture.save();
      const stderrPath = join(fixture.home, "stderr.log");
      try {
        session = await TmuxSession.create({
          cwd: fixture.workspace,
          env: fixture.env,
          stderrPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        await session.sendLiteral("/model fable");
        await session.waitForText("anthropic/claude-fable-5", TIMEOUT);
        await session.sendKeys("Enter");
        await session.waitForText("default", TIMEOUT);
        for (let i = 0; i < 2; i += 1) await session.sendKeys("Down");
        await session.waitForText("xhigh", TIMEOUT);
        await session.sendKeys("Enter");
        const selected = await session.waitForText("fable-5 · xhigh", TIMEOUT);
        expect(selected).not.toContain("⚡︎");
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        const stored = JSON.parse(readFileSync(fixture.settingsPath, "utf8"));
        expect(stored.models.local).toBe("anthropic/claude-fable-5");
        expect(stored.effort).toBe("xhigh");
        expect(stored.fast_mode).toBe(false);
        expect(stored.fast_mode_model_bound).toBe(true);
        expect(readFileSync(stderrPath, "utf8")).toBe("");
      } finally {
        await session?.kill();
        session = null;
        fixture.close();
      }
    },
  );

  test(
    "model picker selection persists when a matching skill exists",
    async () => {
      const fixture = createConfiguredProviderFixture();
      fixture.settings.providers.local.model_metadata["xai/grok-build-0.1"] = {
        context_window: 262144,
        max_output_tokens: 8192,
        supports_tool_use: true,
      };
      fixture.save();
      const skillRoot = join(fixture.home, ".junket", "skills", "model-helper");
      mkdirSync(skillRoot, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(skillRoot, "SKILL.md"),
        "---\nname: model-helper\ndescription: model helper skill\n---\n\nModel helper body\n",
      );
      const stderrPath = join(fixture.home, "stderr.log");
      try {
        session = await TmuxSession.create({
          cwd: fixture.workspace,
          env: fixture.env,
          stderrPath,
        });
        await session.waitForComposer(TIMEOUT);
        await session.sendLiteral("/model grok");
        await session.sendKeys("Tab");
        const pickerPane = await session.waitForText("xai/grok-build-0.1", TIMEOUT);
        expect(pickerPane).toContain("xai/grok-build-0.1");
        await session.sendKeys("Enter");
        await session.waitForText("* Switched to xai/grok-build-0.1", TIMEOUT);
        await session.waitForPane(
          (pane) =>
            hasEmptyComposer(pane) &&
            !pane.includes("model-helper"),
          TIMEOUT,
        );
        expect(await session.capturePane()).not.toContain("saved to global settings");

        const stored = JSON.parse(readFileSync(fixture.settingsPath, "utf8"));
        expect(stored.models.local).toBe("xai/grok-build-0.1");
        expect(stored).not.toHaveProperty("effort");
        expect(stored.fast_mode).toBe(false);
        expect(stored.fast_mode_model_bound).toBe(true);

        const scrollback = await session.captureFullScrollbackEscapes();
        expect(scrollback).toContain("grok-build-0.1");
        expect(scrollback).toContain("* Switched to xai/grok-build-0.1");
        expect(fixture.requests).toHaveLength(0);

        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        expect(readFileSync(stderrPath, "utf8")).toBe("");
      } finally {
        await session?.kill();
        session = null;
        fixture.close();
      }
    },
    60_000,
  );

  serialTest(
    "settings persistence remains available when session storage is unavailable",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-config-first-write-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace");
        const stderrPath = join(root, "stderr.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        writeFileSync(join(home, ".junket", "sessions"), "blocked\n", {
          mode: 0o600,
        });
        mkdirSync(workspace);
        const workspaceRoot = realpathSync(workspace);

        session = await TmuxSession.create({
          cwd: workspaceRoot,
          env: {
            ...NO_AUTH,
            HOME: home,
          },
          stderrPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        await session.sendText("/statusline context");
        await session.waitForText("* statusline: context:", TIMEOUT);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        expect(tree(home)).toEqual([
          ".junket",
          ".junket/diagnostics",
          ".junket/diagnostics/last-shutdown.json",
          ".junket/history.jsonl",
          ".junket/history.lock",
          ".junket/sessions",
          ".junket/settings.json",
          ".junket/settings.lock",
        ]);
        expect(statSync(join(home, ".junket")).mode & 0o777).toBe(0o700);
        expect(statSync(join(home, ".junket", "diagnostics")).mode & 0o777).toBe(0o700);
        expect(statSync(join(home, ".junket", "diagnostics", "last-shutdown.json")).mode & 0o777).toBe(0o600);
        expect(statSync(join(home, ".junket", "history.jsonl")).mode & 0o777).toBe(0o600);
        expect(statSync(join(home, ".junket", "history.lock")).mode & 0o777).toBe(0o600);
        expect(statSync(join(home, ".junket", "settings.json")).mode & 0o777).toBe(0o600);
        expect(statSync(join(home, ".junket", "settings.lock")).mode & 0o777).toBe(0o600);
        expect(readFileSync(stderrPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  serialTest(
    "workspace statusline stays active when user settings cannot be saved",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-statusline-write-failure-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace-write-failure-visible");
        const settingsPath = join(home, ".junket", "settings.json");
        const externalSettings = join(root, "external-settings.json");
        const stderrPath = join(root, "stderr.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspace);
        writeFileSync(settingsPath, '{"status_line":{"workspace":false}}\n', { mode: 0o600 });
        writeFileSync(externalSettings, '{"status_line":{"workspace":false}}\n', { mode: 0o600 });

        session = await TmuxSession.create({
          cwd: realpathSync(workspace),
          env: { ...NO_AUTH, HOME: home },
          stderrPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        expect(await session.capturePane()).not.toContain("workspace-write-failure-visible");

        rmSync(settingsPath);
        symlinkSync(externalSettings, settingsPath);
        await session.sendText("/statusline workspace");
        await session.waitForText("active for this process but not saved to global settings", TIMEOUT);
        await session.waitForPane(
          (pane) => pane.includes("workspace-write-failure-visible"),
          TIMEOUT,
        );
        expect(JSON.parse(readFileSync(externalSettings, "utf8")).status_line.workspace).toBe(false);

        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;
        expect(readFileSync(stderrPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  serialTest("config diagnostics preserve invalid, oversized, and unsafe primaries", async () => {
    const root = mkdtempSync(join(tmpdir(), "fx-config-diagnostics-"));
    try {
      const home = join(root, "home");
      const workspace = join(root, "workspace");
      mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
      mkdirSync(workspace);
      const workspaceRoot = realpathSync(workspace);
      const settingsPath = join(home, ".junket", "settings.json");

      const malformed = "{bad\n";
      writeFileSync(settingsPath, malformed, { mode: 0o600 });
      const malformedStatus = await runFx(["status", "--json"], {
        cwd: workspaceRoot,
        env: { HOME: home },
      });
      expect(malformedStatus.code).toBe(0);
      expect(malformedStatus.stderr).toContain("malformed_settings");
      expect(readFileSync(settingsPath, "utf8")).toBe(malformed);

      const malformedStatusLine = "{\"status_line\":{\"context\":1}}\n";
      writeFileSync(settingsPath, malformedStatusLine, { mode: 0o600 });
      const malformedStatusLineStatus = await runFx(["status", "--json"], {
        cwd: workspaceRoot,
        env: { HOME: home },
      });
      expect(malformedStatusLineStatus.code).toBe(0);
      expect(malformedStatusLineStatus.stderr).toContain("malformed_settings");
      expect(readFileSync(settingsPath, "utf8")).toBe(malformedStatusLine);

      const inertOutputSettings =
        JSON.stringify({
          output_level: { legacy: true },
          workspaces: {
            [workspaceRoot]: {
              output_level: ["quiet", 7],
            },
          },
        }) + "\n";
      writeFileSync(settingsPath, inertOutputSettings, { mode: 0o600 });
      const inertStatus = await runFx(["status", "--json"], {
        cwd: workspaceRoot,
        env: { HOME: home },
      });
      expect(inertStatus.code).toBe(0);
      expect(inertStatus.stderr).not.toContain("legacy_workspace_preferences");
      // No credential here, so doctor's auth check fails and nothing else does.
      const inertDoctor = await runFx(["doctor", "--json"], {
        cwd: workspaceRoot,
        env: { ...NO_AUTH, HOME: home, JUNKET_DISABLE_KEYCHAIN: "1" },
      });
      expect(inertDoctor.code).toBe(1);
      // No connection and no model, so startup cannot pick a provider either.
      expect(failedDoctorChecks(inertDoctor.stdout)).toEqual(["auth", "startup"]);
      expect(inertDoctor.stdout).not.toContain("legacy_workspace_preferences");

      session = await TmuxSession.create({
        cwd: workspaceRoot,
        env: { ...NO_AUTH, HOME: home },
      });
      await session.waitForText("Run /help", TIMEOUT);
      expect(await session.capturePane()).not.toContain(
        "legacy_workspace_preferences",
      );
      await session.kill();
      session = null;

      expect(readFileSync(settingsPath, "utf8")).toBe(inertOutputSettings);

      const oversized = JSON.stringify({ padding: "x".repeat(65 * 1024) }) + "\n";
      writeFileSync(settingsPath, oversized, { mode: 0o600 });
      const oversizedDoctor = await runFx(["doctor", "--json"], {
        cwd: workspaceRoot,
        env: { ...NO_AUTH, HOME: home, JUNKET_DISABLE_KEYCHAIN: "1" },
      });
      expect(oversizedDoctor.code).toBe(1);
      expect(failedDoctorChecks(oversizedDoctor.stdout)).toEqual(["config", "auth", "startup"]);
      expect(oversizedDoctor.stdout).toContain("settings_too_large");
      expect(readFileSync(settingsPath, "utf8")).toBe(oversized);

      const external = join(root, "external-settings.json");
      writeFileSync(external, "{\"model\":\"external\"}\n", { mode: 0o600 });
      rmSync(settingsPath);
      symlinkSync(external, settingsPath);
      const unsafeStatus = await runFx(["status", "--json"], {
        cwd: workspaceRoot,
        env: { HOME: home },
      });
      expect(unsafeStatus.code).toBe(0);
      expect(unsafeStatus.stderr).toContain("durable_path_unsafe");
      expect(readFileSync(external, "utf8")).toBe("{\"model\":\"external\"}\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, TIMEOUT);

  serialTest(
    "concurrent global mutations preserve both values and unknown keys",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-config-concurrent-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspace);
        const workspaceRoot = realpathSync(workspace);
        writeFileSync(
          join(home, ".junket", "settings.json"),
          JSON.stringify({
            future_global: { nested: "keep-global" },
            workspaces: {
              [workspaceRoot]: {
                future_workspace: {
                  nested: { keep: true },
                },
              },
            },
          }) + "\n",
          { mode: 0o600 },
        );
        writeFileSync(join(home, ".junket", "sessions"), "blocked\n", {
          mode: 0o600,
        });
        const env = {
          ...NO_AUTH,
          HOME: home,
        };

        [session, secondSession] = await Promise.all([
          TmuxSession.create({ cwd: workspaceRoot, env }),
          TmuxSession.create({ cwd: workspaceRoot, env }),
        ]);
        await Promise.all([
          session.waitForText("Run /help", TIMEOUT),
          secondSession.waitForText("Run /help", TIMEOUT),
        ]);
        await Promise.all([
          session.sendText("/statusline session"),
          secondSession.sendText("/statusline context"),
        ]);
        await Promise.all([
          session.waitForText("* statusline: session:", TIMEOUT),
          secondSession.waitForText("* statusline: context:", TIMEOUT),
        ]);
        await Promise.all([
          session.sendText("/quit"),
          secondSession.sendText("/quit"),
        ]);
        await Promise.all([
          session.waitForSessionEnd(TIMEOUT),
          secondSession.waitForSessionEnd(TIMEOUT),
        ]);
        session = null;
        secondSession = null;

        const stored = JSON.parse(
          readFileSync(join(home, ".junket", "settings.json"), "utf8"),
        );
        expect(stored.future_global).toEqual({ nested: "keep-global" });
        expect(stored.status_line).toMatchObject({ context: true, session: true });
        expect(stored.workspaces[workspaceRoot]).toMatchObject({
          future_workspace: {
            nested: { keep: true },
          },
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    45_000,
  );

  serialTest(
    "stale workspace mutations preserve an ordered remove and add",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-workspace-concurrent-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace");
        const added = join(root, "added");
        const launch = join(root, "launch");
        const stderrAPath = join(root, "stderr-a.log");
        const stderrBPath = join(root, "stderr-b.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspace);
        mkdirSync(added);
        mkdirSync(launch);
        const workspaceRoot = realpathSync(workspace);
        const addedRoot = realpathSync(added);
        const launchRoot = realpathSync(launch);
        const savedRoots = Array.from({ length: 15 }, (_, index) => {
          const path = join(root, `saved-${index}`);
          mkdirSync(path);
          return realpathSync(path);
        });
        writeFileSync(
          join(home, ".junket", "settings.json"),
          JSON.stringify({
            workspaces: {
              [workspaceRoot]: {
                additional_directories: savedRoots,
              },
            },
          }) + "\n",
          { mode: 0o600 },
        );
        writeFileSync(join(home, ".junket", "sessions"), "blocked\n", {
          mode: 0o600,
        });
        const env = {
          ...NO_AUTH,
          HOME: home,
        };

        [session, secondSession] = await Promise.all([
          TmuxSession.create({
            cwd: workspaceRoot,
            env,
            stderrPath: stderrAPath,
          }),
          TmuxSession.create({
            cmd: `${shellQuote(JUNKET_BIN)} --add-dir ${launchRoot}`,
            cwd: workspaceRoot,
            env,
            stderrPath: stderrBPath,
          }),
        ]);
        await Promise.all([
          session.waitForText("Run /help", TIMEOUT),
          secondSession.waitForText("Run /help", TIMEOUT),
        ]);

        await session.sendText(`/workspace remove ${savedRoots[0]}`);
        await session.waitForText("remove ", TIMEOUT);
        await session.waitForText("saved-14 saved=true", TIMEOUT);
        await secondSession.sendText(`/workspace add ${addedRoot}`);
        await secondSession.waitForText("add ", TIMEOUT);
        await secondSession.waitForText("launch saved=false", TIMEOUT);

        await Promise.all([
          session.sendText("/quit"),
          secondSession.sendText("/quit"),
        ]);
        await Promise.all([
          session.waitForSessionEnd(TIMEOUT),
          secondSession.waitForSessionEnd(TIMEOUT),
        ]);
        session = null;
        secondSession = null;

        const stored = JSON.parse(
          readFileSync(join(home, ".junket", "settings.json"), "utf8"),
        );
        expect(
          stored.workspaces[workspaceRoot].additional_directories,
        ).toEqual([...savedRoots.slice(1), addedRoot]);
        expect(readFileSync(stderrAPath, "utf8")).toBe("");
        expect(readFileSync(stderrBPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );

  serialTest(
    "workspace add rejects effective capacity without changing settings",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-workspace-capacity-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace");
        const added = join(root, "added");
        const launch = join(root, "launch");
        const stderrPath = join(root, "stderr.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspace);
        mkdirSync(added);
        mkdirSync(launch);
        const workspaceRoot = realpathSync(workspace);
        const addedRoot = realpathSync(added);
        const launchRoot = realpathSync(launch);
        const savedRoots = Array.from({ length: 15 }, (_, index) => {
          const path = join(root, `saved-${index}`);
          mkdirSync(path);
          return realpathSync(path);
        });
        const settingsPath = join(home, ".junket", "settings.json");
        const originalSettings =
          JSON.stringify({
            workspaces: {
              [workspaceRoot]: {
                additional_directories: savedRoots,
              },
            },
          }) + "\n";
        writeFileSync(settingsPath, originalSettings, { mode: 0o600 });
        writeFileSync(join(home, ".junket", "sessions"), "blocked\n", {
          mode: 0o600,
        });

        session = await TmuxSession.create({
          cmd: `${shellQuote(JUNKET_BIN)} --add-dir ${launchRoot}`,
          cwd: workspaceRoot,
          env: {
            ...NO_AUTH,
            HOME: home,
          },
          stderrPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        await session.sendText(`/workspace add ${addedRoot}`);
        await session.waitForText(
          "Workspace settings were not changed: additional directory limit reached",
          TIMEOUT,
        );
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        expect(readFileSync(settingsPath, "utf8")).toBe(originalSettings);
        expect(readFileSync(stderrPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    45_000,
  );

  serialTest(
    "workspace removal persists after an observed source disappears",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-workspace-source-disappears-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace");
        const shared = join(root, "shared");
        const savedLink = join(root, "saved-link");
        const stderrPath = join(root, "stderr.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspace);
        mkdirSync(shared);
        symlinkSync(shared, savedLink, "dir");
        const workspaceRoot = realpathSync(workspace);
        const settingsPath = join(home, ".junket", "settings.json");
        writeFileSync(
          settingsPath,
          JSON.stringify({
            workspaces: {
              [workspaceRoot]: { additional_directories: [savedLink] },
            },
          }) + "\n",
          { mode: 0o600 },
        );

        session = await TmuxSession.create({
          cwd: workspaceRoot,
          env: {
            ...NO_AUTH,
            HOME: home,
          },
          stderrPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        rmSync(savedLink);
        await session.sendText(`/workspace remove ${savedLink}`);
        await session.waitForText("additional directories: (none)", TIMEOUT);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        const stored = JSON.parse(readFileSync(settingsPath, "utf8"));
        expect(
          stored.workspaces?.[workspaceRoot]?.additional_directories,
        ).toBeUndefined();
        expect(readFileSync(stderrPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    45_000,
  );

  serialTest(
    "workspace removal persists after an observed source retargets",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-workspace-source-moves-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace");
        const first = join(root, "first");
        const second = join(root, "second");
        const savedLink = join(root, "saved-link");
        const stderrPath = join(root, "stderr.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspace);
        mkdirSync(first);
        mkdirSync(second);
        symlinkSync(first, savedLink, "dir");
        const workspaceRoot = realpathSync(workspace);
        const firstRoot = realpathSync(first);
        const settingsPath = join(home, ".junket", "settings.json");
        writeFileSync(
          settingsPath,
          JSON.stringify({
            workspaces: {
              [workspaceRoot]: { additional_directories: [savedLink] },
            },
          }) + "\n",
          { mode: 0o600 },
        );

        session = await TmuxSession.create({
          cwd: workspaceRoot,
          env: {
            ...NO_AUTH,
            HOME: home,
          },
          stderrPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        rmSync(savedLink);
        symlinkSync(second, savedLink, "dir");
        await session.sendText(`/workspace remove ${firstRoot}`);
        await session.waitForText("additional directories: (none)", TIMEOUT);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        const stored = JSON.parse(readFileSync(settingsPath, "utf8"));
        expect(
          stored.workspaces?.[workspaceRoot]?.additional_directories,
        ).toBeUndefined();
        expect(readFileSync(stderrPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    45_000,
  );

  serialTest(
    "workspace removal consumes a concurrent exact canonical replacement",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-workspace-target-replaced-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace");
        const target = join(root, "target");
        const unseenBefore = join(root, "unseen-before");
        const unseenAfter = join(root, "unseen-after");
        const targetLink = join(root, "target-link");
        const stderrPath = join(root, "stderr.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspace);
        mkdirSync(target);
        mkdirSync(unseenBefore);
        mkdirSync(unseenAfter);
        symlinkSync(target, targetLink, "dir");
        const workspaceRoot = realpathSync(workspace);
        const targetRoot = realpathSync(target);
        const unseenBeforeRoot = realpathSync(unseenBefore);
        const unseenAfterRoot = realpathSync(unseenAfter);
        const settingsPath = join(home, ".junket", "settings.json");
        writeFileSync(
          settingsPath,
          JSON.stringify({
            workspaces: {
              [workspaceRoot]: { additional_directories: [targetLink] },
            },
          }) + "\n",
          { mode: 0o600 },
        );

        session = await TmuxSession.create({
          cwd: workspaceRoot,
          env: {
            ...NO_AUTH,
            HOME: home,
          },
          stderrPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        writeFileSync(
          settingsPath,
          JSON.stringify({
            workspaces: {
              [workspaceRoot]: {
                additional_directories: [
                  unseenBeforeRoot,
                  targetRoot,
                  unseenAfterRoot,
                ],
              },
            },
          }) + "\n",
          { mode: 0o600 },
        );

        await session.sendText(`/workspace remove ${targetRoot}`);
        await session.waitForText("runtime_changed=true", TIMEOUT);
        const stored = JSON.parse(readFileSync(settingsPath, "utf8"));
        expect(stored.workspaces[workspaceRoot].additional_directories).toEqual([
          unseenBeforeRoot,
          unseenAfterRoot,
        ]);

        await session.sendText("/clear");
        await session.waitForPane(
          (pane) => hasEmptyComposer(pane) && !pane.includes(targetRoot),
          TIMEOUT,
        );
        await session.sendText("/workspace list");
        await session.waitForText(unseenBeforeRoot, TIMEOUT);
        await session.waitForText(unseenAfterRoot, TIMEOUT);
        const pane = await session.capturePaneGrid();
        expect(pane).not.toContain(targetRoot);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        expect(readFileSync(stderrPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    45_000,
  );

  serialTest(
    "workspace removal prefers a concurrent canonical survivor before restart",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-workspace-survivor-moves-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace");
        const removed = join(root, "removed");
        const survivor = join(root, "survivor");
        const retarget = join(root, "retarget");
        const unseenBefore = join(root, "unseen-before");
        const unseenAfter = join(root, "unseen-after");
        const removedLink = join(root, "removed-link");
        const survivorLinkA = join(root, "survivor-link-a");
        const survivorLinkB = join(root, "survivor-link-b");
        const stderrAPath = join(root, "stderr-a.log");
        const stderrBPath = join(root, "stderr-b.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspace);
        mkdirSync(removed);
        mkdirSync(survivor);
        mkdirSync(retarget);
        mkdirSync(unseenBefore);
        mkdirSync(unseenAfter);
        symlinkSync(removed, removedLink, "dir");
        symlinkSync(survivor, survivorLinkA, "dir");
        symlinkSync(survivor, survivorLinkB, "dir");
        const workspaceRoot = realpathSync(workspace);
        const removedRoot = realpathSync(removed);
        const survivorRoot = realpathSync(survivor);
        const retargetRoot = realpathSync(retarget);
        const unseenBeforeRoot = realpathSync(unseenBefore);
        const unseenAfterRoot = realpathSync(unseenAfter);
        const settingsPath = join(home, ".junket", "settings.json");
        writeFileSync(
          settingsPath,
          JSON.stringify({
            workspaces: {
              [workspaceRoot]: {
                additional_directories: [removedLink, survivorLinkA, survivorLinkB],
              },
            },
          }) + "\n",
          { mode: 0o600 },
        );
        const env = {
          ...NO_AUTH,
          HOME: home,
        };

        session = await TmuxSession.create({
          cwd: workspaceRoot,
          env,
          stderrPath: stderrAPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        writeFileSync(
          settingsPath,
          JSON.stringify({
            workspaces: {
              [workspaceRoot]: {
                additional_directories: [
                  unseenBeforeRoot,
                  removedLink,
                  survivorLinkA,
                  survivorRoot,
                  survivorLinkB,
                  unseenAfterRoot,
                ],
              },
            },
          }) + "\n",
          { mode: 0o600 },
        );
        rmSync(survivorLinkA);
        rmSync(survivorLinkB);
        symlinkSync(retarget, survivorLinkA, "dir");
        symlinkSync(retarget, survivorLinkB, "dir");
        await session.sendText(`/workspace remove ${removedRoot}`);
        await session.waitForText("runtime_changed=true", TIMEOUT);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        const stored = JSON.parse(readFileSync(settingsPath, "utf8"));
        expect(stored.workspaces[workspaceRoot].additional_directories).toEqual([
          unseenBeforeRoot,
          survivorRoot,
          unseenAfterRoot,
        ]);
        rmSync(survivorLinkA);
        rmSync(survivorLinkB);

        secondSession = await TmuxSession.create({
          cwd: workspaceRoot,
          env,
          stderrPath: stderrBPath,
        });
        await secondSession.waitForText("Run /help", TIMEOUT);
        await secondSession.sendText("/workspace list");
        await secondSession.waitForText(unseenBeforeRoot, TIMEOUT);
        await secondSession.waitForText(survivorRoot, TIMEOUT);
        await secondSession.waitForText(unseenAfterRoot, TIMEOUT);
        const pane = await secondSession.capturePaneGrid();
        expect(pane).not.toContain(retargetRoot);
        await secondSession.sendText("/quit");
        await secondSession.waitForSessionEnd(TIMEOUT);
        secondSession = null;

        expect(readFileSync(stderrAPath, "utf8")).toBe("");
        expect(readFileSync(stderrBPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );

  serialTest(
    "workspace removal uses observed identity and preserves an unseen source",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-workspace-source-retarget-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace");
        const first = join(root, "first");
        const second = join(root, "second");
        const savedLink = join(root, "saved-link");
        const unseenLink = join(root, "unseen-link");
        const stderrPath = join(root, "stderr.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspace);
        mkdirSync(first);
        mkdirSync(second);
        symlinkSync(first, savedLink, "dir");
        const workspaceRoot = realpathSync(workspace);
        const firstRoot = realpathSync(first);
        const settingsPath = join(home, ".junket", "settings.json");
        writeFileSync(
          settingsPath,
          JSON.stringify({
            workspaces: {
              [workspaceRoot]: { additional_directories: [savedLink] },
            },
          }) + "\n",
          { mode: 0o600 },
        );

        session = await TmuxSession.create({
          cwd: workspaceRoot,
          env: {
            ...NO_AUTH,
            HOME: home,
          },
          stderrPath,
        });
        await session.waitForText("Run /help", TIMEOUT);

        symlinkSync(first, unseenLink, "dir");
        writeFileSync(
          settingsPath,
          JSON.stringify({
            workspaces: {
              [workspaceRoot]: {
                additional_directories: [savedLink, unseenLink],
              },
            },
          }) + "\n",
          { mode: 0o600 },
        );
        rmSync(savedLink);
        symlinkSync(second, savedLink, "dir");

        await session.sendText(`/workspace remove ${savedLink}`);
        await session.waitForText(firstRoot, TIMEOUT);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        const stored = JSON.parse(readFileSync(settingsPath, "utf8"));
        expect(stored.workspaces[workspaceRoot].additional_directories).toEqual([
          unseenLink,
        ]);
        expect(readFileSync(stderrPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    45_000,
  );

  serialTest(
    "workspace add canonicalizes observed aliases before restart",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-workspace-source-restart-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace");
        const first = join(root, "first");
        const second = join(root, "second");
        const added = join(root, "added");
        const savedLink = join(root, "saved-link");
        const stderrAPath = join(root, "stderr-a.log");
        const stderrBPath = join(root, "stderr-b.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspace);
        mkdirSync(first);
        mkdirSync(second);
        mkdirSync(added);
        symlinkSync(first, savedLink, "dir");
        const workspaceRoot = realpathSync(workspace);
        const firstRoot = realpathSync(first);
        const secondRoot = realpathSync(second);
        const addedRoot = realpathSync(added);
        const settingsPath = join(home, ".junket", "settings.json");
        writeFileSync(
          settingsPath,
          JSON.stringify({
            workspaces: {
              [workspaceRoot]: {
                additional_directories: [savedLink, firstRoot],
              },
            },
          }) + "\n",
          { mode: 0o600 },
        );
        const env = {
          ...NO_AUTH,
          HOME: home,
        };

        session = await TmuxSession.create({
          cwd: workspaceRoot,
          env,
          stderrPath: stderrAPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        rmSync(savedLink);
        symlinkSync(second, savedLink, "dir");
        await session.sendText(`/workspace add ${addedRoot}`);
        await session.waitForText(addedRoot, TIMEOUT);
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        const stored = JSON.parse(readFileSync(settingsPath, "utf8"));
        expect(stored.workspaces[workspaceRoot].additional_directories).toEqual([
          firstRoot,
          addedRoot,
        ]);
        rmSync(savedLink);

        secondSession = await TmuxSession.create({
          cwd: workspaceRoot,
          env,
          stderrPath: stderrBPath,
        });
        await secondSession.waitForText("Run /help", TIMEOUT);
        await secondSession.sendText("/workspace list");
        await secondSession.waitForText(firstRoot, TIMEOUT);
        await secondSession.waitForText(addedRoot, TIMEOUT);
        const pane = await secondSession.capturePaneGrid();
        expect(pane).not.toContain(secondRoot);
        await secondSession.sendText("/quit");
        await secondSession.waitForSessionEnd(TIMEOUT);
        secondSession = null;

        expect(readFileSync(stderrAPath, "utf8")).toBe("");
        expect(readFileSync(stderrBPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );

  serialTest(
    "workspace slash mutations persist across restart and remove cleanly",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-workspace-slash-persistence-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace");
        const shared = join(root, "shared project");
        const stderrAPath = join(root, "stderr-a.log");
        const stderrBPath = join(root, "stderr-b.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspace);
        mkdirSync(shared);
        const workspaceRoot = realpathSync(workspace);
        const sharedRoot = realpathSync(shared);
        const env = {
          ...NO_AUTH,
          HOME: home,
        };

        session = await TmuxSession.create({
          cwd: workspaceRoot,
          env,
          stderrPath: stderrAPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        await session.sendText(`/workspace add ${sharedRoot}`);
        await session.waitForPane(
          (pane) =>
            pane.replace(/\s+/g, "").includes(
              "saved_changed=trueruntime_changed=true",
            ),
          TIMEOUT,
        );
        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        const stored = JSON.parse(
          readFileSync(join(home, ".junket", "settings.json"), "utf8"),
        );
        expect(stored.workspaces[workspaceRoot].additional_directories).toEqual([
          sharedRoot,
        ]);

        secondSession = await TmuxSession.create({
          cwd: workspaceRoot,
          env,
          stderrPath: stderrBPath,
        });
        await secondSession.waitForText("Run /help", TIMEOUT);
        await secondSession.sendText("/workspace list");
        await secondSession.waitForText(sharedRoot, TIMEOUT);
        await secondSession.waitForPane(
          (pane) => pane.replaceAll("\n", "").includes("active=true"),
          TIMEOUT,
        );
        await secondSession.sendText(`/workspace remove ${sharedRoot}`);
        await secondSession.waitForText("additional directories: (none)", TIMEOUT);
        await secondSession.sendText("/quit");
        await secondSession.waitForSessionEnd(TIMEOUT);
        secondSession = null;

        const cleared = JSON.parse(
          readFileSync(join(home, ".junket", "settings.json"), "utf8"),
        );
        expect(cleared.workspaces?.[workspaceRoot]?.additional_directories).toBeUndefined();
        expect(readFileSync(stderrAPath, "utf8")).toBe("");
        expect(readFileSync(stderrBPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );

  serialTest(
    "workspace list marks a directory deleted during the session unavailable",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-workspace-live-availability-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace");
        const shared = join(root, "shared");
        const stderrPath = join(root, "stderr.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspace);
        mkdirSync(shared);
        const workspaceRoot = realpathSync(workspace);
        const sharedRoot = realpathSync(shared);
        const env = {
          ...NO_AUTH,
          HOME: home,
        };

        session = await TmuxSession.create({
          cwd: workspaceRoot,
          env,
          stderrPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        await session.sendText(`/workspace add ${sharedRoot}`);
        await session.waitForPane(
          (pane) =>
            pane.replace(/\s+/g, "").includes(
              `${sharedRoot}saved=truecommand_line=falseavailable=trueactive=true`,
            ),
          TIMEOUT,
        );

        rmSync(sharedRoot, { recursive: true });
        await session.sendText("/workspace list");
        await session.waitForPane(
          (pane) =>
            pane.replace(/\s+/g, "").includes(
              `${sharedRoot}saved=truecommand_line=falseavailable=falseactive=false`,
            ),
          TIMEOUT,
        );
        const scrollback = await session.captureFullScrollback();
        expect(scrollback.replace(/\s+/g, "")).toContain(
          `${sharedRoot}saved=truecommand_line=falseavailable=falseactive=false`,
        );

        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;
        expect(readFileSync(stderrPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );

  test(
    "workspace list restores canonical access through a new symlinked ancestor",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-workspace-restored-canonical-"));
      try {
        const realParent = join(root, "real-parent");
        const shared = join(realParent, "shared");
        const parentLink = join(root, "parent-link");
        const source = join(parentLink, "shared");
        const fixture = "RESTORED_CANONICAL_ROOT_FIXTURE";
        const instructionSentinel = "RESTORED_ROOT_AGENTS_MUST_NOT_LOAD";
        mkdirSync(shared, { recursive: true });
        writeFileSync(join(shared, "fixture.txt"), `${fixture}\n`);
        writeFileSync(join(shared, "AGENTS.md"), `${instructionSentinel}\n`);
        const sharedRoot = realpathSync(shared);

        let calls = 0;
        const provider = createConfiguredProviderFixture((body) => {
          calls += 1;
          return calls === 1
            ? configuredToolCompletion(body.model, "read_file", {
                path: join(source, "fixture.txt"),
                line_count: 10,
              })
            : configuredCompletion(body.model, "RESTORED_CANONICAL_ROOT_COMPLETE");
        });
        try {
          const settings = JSON.parse(readFileSync(provider.settingsPath, "utf8"));
          settings.sandbox = "none";
          settings.permission_mode = "auto";
          settings.permission = {};
          settings.workspaces = {
            [realpathSync(provider.workspace)]: { additional_directories: [source] },
          };
          writeFileSync(provider.settingsPath, JSON.stringify(settings), { mode: 0o600 });
          const stderrPath = join(provider.home, "stderr.log");

          session = await TmuxSession.create({
            cwd: provider.workspace,
            env: provider.env,
            stderrPath,
          });
          await session.waitForText("Run /help", TIMEOUT);

          symlinkSync(realParent, parentLink, "dir");
          await session.sendText("/workspace list");
          await session.waitForPane(
            (pane) =>
              pane.replace(/\s+/g, "").includes(
                `${sharedRoot}saved=truecommand_line=falseavailable=trueactive=true`,
              ),
            TIMEOUT,
          );

          await session.sendText("Read the restored workspace fixture once.");
          await session.waitForText("RESTORED_CANONICAL_ROOT_COMPLETE", TIMEOUT);
          expect(provider.requests).toHaveLength(2);
          for (const request of provider.requests) {
            expect(JSON.stringify(request.body)).not.toContain(instructionSentinel);
            expect(JSON.stringify(request.body)).not.toContain("target outside workspace");
            expect(JSON.stringify(request.body)).not.toContain("Not executed");
          }
          expect(JSON.stringify(provider.requests[1]!.body)).toContain(fixture);
          expect(readFileSync(stderrPath, "utf8")).toBe("");
          expect(session.isAlive()).toBe(true);
          expect(session.isPaneAlive()).toBe(true);

          await session.sendText("/quit");
          await session.waitForSessionEnd(TIMEOUT);
          session = null;
        } finally {
          await session?.kill();
          session = null;
          provider.close();
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    60_000,
  );

  serialTest(
    "workspace slash removal explains launch restoration and uses friendly errors",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "fx-workspace-launch-removal-"));
      try {
        const home = join(root, "home");
        const workspace = join(root, "workspace");
        const shared = join(root, "shared");
        const unknown = join(root, "unknown");
        const stderrPath = join(root, "stderr.log");
        mkdirSync(join(home, ".junket"), { recursive: true, mode: 0o700 });
        mkdirSync(workspace);
        mkdirSync(shared);
        mkdirSync(unknown);
        const workspaceRoot = realpathSync(workspace);
        const sharedRoot = realpathSync(shared);
        const unknownRoot = realpathSync(unknown);
        const env = {
          ...NO_AUTH,
          HOME: home,
        };

        session = await TmuxSession.create({
          cmd: `${shellQuote(JUNKET_BIN)} --add-dir ${sharedRoot}`,
          cwd: workspaceRoot,
          env,
          stderrPath,
        });
        await session.waitForText("Run /help", TIMEOUT);
        await session.sendText(`/workspace remove ${unknownRoot}`);
        await session.waitForText(
          "Workspace update rejected: directory is not configured as an additional workspace",
          TIMEOUT,
        );
        await session.sendText(`/workspace remove ${workspaceRoot}`);
        await session.waitForText(
          "the primary workspace cannot be added or removed",
          TIMEOUT,
        );
        let pane = await session.capturePaneGrid();
        expect(pane).not.toContain("PrimaryDirectory");

        await session.sendText(`/workspace remove ${sharedRoot}`);
        await session.waitForPane(
          (pane) =>
            pane.replaceAll("\n", "").includes("launch_flag_can_restore=true"),
          TIMEOUT,
        );
        await session.waitForText(
          "warning: repeating --add-dir can restore removed access on the next launch",
          TIMEOUT,
        );
        await session.waitForText("additional directories: (none)", TIMEOUT);
        pane = await session.capturePaneGrid();
        expect(pane).not.toContain("PrimaryDirectory");

        await session.sendText("/quit");
        await session.waitForSessionEnd(TIMEOUT);
        session = null;

        const settingsPath = join(home, ".junket", "settings.json");
        if (statSync(settingsPath, { throwIfNoEntry: false })) {
          const stored = JSON.parse(readFileSync(settingsPath, "utf8"));
          expect(
            stored.workspaces?.[workspaceRoot]?.additional_directories,
          ).toBeUndefined();
        }
        expect(readFileSync(stderrPath, "utf8")).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    45_000,
  );
});
