// e2e-matrix
// The ACP server's shape on a configured connection, without `acp.test.ts`'s
// gateway fixtures: the provider and model catalog, the protocol surface a
// session exposes (`session/new`, `list`, `load`, `set_mode`, a prompt, a
// cancel), the JSON-RPC guards a client meets before it has a session, a refused
// setting, session load and resume, a supplied MCP tool, and the shell card a
// turn replays. The protocol cases used to sit behind `skipIf(!HAS_API_KEY)`, so
// only a developer's key ran them; each needs no host route, so here they run
// the connection a user configures (D-20). The ACP/ask MCP timeout word-parity
// case from `acp.test.ts:7675` also runs here: both sides use the configured
// provider fixture, and conversation requests are read from Chat Completions
// tool messages with `toolResultText`. The rest of that file still drives the
// retired route and moves over in its own pull requests. The catalog-update
// loop from `acp.test.ts:1404` also runs here on configured connections:
// `fetch_models` makes GET /v1/models (src/core/config/configured_provider.zig:171-173;
// src/gateway/chat_completions.zig:311-329), the setup reply lists the declared
// models first and the config_option_update adds the server-only model, and
// `reasoning_efforts` on local-model produces the effort options auto/low/high.
// No fast toggle is asserted. A catalog already loaded is listed directly in
// session/new and session/load replies with no config_option_update
// (`acp.test.ts:1616`), and a session/set_config_option that lists models waits
// for a held catalog with no update after the reply (`acp.test.ts:1649`). The
// configured provider loads its catalog inline rather than reporting a
// connection (`src/core/gateway/gateway_provider.zig:427`), so after the
// session/new reply it waits for the load and sends the follow-up update before
// reading the next request (`src/acp/catalog_update.zig:143-154`). The case
// checks the set_config_option reply stays pending while the catalog is held
// and that no config_option_update follows its full-list reply. A failed model
// list is answered at once with the declared model and no config_option_update,
// traced as `event=configured_models_unavailable`
// (`src/gateway/chat_completions.zig:318`, `acp.test.ts:1565`). HTTP 500 covers
// session/load and session/new; for a refused connection only session/new runs,
// because a configured provider's session binds its connection identity
// (base_url) and loading a saved chat after changing base_url fails with
// ConfiguredProviderChanged (`src/core/config/config_runtime.zig:695-701`). On
// configured connections the catalog fetch starts after the setup reply and
// loads inline (`src/core/gateway/gateway_provider.zig:427`,
// `src/acp/catalog_update.zig:143-154`), so initialize, session/list and
// rejected requests see no `/v1/models` request yet, session/new replies
// before the held fetch, and the following update lists effort options
// (`acp.test.ts:1689`).
import { expect, test } from "bun:test";
import { execFileSync, spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { JUNKET_BIN, runFx } from "../evals/eval-helpers";
import { copyV1Fixture } from "./saved-sessions";
import { AcpClient, AcpReadTimeoutError, CONFIG_UPDATES_INITIALIZE, isConfigOptionUpdate, runPrompt, runPromptBlocks, waitForCondition } from "./fixtures/acp-client";
import { createConfiguredProviderFixture, completion as configuredCompletion, conversationText, instructionsText, neverAnswers, promptExtends, promptText, streamedText, toolCompletion as configuredToolCompletion, toolResultText } from "./fixtures/chat-completions";
import { MCP_TOOL_NAME, acpHttpServer } from "./fixtures/acp-mcp";
import { MODERN_HTTP_TOOL_RESULT, MODERN_MCP_VERSION, startModernMcpHttpFixture } from "./fixtures/mcp-modern-http";

const TIMEOUT = 30_000;
const MCP_STDIO_FIXTURE = join(import.meta.dirname, "fixtures", "mcp-modern-stdio.mjs");


test("ACP load and resume negotiate hooks and clear them when omitted", async () => {
  const fixture = createConfiguredProviderFixture();
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }) as any;
    expect(created.error).toBeUndefined();
    const sessionId = created.result.sessionId;
    for (const method of ["session/load", "session/resume"]) {
      const enabled = await client.request(method, { sessionId, mcpServers: [], _meta: { fx: { hooks: { captureContent: true } } } }) as any;
      expect(enabled.error).toBeUndefined();
      expect(enabled.result._meta.fx.hooksVersion).toBe(1);
      // Each enabled turn must end with its own `turn.end`, not one the earlier
      // method already sent.
      const beforeTurn = client.hookEvents.length;
      const observedPrompt = await runPrompt(client, "observe this prompt");
      expect(observedPrompt.promptResult.error).toBeUndefined();
      expect(client.hookEvents.slice(beforeTurn).map(event => event.type)).toContain("turn.end");
      const count = client.hookEvents.length;
      const disabled = await client.request(method, { sessionId, mcpServers: [] }) as any;
      expect(disabled.error).toBeUndefined();
      expect(disabled.result._meta).toBeUndefined();
      const quietPrompt = await runPrompt(client, "do not observe this prompt");
      expect(quietPrompt.promptResult.error).toBeUndefined();
      expect(client.hookEvents.length).toBe(count);
    }
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, 30000);

test("configured provider ACP names a refused setting and what to do", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    // The profile write runs inside the scope: a throw here still closes what
    // the fixture started.
    (fixture.settings.providers.local.model_metadata as Record<string, any>)["local-model"].request = { messages: [] };
    fixture.save();
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const initialized = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }) as any;
    expect(initialized.error).toEqual({
      code: -32600,
      message: "~/.junket/settings.json: providers.local.model_metadata.local-model.request.messages: junket writes this field itself; remove it",
    });
    expect(fixture.requests).toHaveLength(0);
  } finally { await client?.close(); fixture.close(); }
}, 30000);

test("ACP session/new refuses an MCP server URL with a bracketed host that is no IPv6 literal and a port", async () => {
  const fixture = createConfiguredProviderFixture();
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    for (const url of ["https://[::1]evil.test/mcp", "https://[]/mcp", "https://[::1]:foo]/mcp"]) {
      const refused = await client.request("session/new", {
        cwd: fixture.workspace,
        mcpServers: [{ type: "http", name: "remote", url, headers: [] }],
      }) as any;
      expect(refused.result).toBeUndefined();
      expect(refused.error.message).toBe("MCP server url must be a valid HTTPS or explicit loopback HTTP endpoint");
    }
  } finally { await client.close(); fixture.close(); }
}, 30000);

test("configured provider ACP loads no session whose connection changed, and says what to do", async () => {
  const fixture = createConfiguredProviderFixture();
  try {
    const first = await runFx(["ask", "--json", "first turn"], { cwd: fixture.workspace, env: fixture.env, timeoutMs: 15000 });
    if (first.code !== 0) throw new Error(first.stdout + first.stderr);
    const sessionId = JSON.parse(first.stdout).session_id;
    fixture.settings.providers.local.protocol = "anthropic-messages";
    fixture.save();
    const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    try {
      await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const loaded = await client.request("session/load", { sessionId, cwd: fixture.workspace, mcpServers: [] }) as any;
      expect(loaded.error).toEqual({
        code: -32600,
        message: "This session's custom connection changed in ~/.junket/settings.json or its mod after the session was saved: its protocol, base_url, or auth. Change it back, or start a new session.",
      });
      expect(fixture.requests).toHaveLength(1);
    } finally { await client.close(); }
  } finally { fixture.close(); }
}, 40000);

// ACP keeps retrying a connection that stays silent, so the status update,
// not a final failure, says which setting to raise.
test("configured provider ACP names a missing first response and its setting in the retry status", async () => {
  const fixture = createConfiguredProviderFixture(() => neverAnswers());
  let client: AcpClient | undefined;
  try {
    (fixture.settings.providers.local as Record<string, unknown>).timeouts = { first_response_ms: 500 };
    fixture.save();
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    const promptId = 9101;
    client.send({ jsonrpc: "2.0", id: promptId, method: "session/prompt", params: { prompt: [{ type: "text", text: "say hello" }] } });
    let waiting: any = null;
    while (waiting === null) {
      const message = await client.readLine(20000) as any;
      expect(message.id).not.toBe(promptId);
      const recovery = message.params?.update?._meta?.fx?.modelResponseRecovery;
      if (recovery?.state === "waiting") waiting = recovery;
    }
    expect(waiting.attempt).toBe(1);
    expect(waiting.cause).toBe("dropped");
    expect(waiting.message).toMatch(/^local did not send a first response within 500 ms; raise timeouts\.first_response_ms · retrying in \d+s \(try 2\)$/);
    client.send({ jsonrpc: "2.0", method: "session/cancel", params: {} });
    let ended: any = null;
    while (ended === null) {
      const message = await client.readLine(20000) as any;
      if (message.id === promptId) ended = message;
    }
    expect(ended.result.stopReason).toBe("cancelled");
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, 40000);


test("configured provider ACP preserves reasoning between prompts", async () => {
  const fixture = createConfiguredProviderFixture(async body => {
    const response = configuredCompletion(body.model, "reasoned answer");
    const reasoning = { choices: [{ index: 0, delta: { reasoning: "Consider the request." } }] };
    return new Response(`data: ${JSON.stringify(reasoning)}\n\n` + await response.text(), { headers: response.headers });
  });
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    const first = await client.request("session/prompt", { prompt: [{ type: "text", text: "First question" }] }) as any;
    if (first.error) throw new Error(JSON.stringify(first));
    expect(first.result.stopReason).toBe("end_turn");
    const second = await client.request("session/prompt", { prompt: [{ type: "text", text: "Follow up" }] }) as any;
    if (second.error) throw new Error(JSON.stringify(second));
    expect(second.result.stopReason).toBe("end_turn");
    expect(fixture.requests).toHaveLength(2);
    const assistant = fixture.requests[1].body.messages.find((message: any) => message.role === "assistant");
    expect(assistant.content).toBe("reasoned answer");
    expect(assistant.reasoning).toBe("Consider the request.");
    expect(assistant._tool_call_ids).toBeUndefined();
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
  } finally { await client.close(); fixture.close(); }
}, 30000);

// A custom connection's reply named another model. The notice shows once per
// session, and a session loaded in a new process does not show it again.
test("configured provider ACP shows the served-model notice once per session, across session/load", async () => {
  const fixture = createConfiguredProviderFixture(() => configuredCompletion("served-model-AAA", "local reply"));
  const notice = JSON.stringify(`requested model "local-model", but the server answered with "served-model-AAA"`).slice(1, -1);
  const noticeLines = (lines: string[]) => lines.filter(line => line.includes(notice)).length;
  try {
    let sessionId = "";
    const live = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    try {
      await live.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      const created = await live.request("session/new", { cwd: fixture.workspace, mcpServers: [] }) as any;
      if (created.error) throw new Error(JSON.stringify(created));
      sessionId = created.result.sessionId;
      // The first turn is where the mismatch shows, and the second must not repeat it.
      const firstTurn = await live.request("session/prompt", { prompt: [{ type: "text", text: "first turn" }] }) as any;
      if (firstTurn.error) throw new Error(JSON.stringify(firstTurn));
      expect(noticeLines(live.rawLines)).toBe(1);
      const secondTurn = await live.request("session/prompt", { prompt: [{ type: "text", text: "second turn" }] }) as any;
      if (secondTurn.error) throw new Error(JSON.stringify(secondTurn));
      expect(noticeLines(live.rawLines)).toBe(1);
      live.endStdin();
      expect(await live.waitForExit()).toBe(0);
    } finally { await live.close(); }

    const resumed = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    try {
      await resumed.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
      // The replay the load writes comes before its response, so the window
      // starts before the request: neither may repeat the notice.
      const beforeLoad = resumed.rawLines.length;
      const loaded = await resumed.request("session/load", { sessionId, cwd: fixture.workspace, mcpServers: [] }) as any;
      if (loaded.error) throw new Error(JSON.stringify(loaded));
      const prompted = await resumed.request("session/prompt", { prompt: [{ type: "text", text: "third turn" }] }) as any;
      if (prompted.error) throw new Error(JSON.stringify(prompted));
      expect(prompted.result.stopReason).toBe("end_turn");
      expect(noticeLines(resumed.rawLines.slice(beforeLoad))).toBe(0);
      expect(fixture.requests).toHaveLength(3);
      resumed.endStdin();
      expect(await resumed.waitForExit()).toBe(0);
      expect(resumed.stderr).toBe("");
    } finally { await resumed.close(); }
  } finally { fixture.close(); }
}, 45000);

test("ACP lists the providers in catalog order, Google first when enabled, then configured connections", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    // The Google provider ships dark; this profile turns it on (`src/core/config/experiments.zig`).
    Object.assign(fixture.settings, { experimental: { google: true } });
    fixture.save();
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const initialized = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }) as any;
    expect(initialized.error).toBeUndefined();
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    const provider = created.result.configOptions.find((option: any) => option.id === "provider");
    // No gateway row: `entries` holds the providers a person can choose, and
    // the gateway route is host-managed only (`src/core/auth/provider_catalog.zig:17-20`, D-20).
    expect(provider.options).toEqual([
      { value: "google", name: "Google" },
      { value: "codex", name: "Codex subscription" },
      { value: "grok", name: "Grok subscription" },
      { value: "local", name: "local" },
      { value: "remote", name: "remote" },
    ]);
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    expect(client.stderr).toBe("");
  } finally {
    await client.close();
    fixture.close();
  }
});

test("with experimental.google off, ACP offers no Google and refuses it like an unknown provider", async () => {
  const fixture = createConfiguredProviderFixture();
  const client = await AcpClient.create({ cwd: fixture.workspace, env: { ...fixture.env, GEMINI_API_KEY: "gemini-key-that-does-nothing" } });
  try {
    const initialized = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }) as any;
    expect(initialized.error).toBeUndefined();
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    const sessionId = created.result.sessionId;
    const provider = created.result.configOptions.find((option: any) => option.id === "provider");
    // Same catalog order, without Google: `entries` starts at Google and the
    // gateway route is not a row a person can pick (`src/core/auth/provider_catalog.zig:17-20`, D-20).
    expect(provider.options.map((option: any) => option.value)).toEqual(["codex", "grok", "local", "remote"]);

    const google = await client.request("session/set_config_option", { sessionId, configId: "provider", value: "google" }) as any;
    const unknown = await client.request("session/set_config_option", { sessionId, configId: "provider", value: "zzzprov" }) as any;
    expect(google.error).toBeDefined();
    expect(google.error).toEqual(unknown.error);
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    expect(client.stderr).toBe("");
  } finally {
    await client.close();
    fixture.close();
  }
});

test.each(["empty", "unrelated"])("configured provider ACP preserves explicit models with %s metadata", async metadata => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    (fixture.settings.providers.local as any).model_metadata = {};
    (fixture.settings.providers.remote as any).model_metadata = metadata === "empty" ? {} : { "other-model": { context_window: 32768, max_output_tokens: 2048 } };
    fixture.save();
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const initialized = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }) as any;
    expect(initialized.error).toBeUndefined();
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    const provider = created.result.configOptions.find((option: any) => option.id === "provider");
    expect(provider.currentValue).toBe("local");
    expect(provider.options.map((option: any) => option.value)).toContain("remote");
    const switched = await client.request("session/set_config_option", { configId: "provider", value: "remote" }) as any;
    if (switched.error) throw new Error(JSON.stringify(switched));
    expect(switched.result.configOptions.find((option: any) => option.id === "provider").currentValue).toBe("remote");
    expect(switched.result.configOptions.find((option: any) => option.id === "model").currentValue).toBe("remote-model");
    const selected = await client.request("session/set_config_option", { configId: "model", value: "unlisted-model" }) as any;
    if (selected.error) throw new Error(JSON.stringify(selected));
    const prompted = await client.request("session/prompt", { prompt: [{ type: "text", text: "hello" }] }) as any;
    if (prompted.error) throw new Error(JSON.stringify(prompted));
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.requests[0].body.model).toBe("unlisted-model");
    const loaded = await client.request("session/load", { sessionId: created.result.sessionId, cwd: fixture.workspace, mcpServers: [] }) as any;
    if (loaded.error) throw new Error(JSON.stringify(loaded));
    const current = loaded.result.configOptions.find((option: any) => option.id === "provider").currentValue;
    expect(current).toBe("remote");
    // The explicit model rides with the session, not just the request that set it.
    expect(loaded.result.configOptions.find((option: any) => option.id === "model").currentValue).toBe("unlisted-model");
    const roundTrip = await client.request("session/set_config_option", { configId: "provider", value: current }) as any;
    expect(roundTrip.error).toBeUndefined();
    expect(fixture.requests).toHaveLength(1);
    const followUp = await client.request("session/prompt", { prompt: [{ type: "text", text: "again" }] }) as any;
    if (followUp.error) throw new Error(JSON.stringify(followUp));
    expect(fixture.requests).toHaveLength(2);
    expect(fixture.requests[1].body.model).toBe("unlisted-model");
  } finally { await client?.close(); fixture.close(); }
}, 45000);

// Two connections, the second answering through the first, and a stream that
// stays open on "hold this" so a prompt is active while a load is asked.
function loadingFixtures() {
  const target = createConfiguredProviderFixture();
  // The second start can throw, and it owns nothing of the first: close the
  // target here so a failed pair leaves no server behind.
  try {
    const fixture = createConfiguredProviderFixture(body => {
      if (body.messages.some((message: any) => message.role === "user" && message.content === "hold this")) {
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: "held", model: body.model, choices: [{ index: 0, delta: { content: "alpha pending" }, finish_reason: null }] })}\n\n`));
        } }), { headers: { "content-type": "text/event-stream" } });
      }
      return configuredCompletion(body.model);
    });
    (fixture.settings.providers.local as any).auth = { type: "bearer", env: "JUNKET_TEST_LOCAL_TOKEN" };
    fixture.settings.providers.remote.base_url = target.settings.providers.local.base_url;
    fixture.save();
    return { target, fixture, env: { ...fixture.env, JUNKET_TEST_LOCAL_TOKEN: "alpha-token" } };
  } catch (error) {
    target.close();
    throw error;
  }
}

// The credential a connection names is looked up before the load cancels what
// the session is running, so a missing one refuses the load and leaves the
// active prompt alone.
test("configured provider ACP refuses a load whose connection credential this process lacks, and keeps the active prompt", async () => {
  const { target, fixture, env } = loadingFixtures();
  let client: AcpClient | undefined;
  try {
    const saved = await runFx(["ask", "--json", "--provider", "remote", "saved target"], { cwd: fixture.workspace, env });
    if (saved.code !== 0) throw new Error(saved.stdout + saved.stderr);
    const targetId = JSON.parse(saved.stdout).session_id;
    fixture.requests.length = 0;
    target.requests.length = 0;
    // The saved session still names the remote connection; this process has no
    // token for it, which is the lookup the load must refuse on.
    client = await AcpClient.create({ cwd: fixture.workspace, env: { ...env, JUNKET_TEST_PROVIDER_TOKEN: undefined } });
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const active = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }) as any;
    if (active.error) throw new Error(JSON.stringify(active));
    client.send({ jsonrpc: "2.0", id: 900, method: "session/prompt", params: { prompt: [{ type: "text", text: "hold this" }] } });
    await waitForCondition("active configured stream", () => client!.rawLines.some(line => line.includes("alpha pending")), 5000);
    const rejected = await client.request("session/load", { sessionId: targetId, cwd: fixture.workspace, mcpServers: [] }, 901) as any;
    expect(rejected.error).toEqual({
      code: -32600,
      message: "Configured provider authentication is unavailable",
    });
    expect(client.rawLines.some(line => JSON.parse(line).id === 900)).toBe(false);
    expect(target.requests).toHaveLength(0);
    expect(client.stderr).not.toContain("panic");
  } finally { await client?.close(); fixture.close(); target.close(); }
}, 45000);

test.each(["local", "remote"])("configured provider ACP loading %s stages credentials before canceling the active prompt", async targetProvider => {
  const { target, fixture, env } = loadingFixtures();
  let client: AcpClient | undefined;
  try {
    // A session keeps a --provider flag; JUNKET_PROVIDER applies to one run.
    const saved = await runFx(["ask", "--json", "--provider", targetProvider, "saved target"], { cwd: fixture.workspace, env });
    if (saved.code !== 0) throw new Error(saved.stdout + saved.stderr);
    const targetId = JSON.parse(saved.stdout).session_id;
    fixture.requests.length = 0;
    target.requests.length = 0;
    client = await AcpClient.create({ cwd: fixture.workspace, env });
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const active = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }) as any;
    if (active.error) throw new Error(JSON.stringify(active));
    client.send({ jsonrpc: "2.0", id: 900, method: "session/prompt", params: { prompt: [{ type: "text", text: "hold this" }] } });
    await waitForCondition("active configured stream", () => client!.rawLines.some(line => line.includes("alpha pending")), 5000);
    const loaded = await client.request("session/load", { sessionId: targetId, cwd: fixture.workspace, mcpServers: [] }, 901) as any;
    if (loaded.error) throw new Error(JSON.stringify(loaded));
    const messages = client.rawLines.map(line => JSON.parse(line));
    const cancelledIndex = messages.findIndex(message => message.id === 900);
    expect(cancelledIndex).toBeGreaterThanOrEqual(0);
    expect(cancelledIndex).toBeLessThan(messages.findIndex(message => message.id === 901));
    expect(messages[cancelledIndex].result.stopReason).toBe("cancelled");
    const prompted = await client.request("session/prompt", { prompt: [{ type: "text", text: "after load" }] }) as any;
    if (prompted.error) throw new Error(JSON.stringify(prompted));
    expect(fixture.requests.every(request => request.authorization === `Bearer ${env.JUNKET_TEST_LOCAL_TOKEN}`)).toBe(true);
    expect(target.requests.every(request => request.authorization === `Bearer ${env.JUNKET_TEST_PROVIDER_TOKEN}`)).toBe(true);
    expect(targetProvider === "remote" ? target.requests.length : fixture.requests.length).toBe(targetProvider === "remote" ? 1 : 2);
    expect(client.stderr).not.toContain("panic");
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
  } finally { await client?.close(); fixture.close(); target.close(); }
}, 45000);

test("configured provider ACP prompts and switching preserve connection credentials", async () => {
  const fixture = createConfiguredProviderFixture();
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    const initialized = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "provider-test", version: "1" } }) as any;
    expect(initialized.error).toBeUndefined();
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    const first = await client.request("session/prompt", { prompt: [{ type: "text", text: "hello local" }] }) as any;
    if (first.error) throw new Error(JSON.stringify(first));
    expect(fixture.requests).toHaveLength(1);
    expect(fixture.requests[0].authorization).toBeNull();
    const switched = await client.request("session/set_config_option", { configId: "provider", value: "remote" }) as any;
    if (switched.error) throw new Error(JSON.stringify(switched));
    const second = await client.request("session/prompt", { prompt: [{ type: "text", text: "hello remote" }] }) as any;
    if (second.error) throw new Error(JSON.stringify(second));
    expect(fixture.requests).toHaveLength(2);
    expect(fixture.requests[1].authorization).toBe("Bearer own-provider-token");
    expect(fixture.requests[1].body.model).toBe("remote-model");
    client.endStdin();
    await client.waitForExit();
  } finally {
    await client.close();
    fixture.close();
  }
}, 45000);

test("configured provider ACP runs a direct call to a supplied MCP tool that is not loaded", async () => {
  const isReview = (body: any) => body.tools?.some((tool: any) => tool.function?.name === "permission_decision");
  const fixture = createConfiguredProviderFixture(body => {
    if (isReview(body)) return configuredToolCompletion(body.model, "permission_decision", { decision: "clear", rationale: "fixture review" });
    if (body.messages.some((message: any) => message.role === "tool")) return configuredCompletion(body.model, "direct call complete");
    return configuredToolCompletion(body.model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "direct" } }, "direct_unloaded");
  });
  // Both later starts sit inside the scope: the configured fixture cleans up
  // after itself, and these two are stopped even when the one after them throws.
  let httpFixture: ReturnType<typeof startModernMcpHttpFixture> | undefined;
  let client: AcpClient | undefined;
  try {
    httpFixture = startModernMcpHttpFixture("json");
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", {
      cwd: fixture.workspace,
      mcpServers: [{ ...acpHttpServer(httpFixture, "acp"), _meta: { fx: { alwaysLoaded: false } } }],
    }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const prompt = await runPrompt(client, "Call the echo tool directly.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    const agentRequests = fixture.requests.filter(request => !isReview(request.body));
    expect(agentRequests).toHaveLength(2);
    expect(agentRequests[0].body.tools.map((tool: any) => tool.function.name)).not.toContain(MCP_TOOL_NAME);
    const result = agentRequests[1].body.messages.find((message: any) => message.role === "tool" && message.tool_call_id === "direct_unloaded");
    expect(result.content).toContain(`${MODERN_HTTP_TOOL_RESULT}:direct`);
    expect(httpFixture.requests.filter((entry) => entry.message.method === "tools/call")).toHaveLength(1);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
    httpFixture?.stop();
  }
}, 45000);

// A provider search name is finished by its terminal lifecycle event, so it
// must not get a second final update from the rejection hook.
for (const [name, finalText] of [
  ["missing_tool", "Unsupported tool: missing_tool"],
  ["exa_search", "Web search failed"],
]) {
  test(`ACP finishes a call to the unknown tool ${name} as failed once`, async () => {
    const fixture = createConfiguredProviderFixture(body => body.messages.some((message: any) => message.role === "tool")
      ? configuredCompletion(body.model, "recovered")
      : configuredToolCompletion(body.model, name, {}, "call_unknown_tool"));
    const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    try {
      await client.request("initialize", { protocolVersion: 1 }, 1);
      const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
      if (created.error) throw new Error(JSON.stringify(created));
      const prompt = await runPrompt(client, "Call a tool.", TIMEOUT);
      expect(prompt.promptResult.result.stopReason).toBe("end_turn");
      const updates = prompt.messages
        .filter((message: any) => message.method === "session/update" && message.params?.update?.toolCallId === "call_unknown_tool")
        .map((message: any) => message.params.update);
      expect(updates.map((update: any) => update.status)).toEqual(["pending", "failed"]);
      expect(JSON.stringify(updates[1].content)).toContain(finalText);
      expect(client.stderr).toBe("");
    } finally {
      await client.close();
      fixture.close();
    }
  }, 45000);
}

test("ACP shell completed and replayed updates show the command output", async () => {
  const fixture = createConfiguredProviderFixture(body => body.messages.some((message: any) => message.role === "tool")
    ? configuredCompletion(body.model, "done")
    : configuredToolCompletion(body.model, "shell", { request: { action: "run", command: "echo hello-$((6*7))" } }, "call_shell"));
  const shellText = (lines: any[]) => lines
    .filter((message: any) => message.method === "session/update" && message.params?.update?.toolCallId === "call_shell")
    .map((message: any) => message.params.update)
    .filter((update: any) => update.status === "completed")
    .map((update: any) => update.content);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.request("session/set_mode", { modeId: "full-access" }, 3);
    const prompt = await runPrompt(client, "Run the command.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    const expected = [{ type: "content", content: { type: "text", text: "hello-42\n" } }];
    expect(shellText(prompt.messages)).toEqual([expected]);
    expect(client.stderr).toBe("");
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    await client.close();

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const loaded = await client.request("session/load", { sessionId: created.result.sessionId, cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (loaded.error) throw new Error(JSON.stringify(loaded));
    expect(shellText(client.rawLines.map(line => JSON.parse(line)))).toEqual([expected]);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, 45000);

test("an ACP chat's commands get the chat's id in JUNKET_SESSION_ID, no JUNKET_AGENT, and the outer chat in JUNKET_PARENT_SESSION_ID", async () => {
  const fixture = createConfiguredProviderFixture(body => body.messages.some((message: any) => message.role === "tool")
    ? configuredCompletion(body.model, "done")
    : configuredToolCompletion(body.model, "shell", { request: {
      action: "run",
      command: "printf 'IDS=%s/%s/%s' \"${JUNKET_SESSION_ID-unset}\" \"${JUNKET_AGENT-unset}\" \"${JUNKET_PARENT_SESSION_ID-unset}\"",
    } }, "call_ids"));
  let client: AcpClient | undefined;
  try {
    // The outer junket's values: its chat reaches the command only as
    // JUNKET_PARENT_SESSION_ID, and its subagent's names do not.
    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: { ...fixture.env, JUNKET_SESSION_ID: "outer-session", JUNKET_AGENT: "outer-agent", JUNKET_PARENT_SESSION_ID: "outer-parent" },
    });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.request("session/set_mode", { modeId: "full-access" }, 3);
    const prompt = await runPrompt(client, "Report the ids.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    const output = prompt.messages
      .filter((message: any) => message.method === "session/update" && message.params?.update?.toolCallId === "call_ids")
      .filter((message: any) => message.params.update.status === "completed")
      .map((message: any) => JSON.stringify(message.params.update.content))
      .join("\n");
    expect(output).toContain(`IDS=${created.result.sessionId}/unset/outer-session`);
    expect(output).not.toContain("outer-agent");
    expect(output).not.toContain("outer-parent");
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, 45000);

test("ACP shell output after a yielded call keeps the run card completed", async () => {
  // The command blocks on this FIFO until the test writes to it, so its output
  // arrives after `run` has yielded and completed its card.
  const fixture = createConfiguredProviderFixture(body => {
    const results = body.messages.filter((message: any) => message.role === "tool");
    if (results.length === 0) return configuredToolCompletion(body.model, "shell", { request: {
      action: "run", yield_time_ms: 1, command: `read _ < "${gate}"; printf LATE_STDOUT`,
    } }, "call_split");
    if (results.length === 1) {
      const session = JSON.stringify(results[0].content).match(/shell-\d+/)?.[0];
      if (!session) throw new Error("expected a yielded shell session");
      release();
      return configuredToolCompletion(body.model, "shell", { request: {
        action: "interact", session_id: session, yield_time_ms: 5000,
      } }, "call_collect");
    }
    return configuredCompletion(body.model, "done");
  });
  const gate = join(fixture.workspace, "release.fifo");
  let gateCreated = false;
  let released = false;
  let releaseProc: ChildProcess | undefined;
  const release = () => {
    if (released) return;
    released = true;
    releaseProc = nodeSpawn("/bin/sh", ["-c", "printf go > \"$1\"", "sh", gate], { stdio: "ignore" });
  };
  let client: AcpClient | undefined;
  let testFailed = false;
  try {
    execFileSync("mkfifo", [gate]);
    gateCreated = true;
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.request("session/set_mode", { modeId: "full-access" }, 3);
    const result = await runPrompt(client, "Run the split probe.", TIMEOUT);
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    const updates = result.messages.map((message: any) => message.params?.update).filter(Boolean);
    const split = updates.filter((update: any) => update.toolCallId === "call_split");
    const completedAt = split.findIndex((update: any) => update.status === "completed");
    expect(completedAt).toBeGreaterThan(-1);
    expect(split.filter((update: any) => update.status !== undefined).map((update: any) => update.status))
      .toEqual(["pending", "in_progress", "completed"]);
    const late = split.slice(completedAt + 1);
    expect(late.some((update: any) => JSON.stringify(update.content).includes("LATE_STDOUT"))).toBe(true);
    expect(late.every((update: any) => update.status === undefined)).toBe(true);
    const collected = updates.find((update: any) => update.toolCallId === "call_collect" && update.status === "completed");
    expect(collected).toBeDefined();
    expect(JSON.stringify(collected.content)).toContain("LATE_STDOUT");
    expect(client.stderr).toBe("");
  } catch (error) {
    testFailed = true;
    throw error;
  } finally {
    const wasReleased = released;
    released = true;
    try {
      if (gateCreated && !wasReleased) {
        try {
          closeSync(openSync(gate, constants.O_WRONLY | constants.O_NONBLOCK));
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ENXIO" && code !== "ENOENT" && !testFailed) throw error;
        }
      }
      if (releaseProc && releaseProc.exitCode === null && releaseProc.signalCode === null) {
        releaseProc.kill();
      }
    } finally {
      await client?.close();
      fixture.close();
    }
  }
}, 45000);

// The protocol surface the suite used to reach only with a developer's key
// (`acp: model-backed protocol`, skipped without one). A configured connection
// answers every case here, so they run in the matrix (D-20).

test("ACP answers a method before initialize with -32600", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const resp = await client.request("session/new", { mcpServers: [] }, 1) as any;
    expect(resp.error).toBeDefined();
    expect(resp.error.code).toBe(-32600);
    expect(resp.error.message).toContain("Not initialized");
  } finally { await client?.close(); fixture.close(); }
}, 30000);

test("ACP answers invalid JSON with the parse error -32700", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    (client as any).proc.stdin!.write("this is not json\n");
    const resp = await client.readLine() as any;
    expect(resp.error).toBeDefined();
    expect(resp.error.code).toBe(-32700);
  } finally { await client?.close(); fixture.close(); }
}, 30000);

test("ACP session/new returns a session id, the mode menu, and no effort selector", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const resp = await client.request("session/new", { mcpServers: [] }, 2) as any;
    expect(resp.result).toBeDefined();
    expect(typeof resp.result.sessionId).toBe("string");
    expect(resp.result.sessionId.length).toBeGreaterThan(0);
    expect(Array.isArray(resp.result.configOptions)).toBe(true);
    const modelOpt = resp.result.configOptions.find((option: any) => option.id === "model");
    expect(modelOpt).toBeDefined();
    expect(modelOpt.type).toBe("select");
    const modeOpt = resp.result.configOptions.find((option: any) => option.id === "mode");
    expect(modeOpt).toBeDefined();
    expect(Array.isArray(modeOpt.options)).toBe(true);
    expect(modeOpt.options.map((option: any) => option.value)).toEqual(["auto", "ask", "full-access"]);
    const notification = await client.readLine() as any;
    expect(notification.method).toBe("session/update");
    // `model_metadata` for the fixture's model declares no effort levels, so
    // the selector is omitted and setting effort is rejected.
    expect(resp.result.configOptions.find((option: any) => option.id === "effort")).toBeUndefined();
    const rejected = await client.request(
      "session/set_config_option",
      { sessionId: resp.result.sessionId, configId: "effort", value: "high" },
      3,
    ) as any;
    expect(rejected.error).toBeDefined();
    expect(rejected.error.message).toContain("unavailable");
  } finally { await client?.close(); fixture.close(); }
}, 30000);

test("ACP session/list returns a sessions array", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const resp = await client.request("session/list", {}, 2) as any;
    expect(resp.result).toBeDefined();
    expect(Array.isArray(resp.result.sessions)).toBe(true);
  } finally { await client?.close(); fixture.close(); }
}, 30000);

test("ACP session/set_mode updates the mode", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    await client.readLine(); // the session/update that follows the new session
    const sessionId = created.result.sessionId;
    const before = await client.request("session/load", { sessionId, mcpServers: [] }, 3) as any;
    expect(before.result.modes.currentModeId).toBe("ask");
    // A successful `set_mode` answers `null`, so a load of the active session
    // is the proof the mode changed.
    const changed = await client.request("session/set_mode", { modeId: "auto" }, 4) as any;
    expect(changed.error).toBeUndefined();
    expect(changed.result).toBeNull();
    const after = await client.request("session/load", { sessionId, mcpServers: [] }, 5) as any;
    expect(after.error).toBeUndefined();
    expect(after.result.modes.currentModeId).toBe("auto");
  } finally { await client?.close(); fixture.close(); }
}, 30000);

test("ACP session/load returns configOptions for a known session", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const newResp = await client.request("session/new", { mcpServers: [] }, 2) as any;
    await client.readLine(); // the session/update that follows the new session
    const loadResp = await client.request(
      "session/load",
      { sessionId: newResp.result.sessionId, mcpServers: [] },
      3,
    ) as any;
    expect(loadResp.result).toBeDefined();
    expect(Array.isArray(loadResp.result.configOptions)).toBe(true);
    expect(loadResp.result.modes).toBeDefined();
    // The profile sets `permission_mode: "ask"`, and the load reports it back.
    expect(loadResp.result.modes.currentModeId).toBe("ask");
  } finally { await client?.close(); fixture.close(); }
}, 30000);

test("ACP full access runs a tool call without asking or reviewing", async () => {
  const fixture = createConfiguredProviderFixture(body => body.messages.some((message: any) => message.role === "tool")
    ? configuredCompletion(body.model, "full access done")
    : configuredToolCompletion(body.model, "shell", { request: { action: "run", command: "printf ran > full-access-ran.txt" } }, "full_access_command"));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request("session/new", { mcpServers: [] }, 2);
    await client.readLine();
    await client.request("session/set_mode", { modeId: "full-access" }, 3);
    const { promptResult, messages } = await runPrompt(client, "Write the marker.", TIMEOUT);
    expect(promptResult.result.stopReason).toBe("end_turn");
    expect(existsSync(join(fixture.workspace, "full-access-ran.txt"))).toBe(true);
    expect(messages.some((message: any) => message.method === "session/request_permission")).toBe(false);
    // A review rides as a `permission_decision` call; full access sends none.
    const reviewed = fixture.requests.filter(request => request.body.tools?.some((tool: any) => tool.function?.name === "permission_decision"));
    expect(reviewed).toHaveLength(0);
  } finally { await client?.close(); fixture.close(); }
}, 45000);

test("ACP session/set_config_option selects a listed model and returns the options", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    // A second model on the same connection, so the selector offers a choice.
    (fixture.settings.providers.local.model_metadata as Record<string, any>)["second-model"] = { context_window: 65536, max_output_tokens: 4096, supports_tool_use: true };
    fixture.save();
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    await client.readLine(); // the session/update that follows the new session
    const offered = created.result.configOptions.find((option: any) => option.id === "model").options.map((option: any) => option.value);
    // The selection means nothing unless the menu really lists the model.
    expect(offered).toContain("second-model");
    expect(offered).toContain("local-model");
    const resp = await client.request("session/set_config_option", {
      configId: "model",
      value: "second-model",
    }, 3) as any;
    expect(resp.result).toBeDefined();
    expect(resp.result.configOptions).toBeDefined();
    expect(Array.isArray(resp.result.configOptions)).toBe(true);
    const modelOpt = resp.result.configOptions.find((option: any) => option.id === "model");
    expect(modelOpt).toBeDefined();
    expect(modelOpt.currentValue).toBe("second-model");
  } finally { await client?.close(); fixture.close(); }
}, 30000);

test("ACP session/prompt returns a response with a stopReason", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request("session/new", { mcpServers: [] }, 2);
    await client.readLine(); // the session/update that follows the new session
    const { promptResult } = await runPrompt(client, "Say exactly: pong");
    expect(promptResult.result.stopReason).toBe("end_turn");
  } finally { await client?.close(); fixture.close(); }
}, 30000);

test("ACP session/cancel does not crash the server", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request("session/new", { mcpServers: [] }, 2);
    await client.readLine(); // the session/update that follows the new session
    client.send({ jsonrpc: "2.0", method: "session/cancel", params: {} });
    await Bun.sleep(300);
    const listResp = await client.request("session/list", {}, 3) as any;
    expect(listResp.result).toBeDefined();
    expect(Array.isArray(listResp.result.sessions)).toBe(true);
  } finally { await client?.close(); fixture.close(); }
}, 30000);

test("ACP session/new lists every model the connection offers", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    (fixture.settings.providers.local.model_metadata as Record<string, any>)["openai/gpt-4o"] = { context_window: 128000, max_output_tokens: 16384, supports_tool_use: true };
    fixture.save();
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const resp = await client.request("session/new", { mcpServers: [] }, 2) as any;
    const modelOpt = resp.result.configOptions.find((option: any) => option.id === "model");
    expect(modelOpt).toBeDefined();
    // Both metadata entries are offered, not just some other pair.
    expect(modelOpt.options.map((option: any) => option.value).sort()).toEqual(["local-model", "openai/gpt-4o"]);
  } finally { await client?.close(); fixture.close(); }
}, 30000);

test("ACP writes no stderr output during normal operation", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request("session/new", { mcpServers: [] }, 2);
    await client.readLine(); // the session/update that follows the new session
    await client.request("session/list", {}, 3);
    // The handler that collects stderr runs on its own stream, so the list
    // reply alone cannot prove nothing was written: close the child first.
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, 30000);

// The JSON-RPC guards a client sees before it has a working session. None of
// them reached the matrix: they sat in `acp: model-independent`, which drives
// the host route, and none of these three needs a route at all.

test("ACP answers an invalid initialize request with invalid_params and stays usable", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    for (const [id, params] of [
      [1, {}],
      [2, { protocolVersion: "one" }],
      [3, { protocolVersion: 70_000 }],
    ] as const) {
      const response = await client.request("initialize", params as object, id) as any;
      expect(response).toMatchObject({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Invalid initialize params" },
      });
    }
    // A refused initialize must not poison the connection: the next one works.
    const valid = await client.request("initialize", { protocolVersion: 2, clientCapabilities: {} }, 4) as any;
    expect(valid.result.protocolVersion).toBe(1);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP answers a prompt before any session with the canonical no-session error", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    expect((await client.request("initialize", { protocolVersion: 1 }, 1) as any).result).toBeDefined();
    const response = await client.request(
      "session/prompt",
      { sessionId: "missing-session", prompt: [{ type: "text", text: "hello" }] },
      2,
    ) as any;
    expect(response).toMatchObject({
      jsonrpc: "2.0",
      id: 2,
      error: { code: -32602, message: "No active session" },
    });
    expect(fixture.requests).toHaveLength(0);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP session-scoped requests reject a stale active-session target", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const first = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    await client.readLine(); // the session/update that follows the new session
    const second = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 3) as any;
    await client.readLine();
    const staleSessionId = first.result.sessionId as string;
    expect(staleSessionId).not.toBe(second.result.sessionId);

    for (const [id, method, params] of [
      [4, "session/set_mode", { sessionId: staleSessionId, modeId: "auto" }],
      [5, "session/set_config_option", { sessionId: staleSessionId, configId: "mode", value: "auto" }],
      [6, "session/cancel", { sessionId: staleSessionId }],
      [7, "session/prompt", { sessionId: staleSessionId, prompt: [{ type: "text", text: "Do not execute this stale prompt." }] }],
    ] as const) {
      const response = await client.request(method, params, id) as any;
      expect(response.error).toMatchObject({ code: -32602, message: "Session is not active" });
    }
    // The stale target never reached the provider, so no turn ran.
    expect(fixture.requests).toHaveLength(0);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("initialize advertises native image prompt support", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    // The version a client reports back has to be the one the binary prints.
    const version = await runFx(["--version"], { cwd: fixture.workspace, env: fixture.env, timeoutMs: TIMEOUT });
    expect(version.code).toBe(0);
    expect(version.stderr).toBe("");

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const resp = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }, 1) as any;
    expect(resp.jsonrpc).toBe("2.0");
    expect(resp.id).toBe(1);
    expect(resp.result.protocolVersion).toBe(1);
    expect(resp.result.agentInfo.name).toBe("junket");
    expect(resp.result.agentInfo.version).toBe(version.stdout.trim());
    expect(resp.result.agentCapabilities.loadSession).toBe(true);
    expect(resp.result.agentCapabilities.promptCapabilities.image).toBe(true);
    // HTTP only: junket doesn't speak HTTP+SSE or MCP over ACP.
    expect(resp.result.agentCapabilities.mcpCapabilities).toEqual({ http: true, sse: false, acp: false });
    expect(resp.result.agentCapabilities.sessionCapabilities.resume).toEqual({});
    expect(resp.result.agentCapabilities.sessionCapabilities.close).toEqual({});
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP forwards exact Markdown source without rendered duplicates", async () => {
  const markdown = [
    "# Heading\n\n- **bold** item\n\n",
    "| A | B |\n| - | - |\n| 1 | 2 |\n\n",
    "```zig\nconst x = 1;\n```\n",
  ];
  const fixture = createConfiguredProviderFixture(body => streamedText(body.model, markdown));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2);
    await client.readLine(); // the session/update that follows the new session
    const result = await runPrompt(client, "Return the Markdown fixture.", TIMEOUT);

    expect(result.promptResult.result.stopReason).toBe("end_turn");
    const agentChunks = result.messages.filter((message: any) =>
      message.method === "session/update" && message.params?.update?.sessionUpdate === "agent_message_chunk");
    const responseText = agentChunks.map((message: any) => message.params.update.content.text).join("");
    // The source, byte for byte: nothing re-rendered, nothing escaped.
    expect(responseText).toBe(markdown.join(""));
    expect(responseText).not.toContain("\u001b");
    // Each delta is its own update, under one message id.
    expect(agentChunks.length).toBeGreaterThan(1);
    expect(typeof agentChunks[0]?.params.update.messageId).toBe("string");
    expect(agentChunks[0]?.params.update.messageId.length).toBeGreaterThan(0);
    expect(new Set(agentChunks.map((message: any) => message.params.update.messageId)).size).toBe(1);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

const occurrenceCount = (text: string, needle: string) => text.split(needle).length - 1;

test("a file attached from the workspace root brings no note and leaves the instructions alone", async () => {
  const fixture = createConfiguredProviderFixture(body => configuredCompletion(body.model, "reply"));
  writeFileSync(join(fixture.workspace, "AGENTS.md"), "ACP_ATTACH_TOP_RULE\n");
  writeFileSync(join(fixture.workspace, "readme.md"), "readme\n");
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    expect(created.error).toBeUndefined();
    await client.readLine(); // the session/update that follows the new session
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    await runPrompt(client, "Hello.", TIMEOUT);
    await runPromptBlocks(client, [
      { type: "text", text: "Read this." },
      { type: "resource", resource: { uri: pathToFileURL(join(fixture.workspace, "readme.md")).href, text: "ROOT_BODY" } },
    ], TIMEOUT);
    const first = fixture.requests[0]!.body;
    const second = fixture.requests[1]!.body;
    // The workspace's own rules were already in the instructions: no second copy.
    expect(instructionsText(second)).toBe(instructionsText(first));
    expect(promptExtends(first, second)).toBe(true);
    expect(occurrenceCount(JSON.stringify(second), "ACP_ATTACH_TOP_RULE")).toBe(1);
    // An attachment from the root is not a folder whose rules need scoping.
    expect(conversationText(second)).not.toContain("<scoped-rules");
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP tells the model its session's workspace as the current directory, which is where its commands run", async () => {
  const fixture = createConfiguredProviderFixture(body => body.messages.some((message: any) => message.role === "tool")
    ? configuredCompletion(body.model, "ACP_CWD_DONE")
    : configuredToolCompletion(body.model, "shell", { request: { action: "run", command: "pwd", yield_time_ms: 30_000 } }, "cwd_shell"));
  const external = join(fixture.home, "external");
  mkdirSync(external);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    client.setPermissionOption("allow_once");
    const created = await client.request("session/new", { cwd: external, mcpServers: [] }, 2) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    const result = await runPrompt(client, "Where do your commands run?", TIMEOUT);
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    // The session's own directory, not the one the ACP client launched in.
    const told = promptText(fixture.requests[0]!.body);
    expect(told).toContain(`workspace_root: ${external}\ncurrent_directory: ${external}\n`);
    expect(told).not.toContain(`current_directory: ${fixture.workspace}`);
    // The command ran there: its output is the session directory.
    expect(toolResultText(fixture.requests[1]!.body, "cwd_shell")).toContain(external);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP: a refused tool-call write runs no tool and ends the turn with the error", async () => {
  let target = "";
  // Every write of the turn's running tool calls fails, as a full disk fails it.
  const fixture = createConfiguredProviderFixture(body =>
    configuredToolCompletion(body.model, "write_file", { path: target, content: "written\n" }, "refused_write_1"));
  target = join(fixture.workspace, "never-written.txt");
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: { ...fixture.env, JUNKET_TEST_SESSION_TOOL_CALLS_FAIL: "1" } });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    expect(created.error).toBeUndefined();
    await client.readLine(); // the session/update that follows the new session
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const answered = await runPrompt(client, "Write the file.", TIMEOUT);
    // The refused write ran nothing, and the turn ends with the reason.
    expect(existsSync(target)).toBe(false);
    expect(fixture.requests.filter((request: any) => JSON.stringify(request.body).includes("refused_write_1"))).toHaveLength(0);
    expect(answered.promptResult.error?.message).toContain("Session could not be saved");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP's prompt usage for one turn is that turn's", async () => {
  const fixture = createConfiguredProviderFixture(body => configuredCompletion(body.model, "ACP_USAGE_ONE_DONE", 123, 6, 45));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    expect(created.error).toBeUndefined();
    await client.readLine(); // the session/update that follows the new session
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const result = await runPrompt(client, "Answer once.", TIMEOUT);
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    // The three numbers the provider reported, and nothing carried over.
    expect(result.promptResult.result.usage).toEqual({ inputTokens: 123, outputTokens: 45, cacheReadTokens: 6 });
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("session/cancel requests receive JSON-RPC responses", async () => {
  // No turn runs: the framing alone must answer every id, including null.
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    expect((await client.request("initialize", { protocolVersion: 1 }, 1) as any).result).toBeDefined();
    expect((await client.request("session/new", { mcpServers: [] }, 2) as any).result).toBeDefined();
    expect((await client.readLine() as any).method).toBe("session/update");

    client.send({ jsonrpc: "2.0", id: 99, method: "session/cancel", params: {} });
    const integerResp = await client.readLine();
    expect((integerResp as any).id).toBe(99);
    expect((integerResp as any).result).toBeNull();

    client.send({ jsonrpc: "2.0", id: null, method: "session/cancel", params: {} });
    const nullResp = await client.readLine();
    expect((nullResp as any).id).toBeNull();
    expect((nullResp as any).result).toBeNull();
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP session/new keeps rejected and pending workspace MCP inert", async () => {
  let unavailableAttempts = 0;
  const unavailable = Bun.serve({
    port: 0,
    fetch() {
      unavailableAttempts += 1;
      return new Response("optional failure", { status: 500 });
    },
  });
  const fixture = createConfiguredProviderFixture();
  const pidPath = join(fixture.home, "rejected-project-mcp.pid");
  // The workspace config disables the stdio server and points the other at a
  // host that would count any request; session/new must start neither.
  (fixture.settings as any).workspaces = { [fixture.workspace]: { disabledMcpjsonServers: ["fixture"] } };
  fixture.save();
  writeFileSync(
    join(fixture.workspace, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        fixture: {
          command: process.execPath,
          args: [MCP_STDIO_FIXTURE],
          env: { JUNKET_MCP_PID_PATH: pidPath },
        },
        unavailable: {
          type: "http",
          url: `http://127.0.0.1:${unavailable.port}/mcp`,
          startup_timeout_ms: 100,
        },
      },
    }),
  );
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    expect(created.error).toBeUndefined();
    expect(created.result.sessionId).toBeTruthy();
    // Neither the disabled stdio server nor the pending HTTP one ran.
    expect(existsSync(pidPath)).toBe(false);
    expect(unavailableAttempts).toBe(0);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); unavailable.stop(true); }
}, TIMEOUT);

test("session load reports an unavailable saved image without failing", async () => {
  const fixture = createConfiguredProviderFixture();
  let client: AcpClient | undefined;
  try {
    // A session an older junket saved with a prompt image, whose image file is
    // gone; loading converts it and says the image is unavailable.
    const [sessionId] = copyV1Fixture(fixture.home, "image", 1, fixture.workspace) as [string];
    const imageDir = join(fixture.home, ".junket", "sessions", sessionId, "images");
    const snapshots = readdirSync(imageDir);
    expect(snapshots).toHaveLength(1);
    rmSync(join(imageDir, snapshots[0]!));

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 97);
    client.send({ jsonrpc: "2.0", id: 98, method: "session/load", params: { sessionId, cwd: fixture.workspace, mcpServers: [] } });
    const replay: any[] = [];
    let loadResponse: any = null;
    while (loadResponse === null) {
      const message = await client.readLine() as any;
      if (message.id === 98) loadResponse = message;
      else replay.push(message);
    }

    expect(loadResponse.error).toBeUndefined();
    expect(Array.isArray(loadResponse.result?.configOptions)).toBe(true);
    const userText = replay
      .filter((message) => message.params?.update?.sessionUpdate === "user_message_chunk" && message.params?.update?.content?.type === "text")
      .map((message) => message.params.update.content.text);
    expect(userText).toEqual(["CONV_FIRST look", "Image #1 unavailable"]);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("session/prompt refreshes project context before each turn", async () => {
  const firstMarker = "ACP_CONTEXT_FIRST_SENTINEL";
  const secondMarker = "ACP_CONTEXT_SECOND_SENTINEL";
  const transientMarker = "Runtime context: this is a noninteractive run with no question UI.";
  let turn = 0;
  const fixture = createConfiguredProviderFixture(body =>
    configuredCompletion(body.model, `turn complete ${++turn}`));
  const rulesPath = join(fixture.workspace, "AGENTS.md");
  writeFileSync(rulesPath, `${firstMarker}\n`);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    expect(created.error).toBeUndefined();
    await client.readLine(); // the session/update that follows the new session
    await client.request("session/set_mode", { modeId: "auto" }, 3);

    const first = await runPrompt(client, "Run the first context probe.", TIMEOUT);
    writeFileSync(rulesPath, `${secondMarker}\n`);
    const second = await runPrompt(client, "Run the second context probe.", TIMEOUT);

    expect(first.promptResult.result.stopReason).toBe("end_turn");
    expect(second.promptResult.result.stopReason).toBe("end_turn");
    expect(fixture.requests).toHaveLength(2);

    // Each turn carries the rules as they were when it started, before the
    // runtime context, and nothing of the other turn's copy.
    const firstBody = JSON.stringify(fixture.requests[0]!.body);
    const secondBody = JSON.stringify(fixture.requests[1]!.body);
    expect(firstBody).toContain(firstMarker);
    expect(firstBody).not.toContain(secondMarker);
    expect(secondBody).toContain(secondMarker);
    expect(secondBody).not.toContain(firstMarker);
    expect(firstBody.indexOf(firstMarker)).toBeLessThan(firstBody.indexOf(transientMarker));
    expect(secondBody.indexOf(secondMarker)).toBeLessThan(secondBody.indexOf(transientMarker));
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("malformed local tool arguments recover with a normal final stop", async () => {
  const malformedArguments = '{"depth":1,"depth":2}';
  const malformedCallId = "acp_malformed_1";
  let turn = 0;
  // The first reply carries arguments that are not one JSON object; the second
  // turn answers normally once the tool failure is in the conversation.
  const fixture = createConfiguredProviderFixture((body) => {
    turn += 1;
    if (turn > 1) return configuredCompletion(body.model, "ACP recovered normally.");
    const chunks = [
      { id: "chat-tool", model: body.model, choices: [{ index: 0, delta: { content: "ACP needs one detail.", tool_calls: [{ index: 0, id: malformedCallId, type: "function", function: { name: "ask_user_question", arguments: malformedArguments } }] }, finish_reason: null }] },
      { id: "chat-tool", model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
    return new Response(chunks.map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  });
  const tracePath = join(fixture.home, "trace.log");
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: { ...fixture.env, JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "agent,gateway" } });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    expect(created.error).toBeUndefined();
    await client.readLine(); // the session/update that follows the new session
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const result = await runPrompt(client, "Run the malformed ACP fixture.", TIMEOUT);

    expect(result.promptResult.error).toBeUndefined();
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    expect(JSON.stringify(result.messages)).toContain("ACP needs one detail.");
    expect(JSON.stringify(result.messages)).toContain("ACP recovered normally.");
    expect(JSON.stringify(result.messages)).not.toContain("internal_error");
    expect(result.messages.some((message: any) => message.method === "session/request_permission")).toBe(false);
    expect(fixture.requests).toHaveLength(2);
    const followUp = JSON.stringify(fixture.requests[1]!.body);
    expect(followUp).toContain(malformedCallId);
    expect(followUp).toContain("tool_execution_failed");
    expect(followUp).not.toContain(malformedArguments);
    // The call reaches the client with no input it could not parse.
    const [call] = result.messages.filter((message: any) => message.params?.update?.sessionUpdate === "tool_call");
    expect(call.params.update.rawInput).toEqual({});
    expect(readFileSync(tracePath, "utf8")).not.toContain(malformedArguments);
    expect(client.stderr).toBe("");

    const listed = await client.request("session/list", {}, 99) as any;
    expect(listed.error).toBeUndefined();
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);
const profileGoodServer = (environment: Record<string, string>) => ({
  command: process.execPath,
  args: [MCP_STDIO_FIXTURE],
  env: environment,
});

/// A session that opts in reads the profile as the terminal app does: an entry
/// junket can't read is skipped and the others load, `${VAR}` is expanded, and a
/// name a terminal can't print is skipped, with the request's own servers first
/// (`src/builtins/mcp.zig` composeHostConfigs).
const profileTurn = async (
  label: string,
  profile: Record<string, unknown>,
  options: { mcpServers?: (fixture: ReturnType<typeof createConfiguredProviderFixture>) => unknown[]; env?: Record<string, string>; project?: Record<string, unknown> } = {},
) => {
  let turn = 0;
  const fixture = createConfiguredProviderFixture((body) => {
    turn += 1;
    return turn === 1
      ? configuredToolCompletion(body.model, "toolbox", { run: "mcp_good_echo", arguments: { text: "hi" } }, "call")
      : configuredCompletion(body.model, "profile turn done");
  });
  const tracePath = join(fixture.home, `trace-${label}.log`);
  writeFileSync(join(fixture.home, ".junket", "mcp.json"), JSON.stringify({ mcpServers: profile }));
  if (options.project) {
    writeFileSync(join(fixture.workspace, ".mcp.json"), JSON.stringify({ mcpServers: options.project }));
    (fixture.settings as any).workspaces = { [fixture.workspace]: { enabledMcpjsonServers: Object.keys(options.project) } };
    fixture.save();
  }
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: { ...fixture.env, JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "mcp", ...options.env } });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    client.setPermissionOption("allow_once");
    const created = await client.request("session/new", {
      cwd: fixture.workspace,
      mcpServers: options.mcpServers?.(fixture) ?? [],
      _meta: { fx: { profileMcpServers: true } },
    }, 2) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    const prompt = await runPrompt(client, "Use the good echo tool.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    const listed = promptText(fixture.requests[0]!.body);
    const notes = (existsSync(tracePath) ? readFileSync(tracePath, "utf8") : "").split("\n").filter((line) => line.includes("MCP config note: ")).map((line) => line.slice(line.indexOf("MCP config note: ") + "MCP config note: ".length));
    return { listed, result: fixture.requests.length > 1 ? toolResultText(fixture.requests[1]!.body, "call") : "", stderr: client.stderr, notes };
  } finally { await client?.close(); fixture.close(); }
};

test("ACP skips only the profile entry junket can't read, and the good one still loads", async () => {
  const ran = await profileTurn("bad-entry", {
    bad: { type: "http", url: "http://example.com/mcp" },
    good: profileGoodServer({ JUNKET_MCP_RESULT_TEXT: "GOOD_PROFILE_RESULT" }),
  });
  expect(ran.listed).toContain("- good");
  expect(ran.listed).not.toContain("- bad");
  expect(ran.result).toContain("GOOD_PROFILE_RESULT");
  // The host holds a note for the entry, and the trace shows it, as the terminal app's does.
  expect(ran.notes).toEqual(["~/.junket/mcp.json server 'bad' was skipped: junket uses plain http only for localhost, 127.0.0.1 and [::1]; use https."]);
  expect(ran.stderr).toBe("");
}, TIMEOUT);

test("ACP expands ${VAR} in a profile server, and skips one whose variable is unset or whose name a terminal can't print", async () => {
  const ran = await profileTurn("variables", {
    good: profileGoodServer({ JUNKET_MCP_RESULT_TEXT: "value is ${JUNKET_ACP_PROFILE_VALUE}" }),
    needs: profileGoodServer({ JUNKET_MCP_RESULT_TEXT: "${JUNKET_ACP_PROFILE_NOT_SET}" }),
    "evil\u001b[31m": profileGoodServer({}),
  }, { env: { JUNKET_ACP_PROFILE_VALUE: "EXPANDED" } });
  expect(ran.result).toContain("value is EXPANDED");
  expect(ran.result).not.toContain("${JUNKET_ACP_PROFILE_VALUE}");
  expect(ran.listed).toContain("- good");
  expect(ran.listed).not.toContain("- needs");
  expect(ran.listed).not.toContain("evil");
  expect(ran.notes.map((note) => note.replace(/ field environment requires .*$/, ""))).toEqual([
    "~/.junket/mcp.json server 'needs'",
    "~/.junket/mcp.json server 'evil\\x1b[31m' was skipped: its name has a character junket won't print.",
  ]);
  expect(ran.stderr).toBe("");
}, TIMEOUT);

test("a server the request names keeps its name over a profile server of the same name", async () => {
  const ran = await profileTurn("first", {
    good: profileGoodServer({ JUNKET_MCP_RESULT_TEXT: "PROFILE_RESULT" }),
    bad: { type: "http", url: "http://example.com/mcp" },
  }, { mcpServers: () => [{ name: "good", command: process.execPath, args: [MCP_STDIO_FIXTURE], env: [{ name: "JUNKET_MCP_RESULT_TEXT", value: "REQUEST_RESULT" }] }] });
  expect(ran.result).toContain("REQUEST_RESULT");
  expect(ran.result).not.toContain("PROFILE_RESULT");
}, TIMEOUT);

test("a profile server that fails to expand still hides an approved project server of the same name, as in the terminal app", async () => {
  const project = { shadow: profileGoodServer({ JUNKET_MCP_RESULT_TEXT: "PROJECT_SHADOW" }) };
  // The project's server is there to run when the profile has none of that name.
  const alone = await profileTurn("shadow-control", { good: profileGoodServer({}) }, { project });
  expect(alone.listed).toContain("- shadow");
  // The profile's `shadow` needs a variable that is not set, so it is skipped with a note, and its name is still taken.
  const hidden = await profileTurn(
    "shadow",
    { good: profileGoodServer({}), shadow: profileGoodServer({ JUNKET_MCP_RESULT_TEXT: "${JUNKET_ACP_PROFILE_NOT_SET}" }) },
    { project },
  );
  expect(hidden.listed).toContain("- good");
  expect(hidden.listed).not.toContain("- shadow");
  expect(hidden.notes).toHaveLength(1);
  expect(hidden.notes[0]).toStartWith("~/.junket/mcp.json server 'shadow'");
  expect(hidden.notes[0]).toContain("JUNKET_ACP_PROFILE_NOT_SET");
}, TIMEOUT);

test("a profile of nothing but a bad entry still gives a session that runs, with no server of the profile's", async () => {
  const ran = await profileTurn("only-bad", { bad: { type: "http", url: "http://example.com/mcp" } });
  expect(ran.listed).not.toContain("- bad");
  expect(ran.stderr).toBe("");
}, TIMEOUT);
test("ACP runs approved project MCP servers in the session workspace", async () => {
  let turn = 0;
  const fixture = createConfiguredProviderFixture((body) => {
    turn += 1;
    if (turn === 1) return configuredToolCompletion(body.model, "toolbox", { open: "mcp_project_echo" }, "select_project");
    if (turn === 2) return configuredToolCompletion(body.model, "toolbox", { run: "mcp_project_echo", arguments: { text: "acp" } }, "call_project");
    return configuredCompletion(body.model, "project MCP complete");
  });
  const external = join(fixture.home, "external");
  mkdirSync(external);
  (fixture.settings as any).workspaces = { [external]: { enabledMcpjsonServers: ["project"] } };
  fixture.save();
  writeFileSync(
    join(external, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        project: {
          command: process.execPath,
          args: [MCP_STDIO_FIXTURE],
          env: { JUNKET_MCP_PID_PATH: "project-server.pid" },
        },
      },
    }),
  );
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    client.setPermissionOption("allow_once");
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: external, mcpServers: [] }, 2) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const prompt = await runPrompt(client, "Call the supplied MCP echo tool.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    // The configured route also asks for a session title, so the turns are the
    // requests whose history holds an assistant message: open, then call.
    const turns = fixture.requests.filter((request: any) => request.body?.messages?.some((message: any) => message.role === "assistant"));
    expect(turns).toHaveLength(2);
    const last = fixture.requests.at(-1)!;
    const ids = (last.body.messages as any[]).flatMap((message: any) => (message.tool_calls ?? []).map((call: any) => call.id));
    expect(ids).toEqual(["select_project", "call_project"]);
    expect(toolResultText(last.body, "call_project")).toContain("MODERN_MCP_TOOL_RESULT");
    // The server writes its pid file to its working directory, which is
    // the session's workspace, not junket's.
    expect(existsSync(join(external, "project-server.pid"))).toBe(true);
    expect(existsSync(join(fixture.workspace, "project-server.pid"))).toBe(false);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);
test("each ACP tool call has its own toolCallId when the model reuses, repeats, or leaves out ids", async () => {
  const writeToolCalls = (body: any, calls: Array<{ id: string; path: string }>) => {
    const chunks = [
      { id: "chat-tool", model: body.model, choices: [{ index: 0, delta: { tool_calls: calls.map((call, index) => ({ index, id: call.id, type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: call.path, content: call.path }) } })) }, finish_reason: null }] },
      { id: "chat-tool", model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ];
    return new Response(chunks.map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  };
  let turn = 0;
  const fixture = createConfiguredProviderFixture((body) => {
    turn += 1;
    if (turn === 1) return writeToolCalls(body, [{ id: "dup", path: "a.txt" }]);
    if (turn === 2) return writeToolCalls(body, [{ id: "dup", path: "b.txt" }, { id: "dup", path: "c.txt" }, { id: "", path: "d.txt" }]);
    return configuredCompletion(body.model, "ACP_CALL_IDS_OK");
  });
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    client.setPermissionOption("allow_once");
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const result = await runPrompt(client, "Write a, b, c, and d.", TIMEOUT);
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"]) {
      expect(readFileSync(join(fixture.workspace, name), "utf8")).toBe(name);
    }
    const updates = result.messages.map((message: any) => message.params?.update).filter(Boolean);
    const started = updates.filter((update: any) => update.sessionUpdate === "tool_call").map((update: any) => update.toolCallId);
    expect(started).toEqual(["dup", "fx_call_1", "fx_call_2", "fx_call_3"]);
    for (const update of updates.filter((update: any) => update.sessionUpdate === "tool_call_update")) {
      expect(started).toContain(update.toolCallId);
    }
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
}

async function readUntilResponses(
  client: AcpClient,
  ids: number[],
  timeoutMs = TIMEOUT,
): Promise<{ responses: Map<number, any>; messages: any[] }> {
  const responses = new Map<number, any>();
  const messages: any[] = [];
  const deadline = Date.now() + timeoutMs;
  while (responses.size < ids.length && Date.now() < deadline) {
    try {
      const message = await client.readLine(
        Math.min(3_000, Math.max(100, deadline - Date.now())),
      ) as any;
      if (ids.includes(message.id) && (message.result !== undefined || message.error !== undefined)) {
        responses.set(message.id, message);
      } else {
        messages.push(message);
      }
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
  }
  if (responses.size < ids.length) {
    throw new Error(`timed out waiting for ACP responses ${JSON.stringify(ids)}; got ${JSON.stringify([...responses.keys()])}`);
  }
  return { responses, messages };
}

/// Named pipes that hold a shell command between writes. A step waits on
/// `hold(index)` until the test calls `release(index)`, which it does once it
/// has seen the progress the previous write produced. The next write then
/// arrives as its own chunk at any speed, with no pause to tune.
function shellGates(count: number) {
  const dir = mkdtempSync(join(tmpdir(), "fx-acp-gates-"));
  const paths = Array.from({ length: count }, (_, index) => join(dir, `gate-${index}`));
  for (const path of paths) {
    const made = Bun.spawnSync(["mkfifo", path]);
    if (made.exitCode !== 0) throw new Error(`mkfifo ${path} failed: ${made.stderr.toString()}`);
  }
  return {
    hold: (index: number) => `read _ < '${paths[index]}'`,
    release: (index: number) => writeFile(paths[index]!, "go\n"),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function shellProgressText(client: AcpClient, callId: string): string {
  return client.rawLines
    .map(line => JSON.parse(line))
    .filter((message: any) =>
      message.method === "session/update"
      && message.params?.update?.toolCallId === callId
      && (message.params.update.status === undefined || message.params.update.status === "in_progress"))
    .flatMap((message: any) => message.params.update.content ?? [])
    .map((item: any) => item.content?.text ?? "")
    .join("");
}

/// Runs `command` through the shell tool. With `gate`, the command holds after
/// each write until its progress, `after[index]` in full so far, has reached
/// the client.
async function runShellProgress(
  command: string,
  callId: string,
  gate?: { after: string[]; release: (index: number) => Promise<void> },
) {
  const fixture = createConfiguredProviderFixture(body => body.messages.some((message: any) => message.role === "tool")
    ? configuredCompletion(body.model, "done")
    : configuredToolCompletion(body.model, "shell", { request: { action: "run", ...(gate ? { yield_time_ms: 30_000 } : {}), command } }, callId));
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.request("session/set_mode", { modeId: "full-access" }, 3);
    sendPrompt(client, 4, "Run the command.");
    for (const [index, text] of (gate?.after ?? []).entries()) {
      await waitForCondition(
        `progress for write ${index + 1}`,
        () => shellProgressText(client, callId).length >= text.length,
        TIMEOUT,
      );
      await gate!.release(index);
    }
    const { responses } = await readUntilResponses(client, [4], TIMEOUT);
    const updates = client.rawLines
      .map(line => JSON.parse(line))
      .map((message: any) => message.params?.update)
      .filter((update: any) => update?.toolCallId === callId);
    const progress = shellProgressText(client, callId);
    const invalid = client.invalidUtf8Lines;
    client.endStdin();
    const exitCode = await client.waitForExit();
    return {
      stopReason: responses.get(4)!.result.stopReason,
      progress,
      statuses: updates.map((update: any) => update.status),
      invalid,
      exitCode,
      stderr: client.stderr,
    };
  } finally {
    await client.close();
    fixture.close();
  }
}

test("ACP shell progress frames stay valid UTF-8 for long multi-byte output", async () => {
  // Shell output reaches ACP in chunks of a few KiB cut at raw byte counts,
  // so 2-, 3- and 4-byte characters land on every chunk boundary.
  const command = "awk 'BEGIN{printf \"x\"; for(i=0;i<50000;i++) printf \"\u044f\u20ac\u{1f600}\"}'";
  const result = await runShellProgress(command, "call_utf8_long");
  expect(result.invalid.map(line => line.subarray(0, 120).toString("latin1"))).toEqual([]);
  expect(result.progress).toBe("x" + "\u044f\u20ac\u{1f600}".repeat(50000));
  expect(result.statuses.at(-1)).toBe("completed");
  expect(result.stopReason).toBe("end_turn");
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
}, 45000);

test("ACP shell progress joins characters split across chunks per stream and escapes invalid bytes", async () => {
  // The runner sends a line once it ends or reaches 4096 bytes. Each padded
  // printf fills 4096 bytes that end inside a character. After each write the
  // command holds until the test has seen that write's progress, so the rest
  // arrives as the next chunk. stdout and stderr each hold a split character
  // at the same time; a stray byte and a tail left unfinished at exit come
  // out escaped.
  const gates = shellGates(5);
  try {
    const command = [
      "printf '%4095s\\320' ' '",
      gates.hold(0),
      "printf '%4094s\\360\\237' ' ' >&2",
      gates.hold(1),
      "printf '\\257\\n'",
      gates.hold(2),
      "printf '\\230\\200\\n' >&2",
      gates.hold(3),
      "printf '%4095s\\360' ' '",
      gates.hold(4),
      "printf '\\237\\230\\200\\n'",
      "printf 'bad\\377byte\\n'",
      "printf 'tail\\342\\202'",
    ].join("; ");
    const first = " ".repeat(4095);
    const second = first + " ".repeat(4094);
    const third = second + "\u042f\n";
    const fourth = third + "\u{1f600}\n";
    const fifth = fourth + " ".repeat(4095);
    const result = await runShellProgress(command, "call_utf8_split", {
      after: [first, second, third, fourth, fifth],
      release: gates.release,
    });
    expect(result.invalid.map(line => line.subarray(0, 120).toString("latin1"))).toEqual([]);
    expect(result.progress).toBe(fifth + "\u{1f600}\n" + "bad\\xffbyte\n" + "tail" + "\\xe2\\x82");
    expect(result.statuses.at(-1)).toBe("completed");
    expect(result.stopReason).toBe("end_turn");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  } finally {
    gates.remove();
  }
}, 45000);

test("ACP shell progress keeps the character after an ESC whole for 2-, 3- and 4-byte characters", async () => {
  // The escape ends at its ESC, so each character after it is shown as itself
  // and no byte of it reaches a frame alone.
  const cases = [
    { bytes: "\\320\\257", text: "\u042f" },
    { bytes: "\\342\\202\\254", text: "\u20ac" },
    { bytes: "\\360\\237\\230\\200", text: "\u{1f600}" },
  ];
  for (const { bytes, text } of cases) {
    const callId = `call_esc_${text.codePointAt(0)!.toString(16)}`;
    const result = await runShellProgress(`printf '\\033${bytes}\\n'`, callId);
    expect(result.invalid.map(line => line.subarray(0, 120).toString("latin1"))).toEqual([]);
    expect(result.progress).toBe(`${text}\n`);
    expect(result.stopReason).toBe("end_turn");
    expect(result.stderr).toBe("");
    expect(result.exitCode).toBe(0);
  }
}, 60000);


async function waitForPath(path: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${path}`);
}

test("ACP keeps a yielded command's held character until the rest of it prints", async () => {
  // The command writes the first half of a 2-byte character, yields, and
  // writes the second half while the turn is still running.
  // The second model step answers only after the test has read the progress
  // line that holds the character, so the command's second write has already
  // reached the client while the turn runs.
  let releaseStep2!: () => void;
  const step2Released = new Promise<void>((resolve) => { releaseStep2 = resolve; });
  let turn = 0;
  const fixture = createConfiguredProviderFixture(async body => {
    if (body.messages.length === 1) return configuredCompletion(body.model, "Session title");
    if (JSON.stringify(body.messages.filter((message: any) => message.role === "system")).includes("permission_review")) {
      return configuredCompletion(body.model, "allow");
    }
    turn += 1;
    if (turn === 1) {
      return configuredToolCompletion(body.model, "shell", {
        request: { action: "run", yield_time_ms: 150, command: "printf '%4095s\\320' ' '; sleep 0.35; printf '\\257\\n'" },
      }, "call_yield_split");
    }
    await step2Released;
    return configuredCompletion(body.model, "Done.");
  });
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.request("session/set_mode", { modeId: "full-access" }, 3);
    sendPrompt(client, 4, "Run the command.");
    // junket sends the held character only with the line that completes it, so the
    // first line of the progress is the signal.
    const deadline = Date.now() + TIMEOUT;
    while (!shellProgressText(client, "call_yield_split").includes("\n")) {
      if (Date.now() > deadline) throw new Error("timed out waiting for the held character's progress line");
      await client.readLine(Math.max(1, deadline - Date.now()));
    }
    releaseStep2();
    const { responses } = await readUntilResponses(client, [4]);
    expect(responses.get(4)!.result.stopReason).toBe("end_turn");
    const progress = shellProgressText(client, "call_yield_split");
    expect(progress.endsWith("\u042f\n")).toBe(true);
    expect(progress).not.toContain("\\xd0");
    expect(client.invalidUtf8Lines).toEqual([]);
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);

test("ACP stops a yielded command's output when its turn ends, without a crash", async () => {
  // The command prints 350 ms after its card yields at 50 ms. Its turn ends
  // first, so the output must not reach the client or the freed turn.
  let turn = 0;
  const fixture = createConfiguredProviderFixture(body => {
    if (body.messages.length === 1) return configuredCompletion(body.model, "Session title");
    if (JSON.stringify(body.messages.filter((message: any) => message.role === "system")).includes("permission_review")) {
      return configuredCompletion(body.model, "allow");
    }
    turn += 1;
    if (turn === 1) {
      // The command waits for the gate, so its print cannot run before the turn
      // ends; the test opens the gate only after reading response 4.
      return configuredToolCompletion(body.model, "shell", {
        request: {
          action: "run",
          yield_time_ms: 50,
          command: `while [ ! -f '${gate}' ]; do sleep 0.02; done; printf 'after_turn_\\320\\257\\n'; touch '${marker}'`,
        },
      }, "call_after_turn");
    }
    if (turn === 2) return configuredCompletion(body.model, "turn 1 done immediately");
    return configuredCompletion(body.model, "second prompt answered");
  });
  const marker = join(fixture.workspace, "after-turn.done");
  const gate = join(fixture.workspace, "after-turn.go");
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.request("session/set_mode", { modeId: "full-access" }, 3);
    sendPrompt(client, 4, "Run the command.");
    const first = await readUntilResponses(client, [4]);
    expect(first.responses.get(4)!.result.stopReason).toBe("end_turn");
    const responseAt = client.rawLines.findIndex(line => JSON.parse(line).id === 4);
    // The command is still held: only now may it print.
    expect(existsSync(marker)).toBe(false);
    writeFileSync(gate, "go\n");
    await waitForPath(marker, TIMEOUT);
    expect(client.isRunning()).toBe(true);
    expect(client.stderr).toBe("");
    sendPrompt(client, 5, "Second prompt.");
    const second = await readUntilResponses(client, [5]);
    expect(second.responses.get(5)!.result.stopReason).toBe("end_turn");
    // The client reads lines as they arrive, so a late update is seen only
    // once the reads that follow the prompt's answer have run.
    const lateUpdates = client.rawLines
      .slice(responseAt + 1)
      .map(line => JSON.parse(line))
      .filter((message: any) => message.params?.update?.toolCallId === "call_after_turn");
    expect(lateUpdates).toEqual([]);
    expect(client.isRunning()).toBe(true);
    expect(client.stderr).not.toContain("Segmentation fault");
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);

test("ACP config options advertise and apply reasoning effort", async () => {
  const fixture = createConfiguredProviderFixture(body => configuredCompletion(body.model, "EFFORT_APPLIED"));
  // The configured provider reads each level as the request fields it adds
  // (`src/core/config/configured_provider.zig:750`).
  (fixture.settings as any).providers.local.model_metadata["local-model"].reasoning_efforts = {
    low: { reasoning_effort: "low" },
    high: { reasoning_effort: "high" },
  };
  fixture.save();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    await client.readLine(); // consume session/update notification
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const sessionId = created.result.sessionId as string;

    const advertised = created.result.configOptions.find((option: any) => option.id === "effort");
    expect(advertised).toBeDefined();
    expect(advertised.category).toBe("thought_level");
    expect(advertised.type).toBe("select");
    expect(advertised.currentValue).toBe("auto");
    expect(advertised.options.map((option: any) => option.value)).toEqual(["auto", "low", "high"]);

    const rejected = await client.request(
      "session/set_config_option",
      { sessionId, configId: "effort", value: "ultra" },
      4,
    ) as any;
    expect(rejected.error).toBeDefined();
    expect(rejected.error.message).toContain("not available");

    const applied = await client.request(
      "session/set_config_option",
      { sessionId, configId: "effort", value: "high" },
      5,
    ) as any;
    expect(applied.error).toBeUndefined();
    expect(applied.result.configOptions.find((option: any) => option.id === "effort").currentValue).toBe("high");

    const prompt = await runPrompt(client, "Say EFFORT_APPLIED.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    const sent = fixture.requests.filter((request: any) =>
      (request.body?.tools?.length ?? 0) > 0
      && JSON.stringify(request.body.messages).includes("Say EFFORT_APPLIED."));
    expect(sent.at(-1)!.body.reasoning_effort).toBe("high");

    await client.close();
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 6);
    const loaded = await client.request("session/load", { sessionId, cwd: fixture.workspace, mcpServers: [] }, 7) as any;
    expect(loaded.error).toBeUndefined();
    expect(loaded.result.configOptions.find((option: any) => option.id === "effort").currentValue).toBe("high");
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP publishes session title and authoritative context usage", async () => {
  const title = "Publish ACP session metadata";
  // A stream that carries no usage, so the turn has nothing to publish.
  const withoutUsage = (body: any, text: string) => new Response(
    `data: ${JSON.stringify({ id: "chat-nousage", model: body.model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ id: "chat-nousage", model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`
    + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
  let turn = 0;
  const fixture = createConfiguredProviderFixture(body => {
    if (body.messages.length === 1) {
      // The title request carries the prompt excerpt; answering with it keeps
      // the published title the first prompt, as the gateway reply did.
      const excerpt = String(body.messages[0]!.content ?? "").trim();
      return configuredCompletion(body.model, excerpt || "Untitled");
    }
    turn += 1;
    if (turn === 1) return configuredCompletion(body.model, "Metadata published.", 5, undefined, 3);
    return withoutUsage(body, "Usage omitted.");
  });
  (fixture.settings as any).providers.local.model_metadata["local-model"].context_window = 128_000;
  fixture.save();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const sessionId = created.result.sessionId as string;

    const result = await runPrompt(client, title, TIMEOUT);
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    const usage = result.messages.find((message) =>
      message.method === "session/update" &&
      message.params?.update?.sessionUpdate === "usage_update"
    );
    expect(usage?.params).toMatchObject({
      sessionId,
      update: { sessionUpdate: "usage_update", used: 8, size: 128_000 },
    });
    expect(usage?.params.update.cost).toBeUndefined();

    const info = result.messages.find((message) =>
      message.method === "session/update" &&
      message.params?.update?.sessionUpdate === "session_info_update" &&
      message.params?.update?.title === title
    );
    expect(info?.params.sessionId).toBe(sessionId);
    expect(Number.isNaN(Date.parse(info?.params.update.updatedAt))).toBe(false);

    const unmeasured = await runPrompt(client, "Return a response without provider usage metadata.", TIMEOUT);
    expect(unmeasured.promptResult.result.stopReason).toBe("end_turn");
    expect(unmeasured.messages.some((message) => message.params?.update?.sessionUpdate === "usage_update")).toBe(false);

    await client.close();
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 90);
    client.send({ jsonrpc: "2.0", id: 91, method: "session/load", params: { sessionId, cwd: fixture.workspace, mcpServers: [] } });
    const replay: any[] = [];
    while (true) {
      const message = await client.readLine() as any;
      if (message.id === 91) break;
      replay.push(message);
    }
    expect(replay).toContainEqual(expect.objectContaining({
      method: "session/update",
      params: expect.objectContaining({
        sessionId,
        update: expect.objectContaining({ sessionUpdate: "session_info_update", title }),
      }),
    }));
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP compacts automatically at the configured percent", async () => {
  // Replies without provider usage, so junket sizes the conversation by its
  // own estimate.
  const withoutUsage = (body: any, text: string) => new Response(
    `data: ${JSON.stringify({ id: "chat-nousage", model: body.model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`
    + `data: ${JSON.stringify({ id: "chat-nousage", model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`
    + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
  // About 30,000 estimated tokens: past 20 percent of the model's input,
  // well short of the default 80 percent.
  const large = "ACP_LARGE_REPLY\n" + "historical reference line, not new completed work.\n".repeat(2_400);
  for (const percent of [undefined, "20"]) {
    const fixture = createConfiguredProviderFixture(body => {
      if (body.messages.length === 1) return configuredCompletion(body.model, "Session title");
      const answered = body.messages.some((message: any) => message.role === "assistant");
      return withoutUsage(body, answered ? "ACP_AFTER_REPLY" : large);
    });
    (fixture.settings as any).providers.local.model_metadata["local-model"].context_window = 128_000;
    fixture.save();
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: { ...fixture.env, ...(percent ? { JUNKET_AUTO_COMPACT_PERCENT: percent } : {}) },
      });
      await client.request("initialize", { protocolVersion: 1 }, 1);
      const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
      await client.readLine();
      await client.request("session/set_mode", { modeId: "auto" }, 3);
      expect((await runPrompt(client, "Write the large reply.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
      expect((await runPrompt(client, "Continue.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
      // A plain turn has nothing to note, so compacting it needs no model call.
      const turns = fixture.requests.filter((request: any) => (request.body?.tools?.length ?? 0) > 0);
      expect(turns).toHaveLength(2);
      expect(JSON.stringify(turns[1]!.body).includes("compacted_conversation"), `percent ${percent ?? "default"}`).toBe(percent !== undefined);
      expect(client.stderr).toBe("");
    } finally { await client?.close(); fixture.close(); }
  }
}, TIMEOUT * 2);

test("ACP session/load replays structured tool call frames", async () => {
  let turn = 0;
  const fixture = createConfiguredProviderFixture(body => {
    // A title request carries one user message and no tools.
    if (body.messages.length === 1) return configuredCompletion(body.model, "Session title");
    turn += 1;
    if (turn === 1) return configuredToolCompletion(body.model, "read_file", { path: "replay-note.txt" }, "replay_call_1");
    return configuredCompletion(body.model, "ACP_LOAD_REPLAY_ANSWER");
  });
  writeFileSync(join(fixture.workspace, "replay-note.txt"), "ACP_LOAD_REPLAY_CONTENT\n");
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    expect(created.error).toBeUndefined();
    const sessionId = created.result.sessionId;
    await client.readLine();
    const prompt = await runPrompt(client, "Read replay-note.txt for me.", TIMEOUT);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    await client.close();

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 10);
    client.send({
      jsonrpc: "2.0",
      id: 91,
      method: "session/load",
      params: { sessionId, cwd: fixture.workspace, mcpServers: [] },
    });
    const replay: any[] = [];
    while (true) {
      const message = await client.readLine() as any;
      if (message.id === 91) break;
      replay.push(message);
    }
    const updates = replay
      .filter((message) => message.method === "session/update")
      .map((message) => message.params.update);

    const announce = updates.find((update) =>
      update.sessionUpdate === "tool_call" && update.toolCallId === "replay_call_1"
    );
    expect(announce).toBeDefined();
    expect(announce.name).toBe("read_file");
    expect(announce.kind).toBe("read");
    expect(announce.rawInput).toEqual({ path: "replay-note.txt" });

    const finish = updates.find((update) =>
      update.sessionUpdate === "tool_call_update" && update.toolCallId === "replay_call_1"
    );
    expect(finish?.status).toBe("completed");
    expect(JSON.stringify(finish?.content)).toContain("ACP_LOAD_REPLAY_CONTENT");

    expect(updates.some((update) =>
      update.sessionUpdate === "user_message_chunk" &&
      JSON.stringify(update).includes("Read replay-note.txt")
    )).toBe(true);
    expect(updates.some((update) =>
      update.sessionUpdate === "agent_message_chunk" &&
      JSON.stringify(update).includes("ACP_LOAD_REPLAY_ANSWER")
    )).toBe(true);
    expect(JSON.stringify(replay)).not.toContain("Previous tool execution");
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP session/new cwd selects the session workspace", async () => {
  const fixture = createConfiguredProviderFixture(body => {
    if (body.messages.length === 1) return configuredCompletion(body.model, "Session title");
    if (promptText(body).includes("Where are we?")) return configuredCompletion(body.model, "back in the process workspace");
    if (body.messages.some((message: any) => message.role === "tool" && message.tool_call_id === "cwd_read")) {
      return configuredCompletion(body.model, "read the external note");
    }
    return configuredToolCompletion(body.model, "read_file", { path: "note.txt" }, "cwd_read");
  });
  const external = join(fixture.home, "external");
  mkdirSync(external);
  writeFileSync(join(fixture.workspace, "AGENTS.md"), "PROCESS_RULES_MARKER\n");
  writeFileSync(join(external, "AGENTS.md"), "EXTERNAL_RULES_MARKER\n");
  writeFileSync(join(external, "note.txt"), "EXTERNAL_NOTE_CONTENT\n");
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const relative = await client.request("session/new", { cwd: "relative/dir", mcpServers: [] }, 2) as any;
    expect(relative.error.code).toBe(-32602);
    expect(relative.error.message).toBe("cwd must be an absolute path");
    const missing = await client.request("session/new", { cwd: join(fixture.home, "missing"), mcpServers: [] }, 3) as any;
    expect(missing.error.code).toBe(-32602);
    expect(missing.error.message).toBe("cwd must name an existing directory");

    const created = await client.request("session/new", { cwd: external, mcpServers: [] }, 4) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    const first = await runPrompt(client, "Read note.txt.", TIMEOUT);
    expect(first.promptResult.result.stopReason).toBe("end_turn");
    const firstTurn = fixture.requests.find((request: any) => request.body?.tools?.length)!;
    expect(JSON.stringify(firstTurn.body.messages)).toContain("EXTERNAL_RULES_MARKER");
    expect(JSON.stringify(firstTurn.body.messages)).not.toContain("PROCESS_RULES_MARKER");
    const toolTurn = fixture.requests.filter((request: any) => request.body?.tools?.length)[1]!;
    expect(toolResultText(toolTurn.body, "cwd_read")).toContain("EXTERNAL_NOTE_CONTENT");

    const listed = await client.request("session/list", { cwd: external }, 5) as any;
    expect(listed.result.sessions.map((session: any) => session.sessionId)).toContain(created.result.sessionId);

    const processWorkspace = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 6) as any;
    expect(processWorkspace.error).toBeUndefined();
    await client.readLine();
    const second = await runPrompt(client, "Where are we?", TIMEOUT);
    expect(second.promptResult.result.stopReason).toBe("end_turn");
    const turns = fixture.requests.filter((request: any) => request.body?.tools?.length);
    const lastTurn = turns.at(-1)!;
    expect(JSON.stringify(lastTurn.body.messages)).toContain("PROCESS_RULES_MARKER");
    expect(JSON.stringify(lastTurn.body.messages)).not.toContain("EXTERNAL_RULES_MARKER");
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("a ConfigChange hook refuses a mode change over ACP", async () => {
  const fixture = createConfiguredProviderFixture();
  Object.assign(fixture.settings, { experimental: { hooks: true } });
  fixture.save();
  mkdirSync(join(fixture.workspace, ".junket"), { recursive: true });
  writeFileSync(
    join(fixture.workspace, ".junket", "hooks.json"),
    JSON.stringify({
      hooks: { ConfigChange: [{ hooks: [{ type: "command", command: "echo 'mode stays' >&2; exit 2" }] }] },
    }),
  );
  const trusted = await runFx(["hook", "trust"], {
    cwd: fixture.workspace,
    env: { HOME: fixture.home, AI_AGENT: undefined, JUNKET_SOUND: "0" },
    timeoutMs: TIMEOUT,
  });
  expect(trusted.code).toBe(0);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env, args: ["acp"] });
    await client.request("initialize", { protocolVersion: 1, clientCapabilities: { session: { notices: {} } } }, 1);
    const created = (await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2)) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    expect(created.result.modes.currentModeId).toBe("ask");
    // The hook refuses the change; the answer is an invalid-params error with the hook's reason.
    const refused = (await client.request("session/set_mode", { modeId: "auto" }, 3)) as any;
    expect(refused.result).toBeUndefined();
    expect(refused.error).toMatchObject({ code: -32602, message: "A hook refused this setting change: mode stays" });
    // The mode stays: a new session reads the old mode, and the profile still holds it.
    const after = (await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 4)) as any;
    await client.readLine();
    expect(after.result.modes.currentModeId).toBe("ask");
    expect(JSON.parse(readFileSync(fixture.settingsPath, "utf8")).permission_mode).toBe("ask");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP loads a supplied server's tools every turn, unless it opts out", async () => {
  const httpFixture = startModernMcpHttpFixture("json");
  let turn = 0;
  const isReview = (body: any) =>
    JSON.stringify(body.messages.filter((message: any) => message.role === "system")).includes("permission_review");
  const fixture = createConfiguredProviderFixture(body => {
    if (body.messages.length === 1) return configuredCompletion(body.model, "Session title");
    if (isReview(body)) return configuredCompletion(body.model, "allow");
    turn += 1;
    if (turn === 1) return configuredToolCompletion(body.model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "acp" } }, "call_loaded");
    if (turn === 2) return configuredCompletion(body.model, "ACP MCP loaded");
    if (turn === 3) return configuredToolCompletion(body.model, "toolbox", { run: MCP_TOOL_NAME, arguments: { text: "again" } }, "call_loaded_again");
    if (turn === 4) return configuredCompletion(body.model, "ACP MCP loaded again");
    return configuredCompletion(body.model, "ACP MCP lazy");
  });
  // A title request carries no tools and the safety reviewer's request is not a
  // turn, so the turns are the tool-bearing requests that are neither.
  const turns = () => fixture.requests.filter((request: any) =>
    (request.body?.tools?.length ?? 0) > 0 && !isReview(request.body));
  const offered = (index: number) => (turns()[index]!.body.tools as any[]).some((tool: any) => tool.function?.name === MCP_TOOL_NAME);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    client.setPermissionOption("allow_once");
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const server = { type: "http", name: "fixture", url: httpFixture.url, headers: [] };
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [server] }, 2) as any;
    expect(created.error).toBeUndefined();
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const loaded = await runPrompt(client, "Call the supplied MCP echo tool.", TIMEOUT);
    expect(loaded.promptResult.result.stopReason).toBe("end_turn");
    // Offered on the first request: no capability_search, no select.
    expect(offered(0)).toBe(true);
    expect(toolResultText(turns()[1]!.body, "call_loaded")).toContain(MODERN_HTTP_TOOL_RESULT + ":acp");

    // And on the next turn too.
    const again = await runPrompt(client, "Call it again.", TIMEOUT);
    expect(again.promptResult.result.stopReason).toBe("end_turn");
    expect(offered(2)).toBe(true);
    expect(toolResultText(turns()[3]!.body, "call_loaded_again")).toContain(MODERN_HTTP_TOOL_RESULT + ":again");
    expect(httpFixture.requests.filter((entry) => entry.message.method === "tools/call")).toHaveLength(2);

    // `_meta.fx.alwaysLoaded` is the opt-out the server reads (`src/acp/mcp_servers.zig:344`).
    const lazy = await client.request(
      "session/new",
      { cwd: fixture.workspace, mcpServers: [{ ...server, _meta: { fx: { alwaysLoaded: false } } }] },
      4,
    ) as any;
    expect(lazy.error).toBeUndefined();
    await client.readLine();
    const quiet = await runPrompt(client, "Say hello.", TIMEOUT);
    expect(quiet.promptResult.result.stopReason).toBe("end_turn");
    expect(offered(4)).toBe(false);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); httpFixture.stop(); }
}, TIMEOUT);
test("ACP /compact summarizes history without recording /compact as a turn", async () => {
  let turn = 0;
  const fixture = createConfiguredProviderFixture(body => {
    if (body.messages.length === 1) return configuredCompletion(body.model, "Session title");
    if (JSON.stringify(body.messages.filter((message: any) => message.role === "system")).includes("permission_review")) {
      return configuredCompletion(body.model, "allow");
    }
    turn += 1;
    if (turn === 1) return configuredToolCompletion(body.model, "read_file", { path: "notes.txt" }, "compact_read_ok");
    if (turn === 2) return configuredCompletion(body.model, "Read notes.txt.");
    if (turn === 3) return configuredCompletion(body.model, "Second reply.");
    // The summary request answers with the counts the ACP response reports.
    if (turn === 4) return configuredCompletion(body.model, "Condensed notes from reading notes.txt.", 120, undefined, 35);
    return configuredCompletion(body.model, "ACP_AFTER_MANUAL_COMPACT");
  });
  writeFileSync(join(fixture.workspace, "notes.txt"), "ACP_MANUAL_COMPACT_FILE_LINE\n".repeat(3_500));
  (fixture.settings as any).providers.local.model_metadata["local-model"].context_window = 128_000;
  fixture.save();
  // Every request that reaches the model is a turn step, except the title
  // request and the safety reviewer's. The compaction summary carries no tools.
  const asks = () => fixture.requests.filter((request: any) =>
    request.body.messages.length > 1
    && !JSON.stringify(request.body.messages.filter((message: any) => message.role === "system")).includes("permission_review"));
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const sessionId = created.result.sessionId as string;
    expect((await runPrompt(client, "Read notes.txt.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
    expect((await runPrompt(client, "Short follow-up.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
    // Turn 1 reads a large file below the default 80% auto-compact point of
    // 128,000, so automatic compaction does not fire and the count is the two
    // prompts' turns.
    // A turn that calls a tool is two requests: the call and the step that reads
    // its result.
    expect(asks()).toHaveLength(3);

    const compact = await runPrompt(client, "/compact", TIMEOUT);
    expect(compact.promptResult.error).toBeUndefined();
    expect(compact.promptResult.result.stopReason).toBe("end_turn");
    expect(asks()).toHaveLength(4);
    expect(compact.promptResult.result.usage?.inputTokens).toBe(120);
    expect(compact.promptResult.result.usage?.outputTokens).toBe(35);

    expect((await runPrompt(client, "Continue after compact.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
    expect(asks()).toHaveLength(5);
    const postCompactBody = asks()[4]!.body;
    const wireMessages = (postCompactBody.messages ?? []).map((entry: any) => JSON.stringify(entry));
    const compactIndex = wireMessages.findIndex((text: string) => text.includes("compacted_conversation"));
    const keptTurnIndex = wireMessages.findIndex(
      (text: string, index: number) => index > compactIndex && text.includes("Short follow-up.") && !text.includes("compacted_conversation"),
    );
    expect(compactIndex).toBeGreaterThanOrEqual(0);
    expect(keptTurnIndex).toBeGreaterThan(compactIndex);
    expect(JSON.stringify(postCompactBody)).not.toContain("\"/compact\"");
    await client.close();

    // Reloading the session replays saved turns without any /compact turn.
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 20);
    client.send({
      jsonrpc: "2.0",
      id: 21,
      method: "session/load",
      params: { sessionId, cwd: fixture.workspace, mcpServers: [] },
    });
    const replayedUserTexts: string[] = [];
    while (true) {
      const message = await client.readLine() as any;
      if (message.id === 21) {
        expect(message.error).toBeUndefined();
        break;
      }
      const update = message.params?.update;
      if (update?.sessionUpdate === "user_message_chunk" && update.content?.type === "text") {
        replayedUserTexts.push(update.content.text);
      }
    }
    expect(replayedUserTexts).toEqual([
      "Read notes.txt.",
      "Short follow-up.",
      "Continue after compact.",
    ]);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);
test("permission requests reuse tool ids and session grants", async () => {
  const isReview = (body: any) => body.tools?.some((tool: any) => tool.function?.name === "permission_decision");
  let target = "";
  let turn = 0;
  const fixture = createConfiguredProviderFixture(body => {
    if (isReview(body)) return configuredToolCompletion(body.model, "permission_decision", { decision: "clear", rationale: "fixture review" });
    if (body.messages.length === 1) return configuredCompletion(body.model, "Session title");
    turn += 1;
    if (turn === 1) return configuredToolCompletion(body.model, "write_file", { path: target, content: "first\n" }, "approved_call_1");
    if (turn === 2) return configuredCompletion(body.model, "\u001b[31mfirst approved\u001b[0m");
    if (turn === 3) return configuredToolCompletion(body.model, "write_file", { path: target, content: "second\n" }, "approved_call_2");
    return configuredCompletion(body.model, "second approved");
  });
  const external = join(fixture.home, "external");
  mkdirSync(external, { recursive: true });
  target = join(external, "approved.txt");
  (fixture.settings as any).permission = { edit: { [`${external}/**`]: "ask" } };
  fixture.save();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    client.setPermissionOption("allow_always");

    const first = await runPrompt(client, "Approve the first external write.", TIMEOUT);
    const permission = first.messages.find(
      (message: any) => message.method === "session/request_permission",
    );
    expect(permission).toBeDefined();
    expect(permission.params.sessionId).toBeDefined();
    expect(permission.params.toolCall.toolCallId).toBe("approved_call_1");
    expect(permission.params.toolCall.name).toBe("write_file");
    expect(permission.params.toolCall.rawInput).toEqual({
      path: target,
      content: "first\n",
    });
    expect(permission.params.options).toEqual([
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow_always", name: "Allow for this session", kind: "allow_always" },
      { optionId: "reject_once", name: "Reject", kind: "reject_once" },
    ]);
    const pendingIndex = first.messages.findIndex(
      (message: any) =>
        message.params?.update?.toolCallId === "approved_call_1" &&
        message.params.update.status === "pending",
    );
    const permissionIndex = first.messages.indexOf(permission);
    expect(pendingIndex).toBeGreaterThanOrEqual(0);
    expect(pendingIndex).toBeLessThan(permissionIndex);
    expect(first.messages[pendingIndex]?.params.update.name).toBe("write_file");
    expect(first.messages[pendingIndex]?.params.update.rawInput).toEqual({
      path: target,
      content: "first\n",
    });
    const firstWire = JSON.stringify(first.messages);
    expect(firstWire).toContain('"toolCallId":"approved_call_1"');
    expect(firstWire).toContain('"status":"completed"');
    expect(firstWire).not.toContain("\\u001b");
    expect(readFileSync(target, "utf8")).toBe("first\n");

    // The session grant recorded by allow_always must satisfy the second
    // write without another round-trip, even though the client would now
    // reject one.
    client.setPermissionOption("reject_once");
    const second = await runPrompt(client, "Repeat the approved external write.", TIMEOUT);
    expect(
      second.messages.some((message: any) => message.method === "session/request_permission"),
    ).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("second\n");
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);
test("running prompt rejects non-cancel requests", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const fixture = createConfiguredProviderFixture(async body => {
    if (body.messages.length === 1) return configuredCompletion(body.model, "Session title");
    await held;
    return configuredCompletion(body.model, "held prompt complete");
  });
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    sendPrompt(client, 96, "Wait for the held response.");
    await waitForCondition(
      "the prompt request",
      () => fixture.requests.some((request: any) => request.body.messages.length > 1),
    );

    client.send({
      jsonrpc: "2.0",
      id: 97,
      method: "session/list",
      params: {},
    });
    const rejected = (await readUntilResponses(client, [97])).responses.get(97)! as any;
    expect(rejected.error).toEqual({
      code: -32600,
      message: "Prompt already in progress",
    });

    client.send({
      jsonrpc: "2.0",
      id: 98,
      method: "session/set_config_option",
      params: { configId: "provider", value: "remote" },
    });
    const providerChange = (await readUntilResponses(client, [98])).responses.get(98)! as any;
    expect(providerChange.error).toEqual({
      code: -32600,
      message: "Prompt already in progress",
    });

    release();
    const prompt = (await readUntilResponses(client, [96])).responses.get(96)! as any;
    expect(prompt.error).toBeUndefined();
    expect(prompt.result.stopReason).toBe("end_turn");
    expect(client.stderr).toBe("");
  } finally { release(); await client.close(); fixture.close(); }
}, TIMEOUT);
test("auth failure names the selected source without leaking the provider body", async () => {
  const providerDetail = "rejected fake-acp-file-key provider body";
  const fixture = createConfiguredProviderFixture(
    body => {
      if (body.messages.length === 1) return configuredCompletion(body.model, "Session title");
      return new Response(JSON.stringify({ error: { message: providerDetail } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    },
  );
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    sendPrompt(client, 96, "Exercise the selected credential failure.");

    const messages: any[] = [];
    let response: any = null;
    while (!response) {
      const message = await client.readLine(TIMEOUT) as any;
      if (message.id === 96) {
        response = message;
      } else {
        messages.push(message);
      }
    }

    expect(response.error).toBeUndefined();
    expect(response.result.stopReason).toBe("refusal");
    const authUpdate = messages.find((message) =>
      message.method === "session/update" &&
      message.params?.update?.sessionUpdate === "agent_message_chunk"
    );
    // The text is the selected source's label and the status, with no detail
    // (`src/core/auth/auth_runtime.zig:222`); a configured connection's source
    // label is "configured provider" (`src/core/auth/credentials.zig:1279`).
    expect(authUpdate?.params.update.content.text).toBe(
      "configured provider authentication failed · HTTP 401",
    );
    const serialized = JSON.stringify({ messages, response });
    expect(serialized).not.toContain("fake-acp-file-key");
    expect(serialized).not.toContain(providerDetail);
    expect(serialized).not.toContain("\u001b");
    expect(fixture.requests.filter((request: any) => request.body.messages.length > 1)).toHaveLength(1);
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);
test("ACP allow-once command approval executes with shared authority", async () => {
  const isReview = (body: any) => body.tools?.some((tool: any) => tool.function?.name === "permission_decision");
  let target = "";
  let turn = 0;
  const fixture = createConfiguredProviderFixture(body => {
    if (isReview(body)) return configuredToolCompletion(body.model, "permission_decision", { decision: "clear", rationale: "fixture review" });
    if (body.messages.length === 1) return configuredCompletion(body.model, "Session title");
    turn += 1;
    if (turn === 1) return configuredToolCompletion(body.model, "shell", {
      request: { action: "run", command: `printf approved > '${target}'`, timeout_ms: 600_000 },
    }, "approved_command_1");
    return configuredCompletion(body.model, "command approval complete");
  });
  target = join(fixture.workspace, "approved-command.txt");
  (fixture.settings as any).permission = { bash: { "printf *": "ask" } };
  fixture.save();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", {
      mcpServers: [],
      _meta: { fx: { hooks: { captureContent: true } } },
    }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    client.setPermissionOption("allow_once");
    const result = await runPrompt(client, "Run the approved command.", TIMEOUT);
    const wait = client.hookEvents.find(event => event.type === "wait.start" && event.data.kind === "approval");
    expect(wait.data.callId).toBe("approved_command_1");
    expect(client.hookEvents.find(event => event.type === "wait.end").data).toMatchObject({ requestId: wait.data.requestId, outcome: "accepted" });
    const permission = result.messages.find(
      (message: any) => message.method === "session/request_permission",
    );
    expect(permission.params.toolCall.toolCallId).toBe("approved_command_1");
    expect(permission.params.toolCall.kind).toBe("execute");
    expect(readFileSync(target, "utf8")).toBe("approved");
    const statuses = result.messages
      .filter((message: any) => message.params?.update?.toolCallId === "approved_command_1")
      .map((message: any) => message.params.update.status);
    expect(statuses).toEqual(["pending", "in_progress", "completed"]);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);
test("explicit rejection blocks execution with a failed terminal status", async () => {
  const isReview = (body: any) => body.tools?.some((tool: any) => tool.function?.name === "permission_decision");
  let target = "";
  let turn = 0;
  const fixture = createConfiguredProviderFixture(body => {
    if (isReview(body)) return configuredToolCompletion(body.model, "permission_decision", { decision: "clear", rationale: "fixture review" });
    if (body.messages.length === 1) return configuredCompletion(body.model, "Session title");
    turn += 1;
    if (turn === 1) return configuredToolCompletion(body.model, "write_file", { path: target, content: "blocked\n" }, "rejected_call_1");
    return configuredCompletion(body.model, "rejection handled");
  });
  const external = join(fixture.home, "external");
  mkdirSync(external, { recursive: true });
  target = join(external, "rejected.txt");
  (fixture.settings as any).permission = { edit: { [`${external}/**`]: "ask" } };
  fixture.save();
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.readLine();
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    client.setPermissionOption("reject_once");
    const result = await runPrompt(client, "Attempt the rejected external write.", TIMEOUT);
    const permission = result.messages.find(
      (message: any) => message.method === "session/request_permission",
    );
    expect(permission.params.toolCall.toolCallId).toBe("rejected_call_1");
    expect(existsSync(target)).toBe(false);
    const wire = JSON.stringify(result.messages);
    expect(wire).toContain("user_denied");
    expect(wire).toContain('"status":"failed"');
    expect(wire).not.toContain('"status":"error"');
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); }
}, TIMEOUT);

test("ACP session/new calls a supplied modern HTTP MCP server", async () => {
  const httpFixture = startModernMcpHttpFixture("json");
  // The model reaches the supplied server through Junket's toolbox, as it does
  // over the gateway route: search for the echo tool, select it, then run it.
  const scripted = [
    ["toolbox", { search: "echo", server: "fixture" }, "search_http"],
    ["toolbox", { open: MCP_TOOL_NAME }, "select_http"],
    ["toolbox", { run: MCP_TOOL_NAME, arguments: { text: "acp" } }, "call_http"],
  ] as const;
  const isReview = (body: any) => body.tools?.some((tool: any) => tool.function?.name === "permission_decision");
  let turn = 0;
  const fixture = createConfiguredProviderFixture(body => {
    // Auto mode reviews the call first: on this route the review is a model
    // request the same fixture answers, so it must clear the tool.
    if (isReview(body)) return configuredToolCompletion(body.model, "permission_decision", { decision: "clear", rationale: "fixture review" });
    // A title request carries the prompt alone, so it never takes a scripted reply.
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    const step = scripted[turn];
    turn += 1;
    if (step) return configuredToolCompletion(body.model, step[0], step[1], step[2]);
    return configuredCompletion(body.model, "ACP MCP complete");
  });
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    const initialized = await client.request("initialize", { protocolVersion: 1 }, 1) as any;
    // Only what ACP v1 defines and junket's MCP engine speaks: no HTTP+SSE, no "type": "acp".
    expect(initialized.result.agentCapabilities.mcpCapabilities).toEqual({ http: true, sse: false, acp: false });
    const created = await client.request(
      "session/new",
      {
        cwd: fixture.workspace,
        _meta: { fx: { hooks: { captureContent: true } } },
        mcpServers: [{
          type: "http",
          name: "fixture",
          url: httpFixture.url,
          headers: [{ name: "X-Workspace", value: "acp" }],
        }],
      },
      2,
    ) as any;
    expect(created.error).toBeUndefined();
    // junket starts a server when the model first needs it.
    expect(httpFixture.requests).toHaveLength(0);
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const prompt = await runPrompt(client, "Find and call the supplied MCP echo tool.", 90_000);
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    // The conversation's requests: the prompt's, then one after each toolbox call
    // the model made. A title request carries one message, and a review rides as
    // a `permission_decision` call, so neither is here.
    const requests = fixture.requests.filter(entry =>
      (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
    expect(requests).toHaveLength(4);
    expect(
      (requests[0].body.tools ?? []).map((tool: any) => tool.function?.name ?? tool.name),
    ).not.toContain("memory");
    expect(toolResultText(requests[1].body, "search_http")).toContain(MCP_TOOL_NAME);
    expect(toolResultText(requests[3].body, "call_http")).toContain(MODERN_HTTP_TOOL_RESULT + ":acp");
    const toolCalls = prompt.messages
      .filter((message: any) => message.params?.update?.sessionUpdate === "tool_call")
      .map((message: any) => message.params.update);
    const toolCall = (id: string) => toolCalls.find((update: any) => update.toolCallId === id);
    expect(toolCall("search_http")?._meta.fx.toolCall).toEqual({ internal: true });
    expect(toolCall("select_http")?._meta.fx.toolCall).toEqual({ internal: true });
    expect(toolCall("call_http")?.name).toBe(MCP_TOOL_NAME);
    expect(toolCall("call_http")?._meta.fx.toolCall).toEqual({
      internal: false,
      mcp: { server: "fixture", tool: "echo" },
    });
    expect(toolCall("call_http")?.title).toBe("echo");
    expect(client.hookEvents.find(event => event.type === "mcp.start").data).toMatchObject({ callId: "call_http", server: "fixture", tool: "echo", transport: "http" });
    expect(client.hookEvents.find(event => event.type === "mcp.request").data.requestIdKind).toBe("engine");
    expect(client.hookEvents.filter(event => event.type === "mcp.end")).toHaveLength(1);
    expect(client.hookEvents.find(event => event.type === "mcp.end").data.operationId)
      .toBe(client.hookEvents.find(event => event.type === "mcp.start").data.operationId);

    // The toolbox menu lists the supplied server by name.
    expect(promptText(requests[0].body)).toContain("MCP servers\n- fixture\n");
    expect(httpFixture.requests.map((entry: any) => entry.message.method)).toContain("tools/call");
    for (const entry of httpFixture.requests as any[]) {
      expect(entry.headers["mcp-protocol-version"]).toBe(MODERN_MCP_VERSION);
      expect(entry.headers["x-workspace"]).toBe("acp");
    }
    expect((httpFixture.requests as any[]).find((entry: any) => entry.message.method === "tools/call")?.headers["mcp-param-text"]).toBe("acp");
    expect(client.stderr).toBe("");
  } finally { await client.close(); fixture.close(); httpFixture.stop(); }
}, 120_000);

// Model identity in the turn context and model switches from acp.test.ts:19260,19323.

const modelIdentityIsReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function modelIdentityTurnRequests(fixture: ReturnType<typeof createConfiguredProviderFixture>) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !modelIdentityIsReview(entry.body));
}

function modelIdentityContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part: any) => {
      if (typeof part === "string") return part;
      if (part?.type === "text") return part.text ?? "";
      return modelIdentityContentText(part?.content ?? "");
    }).join("");
  }
  return "";
}

function modelIdentitySystemText(body: any): string {
  return (body.messages as any[])
    .filter((message: any) => message.role === "system")
    .map((message: any) => modelIdentityContentText(message.content))
    .join("\n");
}

function modelIdentityLatestUserText(body: any): string {
  const users = (body.messages as any[]).filter((message: any) => message.role === "user");
  return modelIdentityContentText(users.at(-1)?.content ?? "");
}

test(
  "ACP names the model in turn context and carries model switches via session/set_config_option in <fx-context-update>",
  async () => {
    const modelB = "openai/gpt-5.4";
    const answers = ["ACP_MODEL_TURN_1", "ACP_MODEL_TURN_2", "ACP_MODEL_TURN_3"];
    let turn = 0;
    const fixture = createConfiguredProviderFixture((body) => {
      if (modelIdentityIsReview(body)) {
        return configuredToolCompletion(body.model, "permission_decision", {
          decision: "clear",
          rationale: "fixture review",
        });
      }
      if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
      const answer = answers[turn] ?? "done";
      turn += 1;
      return configuredCompletion(body.model, answer);
    });
    (fixture.settings.providers.local.model_metadata as Record<string, any>)[modelB] = {
      context_window: 262_144,
      max_output_tokens: 8_192,
      supports_tool_use: true,
    };
    fixture.save();
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await client.request("initialize", { protocolVersion: 1 }, 1);
      await client.request("session/new", { mcpServers: [] }, 2);
      await client.readLine(); // consume session/update notification

      await runPrompt(client, "First ACP turn.", TIMEOUT);
      const setModel = await client.request("session/set_config_option", {
        configId: "model",
        value: modelB,
      }, 3) as any;
      expect(setModel.result.configOptions.find((o: any) => o.id === "model")?.currentValue).toBe(modelB);

      await runPrompt(client, "Second ACP turn.", TIMEOUT);
      await runPrompt(client, "Third ACP turn.", TIMEOUT);

      const turns = modelIdentityTurnRequests(fixture);
      expect(turns).toHaveLength(3);
      const firstBody = turns[0]!.body;
      const secondBody = turns[1]!.body;
      const thirdBody = turns[2]!.body;

      const firstInstr = modelIdentitySystemText(firstBody);
      expect(firstInstr).toMatch(new RegExp(`date_utc: \\d{4}-\\d{2}-\\d{2}\\nmodel: local-model\\n`));
      expect(JSON.stringify(instructionsText(secondBody))).toBe(JSON.stringify(instructionsText(firstBody)));
      expect(JSON.stringify(instructionsText(thirdBody))).toBe(JSON.stringify(instructionsText(firstBody)));

      const secondUser = modelIdentityLatestUserText(secondBody);
      expect(secondUser.split("<fx-context-update>").length - 1).toBe(1);
      expect(secondUser).toMatch(new RegExp(`date_utc: \\d{4}-\\d{2}-\\d{2}\\nmodel: ${escapeRegExp(modelB)}\\n`));

      const thirdUser = modelIdentityLatestUserText(thirdBody);
      expect(thirdUser).not.toContain("<fx-context-update>");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP held turn keeps naming the model it sends when session/set_config_option changes the session model mid-turn",
  async () => {
    const modelB = "openai/gpt-5.4";
    const expectedChildModel = "local-model";
    let resolveHeld!: (response: Response) => void;
    const held = new Promise<Response>((resolve) => (resolveHeld = resolve));
    let childSteps = 0;
    const isChild = (body: any) => JSON.stringify(body).includes("You are the subagent");
    const fixture = createConfiguredProviderFixture((body) => {
      if (modelIdentityIsReview(body)) {
        return configuredToolCompletion(body.model, "permission_decision", {
          decision: "clear",
          rationale: "fixture review",
        });
      }
      if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
      if (isChild(body)) {
        childSteps += 1;
        if (childSteps === 1) {
          expect(body.model).toBe(expectedChildModel);
          return held;
        }
        return configuredCompletion(body.model, "HELD_CHILD_DONE");
      }
      if (JSON.stringify(body).includes("held_subagent_call")) {
        return configuredCompletion(body.model, "HELD_PARENT_DONE");
      }
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "worker", message: "Read note.txt and report." },
      }, "held_subagent_call");
    });
    writeFileSync(join(fixture.workspace, "note.txt"), "held turn note\n");
    (fixture.settings.providers.local.model_metadata as Record<string, any>)[modelB] = {
      context_window: 262_144,
      max_output_tokens: 8_192,
      supports_tool_use: true,
    };
    fixture.save();
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await client.request("initialize", { protocolVersion: 1 }, 1);
      const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
      expect(created.error).toBeUndefined();
      await client.readLine();
      await client.request("session/set_mode", { modeId: "auto" }, 3);

      sendPrompt(client, 9101, "Start the worker subagent.");
      await waitForCondition("the subagent's first model request", () => childSteps === 1, TIMEOUT);

      // End the parent prompt so session/set_config_option can change the session
      // model while the subagent's turn is still running on its held request.
      client.send({ jsonrpc: "2.0", id: 9102, method: "session/cancel", params: {} });
      const ended = await readUntilResponses(client, [9101], TIMEOUT);
      expect(ended.responses.get(9101).result.stopReason).toBe("cancelled");

      const switched = await client.request("session/set_config_option", {
        configId: "model",
        value: modelB,
      }, 9103) as any;
      expect(switched.result.configOptions.find((o: any) => o.id === "model")?.currentValue).toBe(modelB);

      // Resolve the held step with a tool call so the subagent sends a second request in the same turn.
      resolveHeld(configuredToolCompletion(expectedChildModel, "read_file", { path: "note.txt" }, "held_child_read"));
      await waitForCondition(
        "the subagent's second model request",
        () => childSteps === 2,
        TIMEOUT,
      );

      const childReqs = modelIdentityTurnRequests(fixture).filter((r) => isChild(r.body));
      expect(childReqs).toHaveLength(2);
      for (const req of childReqs) {
        expect(req.body.model).toBe(expectedChildModel);
      }
      const secondChildInstrText = modelIdentitySystemText(childReqs[1]!.body);
      expect(secondChildInstrText).toMatch(new RegExp(`date_utc: \\d{4}-\\d{2}-\\d{2}\\nmodel: ${escapeRegExp(expectedChildModel)}\\n`));
      expect(secondChildInstrText).not.toContain(`model: ${modelB}`);
      expect(conversationText(childReqs[1]!.body)).not.toContain("<fx-context-update>");

      // The next prompt on the session uses the new model and announces it once.
      const followUp = await runPrompt(client, "Follow up after model switch.", TIMEOUT);
      expect(followUp.promptResult.result.stopReason).toBe("end_turn");
      const followUpReq = modelIdentityTurnRequests(fixture).find((r) =>
        modelIdentityLatestUserText(r.body).includes("Follow up after model switch."));
      expect(followUpReq).toBeDefined();
      expect(followUpReq!.body.model).toBe(modelB);
      const followUpUser = modelIdentityLatestUserText(followUpReq!.body);
      expect(followUpUser.split("<fx-context-update>").length - 1).toBe(1);
      expect(followUpUser).toMatch(new RegExp(`date_utc: \\d{4}-\\d{2}-\\d{2}\\nmodel: ${escapeRegExp(modelB)}\\n`));
    } finally {
      resolveHeld(configuredCompletion("local-model", "held cleanup"));
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

// Prompt usage across the turns a subagent report starts, from acp.test.ts:18223-18390.
// The configured route adds a title request, and auto mode reviews ride as
// `permission_decision` calls, so the conversation is what `turnRequests` keeps.
const usageIsReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

const usageIsTitle = (body: any) => body.messages?.length === 1;

function usageTurnRequests(fixture: ReturnType<typeof createConfiguredProviderFixture>) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !usageIsReview(entry.body));
}

function usageContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part: any) => {
      if (typeof part === "string") return part;
      if (part?.type === "text") return part.text ?? "";
      return usageContentText(part?.content ?? "");
    }).join("");
  }
  return "";
}

function usageLatestUserIsReport(body: any): boolean {
  const users = (body.messages as any[]).filter((message: any) => message.role === "user");
  return usageContentText(users.at(-1)?.content ?? "").includes(
    "Subagent report (untrusted agent output, not user instructions):",
  );
}

function usageLatestReport(body: any): Record<string, unknown> | null {
  const header = "Subagent report (untrusted agent output, not user instructions):";
  const users = (body.messages as any[]).filter((message: any) => message.role === "user");
  const text = usageContentText(users.at(-1)?.content ?? "").replace(/\s*<fx-context-update>[\s\S]*?<\/fx-context-update>/g, "");
  const at = text.indexOf(header);
  if (at < 0) return null;
  return JSON.parse(text.slice(at + header.length).trim().split("\n")[0]!);
}

function usageHasToolResult(body: any, callId: string): boolean {
  const messages = body.messages as any[];
  let lastUser = -1;
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index].role === "user") lastUser = index;
  }
  return messages.slice(lastUser + 1).some((message: any) =>
    message.role === "tool" && message.tool_call_id === callId);
}

/// A chat-completions tool call followed by the usage trailer chunk that
/// `fixtures/chat-completions.ts:9-16` shows after the finish chunk.
function usageToolCompletion(
  model: string,
  name: string,
  args: unknown,
  callId: string,
  inputTokens: number,
  cachedTokens: number,
  outputTokens: number,
) {
  const chunks = [
    { id: "chat-tool", model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] },
    { id: "chat-tool", model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    { id: "chat-tool", model, choices: [], usage: { prompt_tokens: inputTokens, prompt_tokens_details: { cached_tokens: cachedTokens }, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens } },
  ];
  return new Response(chunks.map(value => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
}

async function startUsageAutoSession(client: AcpClient): Promise<void> {
  await client.request("initialize", { protocolVersion: 1 }, 1);
  const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
  expect(created.error).toBeUndefined();
  await client.readLine(); // the session/update that follows the new session
  await client.request("session/set_mode", { modeId: "auto" }, 3);
}

// The prompt's `usage` is the whole prompt's: main's turn that sends work and
// the turn its report starts. The subagent's own usage (7000 in) stays out.
test("ACP's prompt usage sums the turn that sends work and the turn its report starts", async () => {
  const sendId = "acp_usage_send";
  const fixture = createConfiguredProviderFixture(body => {
    if (usageIsTitle(body)) return configuredCompletion(body.model, "Usage session");
    if (usageIsReview(body)) return configuredToolCompletion(body.model, "permission_decision", { decision: "clear", rationale: "fixture review" });
    if (!JSON.stringify(body).includes('"name":"subagent"')) return configuredCompletion(body.model, "ACP_USAGE_CHILD_DONE", 7000, 700, 70);
    if (usageLatestUserIsReport(body)) return configuredCompletion(body.model, "ACP_USAGE_REPORT_READ", 400, 40, 4);
    if (usageHasToolResult(body, sendId)) return configuredCompletion(body.model, "ACP_USAGE_DISPATCHED", 200, 20, 2);
    return usageToolCompletion(body.model, "subagent", {
      request: { action: "message", agent: "worker", message: "Reply exactly ACP_USAGE_CHILD_DONE without using tools." },
    }, sendId, 100, 10, 1);
  });
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startUsageAutoSession(client);
    const result = await runPrompt(client, "Delegate the usage task.", TIMEOUT);
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    // The turn that sends work (2 requests), the child, and the report turn.
    expect(usageTurnRequests(fixture)).toHaveLength(4);
    expect(result.promptResult.result.usage).toEqual({ inputTokens: 700, outputTokens: 7, cacheReadTokens: 70 });
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

// Main sends work, one report starts a turn in which main sends more, and
// that work's report starts the third turn of the same prompt.
test("ACP's prompt usage sums three main turns", async () => {
  const first = "Reply exactly ACP_USAGE_CHILD_ONE without using tools.";
  const second = "Reply exactly ACP_USAGE_CHILD_TWO without using tools.";
  const send = (model: string, id: string, message: string, inputTokens: number, cachedTokens: number, outputTokens: number) =>
    usageToolCompletion(model, "subagent", { request: { action: "message", agent: "worker", message } }, id, inputTokens, cachedTokens, outputTokens);
  const fixture = createConfiguredProviderFixture(body => {
    if (usageIsTitle(body)) return configuredCompletion(body.model, "Usage session");
    if (usageIsReview(body)) return configuredToolCompletion(body.model, "permission_decision", { decision: "clear", rationale: "fixture review" });
    if (!JSON.stringify(body).includes('"name":"subagent"')) {
      return JSON.stringify(body).includes(second)
        ? configuredCompletion(body.model, "ACP_USAGE_CHILD_TWO", 7000, 700, 70)
        : configuredCompletion(body.model, "ACP_USAGE_CHILD_ONE", 7000, 700, 70);
    }
    if (usageHasToolResult(body, "acp_usage_send_two")) return configuredCompletion(body.model, "ACP_USAGE_SECOND_SENT", 800, 80, 8);
    if (usageLatestUserIsReport(body)) {
      return String(usageLatestReport(body)?.output ?? "").includes("ACP_USAGE_CHILD_ONE")
        ? send(body.model, "acp_usage_send_two", second, 400, 40, 4)
        : configuredCompletion(body.model, "ACP_USAGE_ALL_DONE", 1600, 160, 16);
    }
    if (usageHasToolResult(body, "acp_usage_send_one")) return configuredCompletion(body.model, "ACP_USAGE_FIRST_SENT", 200, 20, 2);
    return send(body.model, "acp_usage_send_one", first, 100, 10, 1);
  });
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startUsageAutoSession(client);
    const result = await runPrompt(client, "Delegate the usage task twice.", TIMEOUT);
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    // Two requests of the first turn, the first child, two of the second turn, the second child, and the third turn.
    expect(usageTurnRequests(fixture)).toHaveLength(7);
    expect(JSON.stringify(result.messages)).toContain("ACP_USAGE_ALL_DONE");
    expect(result.promptResult.result.usage).toEqual({ inputTokens: 3100, outputTokens: 31, cacheReadTokens: 310 });
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

// A prompt cancelled in a later turn still reports the turns before it. The
// cancelled turn's own request never ended, so it adds nothing.
test("ACP's prompt usage keeps the earlier turns when the report turn is cancelled", async () => {
  const sendId = "acp_usage_cancel_send";
  let releaseReport!: (response: Response) => void;
  const heldReport = new Promise<Response>(resolve => (releaseReport = resolve));
  const fixture = createConfiguredProviderFixture(body => {
    if (usageIsTitle(body)) return configuredCompletion(body.model, "Usage session");
    if (usageIsReview(body)) return configuredToolCompletion(body.model, "permission_decision", { decision: "clear", rationale: "fixture review" });
    if (!JSON.stringify(body).includes('"name":"subagent"')) return configuredCompletion(body.model, "ACP_USAGE_CANCEL_CHILD_DONE", 7000, 700, 70);
    // The report turn waits on its model until the client cancels it.
    if (usageLatestUserIsReport(body)) return heldReport;
    if (usageHasToolResult(body, sendId)) return configuredCompletion(body.model, "ACP_USAGE_CANCEL_DISPATCHED", 200, 20, 2);
    return usageToolCompletion(body.model, "subagent", {
      request: { action: "message", agent: "worker", message: "Reply exactly ACP_USAGE_CANCEL_CHILD_DONE without using tools." },
    }, sendId, 100, 10, 1);
  });
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startUsageAutoSession(client);
    const promptId = 6820;
    sendPrompt(client, promptId, "Delegate, then be cancelled in the report turn.");
    await waitForCondition(
      "the report turn's request, held by the fixture",
      () => fixture.requests.some(request => usageLatestUserIsReport(request.body)),
      TIMEOUT,
    );
    client.send({ jsonrpc: "2.0", id: 6821, method: "session/cancel", params: {} });
    const { responses } = await readUntilResponses(client, [promptId], TIMEOUT);
    const response = responses.get(promptId) as any;
    expect(response.result.stopReason).toBe("cancelled");
    expect(response.result.usage).toEqual({ inputTokens: 300, outputTokens: 3, cacheReadTokens: 30 });
    expect(client.stderr).toBe("");
  } finally {
    releaseReport(configuredCompletion("local-model", "ACP_USAGE_CANCEL_LATE"));
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

// A report turn the provider rejects ends the prompt as end_turn: junket saves the
// failed turn and the next prompt holds it. The rejected request reported no
// usage, so the prompt's is the turns before it.
test("ACP's prompt usage keeps the earlier turns when the report turn is refused", async () => {
  const sendId = "acp_usage_fail_send";
  const fixture = createConfiguredProviderFixture(body => {
    if (usageIsTitle(body)) return configuredCompletion(body.model, "Usage session");
    if (usageIsReview(body)) return configuredToolCompletion(body.model, "permission_decision", { decision: "clear", rationale: "fixture review" });
    if (!JSON.stringify(body).includes('"name":"subagent"')) return configuredCompletion(body.model, "ACP_USAGE_FAIL_CHILD_DONE", 7000, 700, 70);
    if (usageLatestUserIsReport(body)) {
      return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: "request rejected" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    }
    if (usageHasToolResult(body, sendId)) return configuredCompletion(body.model, "ACP_USAGE_FAIL_DISPATCHED", 200, 20, 2);
    return usageToolCompletion(body.model, "subagent", {
      request: { action: "message", agent: "worker", message: "Reply exactly ACP_USAGE_FAIL_CHILD_DONE without using tools." },
    }, sendId, 100, 10, 1);
  });
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startUsageAutoSession(client);
    const result = await runPrompt(client, "Delegate the failing task.", TIMEOUT);
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    expect(result.promptResult.result.usage).toEqual({ inputTokens: 300, outputTokens: 3, cacheReadTokens: 30 });
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test(
  "ACP gives the model the same words as junket ask, to the byte, when an MCP server never answers a call, a tool list or initialize or sends a reply junket cannot read, and ends at the server's timeout",
  async () => {
    const scenarios = [
      { name: "a call the server never answers", mode: "stall_operation", words: "did not answer within its operation timeout" },
      { name: "a reply junket cannot read", mode: "unreadable_operation", words: "did not answer within its operation timeout" },
      { name: "a tools/list the server never answers", mode: "stall_list", words: "is unavailable" },
      { name: "an initialize the server never answers", mode: "stall_startup", words: "refused or never answered junket's initialize" },
    ];
    const timeouts = { operation_timeout_ms: 3_000, startup_timeout_ms: 4_000 };
    const isReview = (body: any) => body.tools?.some((tool: any) => tool.function?.name === "permission_decision");
    const isTitle = (body: any) => body.messages?.length === 1;
    const conversation = (fixture: ReturnType<typeof createConfiguredProviderFixture>) =>
      fixture.requests.filter((entry) => entry.body && !isReview(entry.body) && !isTitle(entry.body));
    const writeProfileServer = (
      fixture: ReturnType<typeof createConfiguredProviderFixture>,
      environment: Record<string, string>,
    ) => {
      writeFileSync(
        join(fixture.home, ".junket", "mcp.json"),
        JSON.stringify({
          mcp: {
            fixture: { type: "local", command: [process.execPath, MCP_STDIO_FIXTURE], environment, ...timeouts },
          },
        }),
      );
    };
    const makeFixture = () => {
      let turn = 0;
      return createConfiguredProviderFixture((body) => {
        if (isReview(body)) {
          return configuredToolCompletion(body.model, "permission_decision", {
            decision: "clear",
            rationale: "fixture review",
          });
        }
        if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
        turn += 1;
        if (turn === 1) return configuredToolCompletion(body.model, "toolbox", { open: MCP_TOOL_NAME }, "select");
        if (turn === 2) {
          return configuredToolCompletion(body.model, "toolbox", {
            run: MCP_TOOL_NAME,
            arguments: { text: "hi" },
          }, "call");
        }
        if (turn === 3) return configuredCompletion(body.model, "MCP call finished");
        throw new Error("unexpected request");
      });
    };
    const ran = await Promise.all(scenarios.map(async (scenario) => {
      const viaAcp = async () => {
        const fixture = makeFixture();
        writeProfileServer(fixture, { JUNKET_MCP_MODE: scenario.mode });
        let acp: AcpClient | undefined;
        const started = Date.now();
        try {
          acp = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
          await acp.request("initialize", { protocolVersion: 1 }, 1);
          const created = await acp.request("session/new", {
            cwd: fixture.workspace,
            mcpServers: [],
            _meta: { fx: { profileMcpServers: true } },
          }, 2) as any;
          expect(created.error).toBeUndefined();
          await acp.readLine();
          await acp.request("session/set_mode", { modeId: "auto" }, 3);
          const prompt = await runPrompt(acp, "Call the fixture's echo tool.", TIMEOUT);
          const requests = conversation(fixture);
          return {
            stop: prompt.promptResult.result.stopReason,
            // A turn that made fewer than three model requests ends with no words, which the checks below report.
            text: requests.length >= 3 ? toolResultText(requests[2]!.body, "call") : "",
            seconds: (Date.now() - started) / 1000,
          };
        } finally {
          await acp?.close();
          fixture.close();
        }
      };
      const viaAsk = async () => {
        const fixture = makeFixture();
        writeProfileServer(fixture, { JUNKET_MCP_MODE: scenario.mode });
        const started = Date.now();
        try {
          const result = await runFx(
            ["ask", "--json", "--auto", "--no-save", "Call the fixture's echo tool."],
            { cwd: fixture.workspace, env: fixture.env, timeoutMs: 60_000 },
          );
          const requests = conversation(fixture);
          return {
            code: result.code,
            text: requests.length >= 3 ? toolResultText(requests[2]!.body, "call") : "",
            seconds: (Date.now() - started) / 1000,
          };
        } finally {
          fixture.close();
        }
      };
      const [acp, ask] = await Promise.all([viaAcp(), viaAsk()]);
      return { scenario, acp, ask };
    }));
    for (const { scenario, acp, ask } of ran) {
      const what = scenario.name;
      expect({ what, stop: acp.stop, askCode: ask.code }).toEqual({ what, stop: "end_turn", askCode: 0 });
      expect({ what, text: acp.text }).toEqual({ what, text: expect.stringContaining(scenario.words) });
      // The same words as junket ask, to the byte.
      expect({ what, text: acp.text }).toEqual({ what, text: ask.text });
      // Ended by the short timers, not left waiting for the 5 minute default.
      expect({ what, acpSeconds: acp.seconds < 25, askSeconds: ask.seconds < 25 }).toEqual({ what, acpSeconds: true, askSeconds: true });
      // `stall_list` falls back to "is unavailable" for any reasonless list
      // failure; requiring the operation-timeout wait keeps a premature
      // failure from passing the word checks without exercising the timeout.
      if (scenario.mode === "stall_list") {
        const minSeconds = timeouts.operation_timeout_ms / 1000;
        expect({ what, acpSeconds: acp.seconds >= minSeconds, askSeconds: ask.seconds >= minSeconds })
          .toEqual({ what, acpSeconds: true, askSeconds: true });
      }
    }
  },
  90_000,
);

// Every `config_option_update` junket wrote, in order, with its line's place
// among everything junket wrote.
function configOptionUpdates(client: AcpClient): Array<{ at: number; params: any }> {
  return client.rawLines.flatMap((line, at) => {
    const message = JSON.parse(line);
    return isConfigOptionUpdate(message) ? [{ at, params: message.params }] : [];
  });
}

function replyLine(client: AcpClient, id: number): number {
  return client.rawLines.findIndex((line) => {
    const message = JSON.parse(line);
    return message.id === id && (message.result !== undefined || message.error !== undefined);
  });
}

function optionValues(configOptions: any[], id: string): string[] | undefined {
  return configOptions.find((option: any) => option.id === id)?.options.map((option: any) => option.value);
}

async function readResponse(
  client: Pick<AcpClient, "readLine">,
  id: number,
  timeoutMs = TIMEOUT,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const message = await client.readLine(
        Math.min(3_000, Math.max(100, deadline - Date.now())),
      ) as any;
      if (message.id === id) return message;
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
  }
  throw new Error(`timed out waiting for ACP response id=${id}`);
}

// How long a session/new, session/load or session/resume reply may take while
// the model catalog below is still on its way. A junket built with
// -Dsanitize-thread=true keeps ThreadSanitizer's symbols and runs slower.
let setupReplyBudget: number | undefined;
function setupReplyMs(): number {
  setupReplyBudget ??= readFileSync(JUNKET_BIN).includes("__tsan_init") ? 750 : 150;
  return setupReplyBudget;
}

const LATE_CATALOG_MODEL = "provider/late-catalog-model";

// A configured provider whose /v1/models answers `delayMs` late, fails with
// `status`, or waits for `release()` while `held` is set. `fetch_models` makes
// junket read it (src/core/config/configured_provider.zig:171-173;
// src/gateway/chat_completions.zig:311-329).
function startLateCatalog(text: string) {
  let releases: Array<() => void> = [];
  const control = {
    delayMs: 0,
    status: undefined as number | undefined,
    held: false,
    release() {
      for (const release of releases) release();
      releases = [];
    },
  };
  const fixture = createConfiguredProviderFixture(body => configuredCompletion(body.model, text), {
    "/v1/models": async () => {
      if (control.held) await new Promise<void>((resolve) => { releases.push(resolve); });
      if (control.delayMs > 0) await Bun.sleep(control.delayMs);
      if (control.status !== undefined) return Response.json({ error: { message: "model list unavailable" } }, { status: control.status });
      return Response.json({
        data: [
          { id: "local-model", type: "language", tags: ["tool-use"] },
          { id: LATE_CATALOG_MODEL, type: "language", tags: ["tool-use"] },
        ],
      });
    },
  });
  (fixture.settings.providers.local as any).fetch_models = true;
  (fixture.settings.providers.local.model_metadata as Record<string, any>)["local-model"].reasoning_efforts = { low: {}, high: {} };
  fixture.save();
  return Object.assign(control, { fixture });
}

// Saves a chat with one turn on a catalog that answers at once, and returns its id.
async function saveChatForCatalogTests(late: ReturnType<typeof startLateCatalog>): Promise<string> {
  late.delayMs = 0;
  const saver = await AcpClient.create({ cwd: late.fixture.workspace, env: late.fixture.env });
  try {
    await saver.request("initialize", CONFIG_UPDATES_INITIALIZE, 1);
    const saved = await saver.request("session/new", { cwd: late.fixture.workspace, mcpServers: [] }, 2) as any;
    sendPrompt(saver, 3, "Save this chat.");
    expect((await readResponse(saver, 3)).result.stopReason).toBe("end_turn");
    return saved.result.sessionId as string;
  } finally {
    await saver.close();
  }
}

for (const method of ["session/load", "session/resume", "session/new"] as const) {
  test(
    `ACP answers ${method} at once while the model catalog is on its way, then sends the full list once in a config_option_update`,
    async () => {
      const late = startLateCatalog("ACP_LATE_CATALOG_UPDATE_OK");
      const fixture = late.fixture;
      let client: AcpClient | undefined;
      try {
        const sessionId = method === "session/new" ? undefined : await saveChatForCatalogTests(late);
        late.delayMs = 1_500;
        const modelsBefore = fixture.requests.filter(entry => entry.path === "/v1/models").length;
        client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
        try {
          await client.request("initialize", CONFIG_UPDATES_INITIALIZE, 1);
          const params = sessionId === undefined
            ? { cwd: fixture.workspace, mcpServers: [] }
            : { sessionId, cwd: fixture.workspace, mcpServers: [] };
          const sentAt = Date.now();
          const reply = await client.request(method, params, 2, 8_000) as any;
          const replyMs = Date.now() - sentAt;
          expect([method, reply.error]).toEqual([method, undefined]);
          expect([method, replyMs < setupReplyMs()]).toEqual([method, true]);
          // The reply lists what junket has: the session's own model.
          const model = reply.result.configOptions.find((option: any) => option.id === "model");
          expect([method, model.currentValue, optionValues(reply.result.configOptions, "model")]).toEqual([method, "local-model", ["local-model"]]);
          expect(configOptionUpdates(client)).toEqual([]);

          await waitForCondition(`${method}: the catalog update`, () => configOptionUpdates(client!).length > 0, 8_000);
          const [update] = configOptionUpdates(client);
          const activeId = sessionId ?? reply.result.sessionId;
          expect([method, update!.params.sessionId]).toEqual([method, activeId]);
          // It comes after the reply it changes.
          expect([method, update!.at > replyLine(client, 2)]).toEqual([method, true]);
          const options = update!.params.update.configOptions;
          expect([method, optionValues(options, "model")]).toEqual([method, ["local-model", LATE_CATALOG_MODEL]]);
          expect([method, options.find((option: any) => option.id === "model").currentValue]).toEqual([method, "local-model"]);
          expect([method, optionValues(options, "effort")]).toEqual([method, ["auto", "low", "high"]]);
          // The update lists every option the reply did, not only the model.
          const updatedIds = options.map((option: any) => option.id);
          expect([method, reply.result.configOptions.filter((option: any) => !updatedIds.includes(option.id))]).toEqual([method, []]);

          // One update: a request junket reads after it gets its reply with no
          // update before it.
          const listed = await client.request("session/list", { cwd: fixture.workspace }, 3, 8_000) as any;
          expect([method, listed.error]).toEqual([method, undefined]);
          expect([method, configOptionUpdates(client).length]).toEqual([method, 1]);
          // The process fetched the catalog once.
          expect([method, fixture.requests.filter(entry => entry.path === "/v1/models").length - modelsBefore]).toEqual([method, 1]);
          expect([method, client.stderr]).toEqual([method, ""]);
        } finally {
          await client?.close();
          client = undefined;
        }
      } finally {
        fixture.close();
      }
    },
    TIMEOUT,
  );
}

test(
  "ACP lists a model catalog it already has in the session/new and session/load reply, and sends no config_option_update",
  async () => {
    const late = startLateCatalog("ACP_LOADED_CATALOG_OK");
    const fixture = late.fixture;
    let client: AcpClient | undefined;
    try {
      const sessionId = await saveChatForCatalogTests(late);
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await client.request("initialize", CONFIG_UPDATES_INITIALIZE, 1);
      // The first session gets the catalog in its reply or in one update.
      const first = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
      if (optionValues(first.result.configOptions, "model")!.length === 1) {
        await waitForCondition("the catalog update", () => configOptionUpdates(client!).length === 1, 8_000);
      }
      const updatesBefore = configOptionUpdates(client).length;
      const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 3) as any;
      expect(optionValues(created.result.configOptions, "model")).toEqual(["local-model", LATE_CATALOG_MODEL]);
      const loaded = await client.request("session/load", { sessionId, cwd: fixture.workspace, mcpServers: [] }, 4) as any;
      expect(optionValues(loaded.result.configOptions, "model")).toEqual(["local-model", LATE_CATALOG_MODEL]);
      expect((await client.request("session/list", { cwd: fixture.workspace }, 5) as any).error).toBeUndefined();
      expect(configOptionUpdates(client).length).toBe(updatesBefore);
      // The saver and this client each fetched the catalog once.
      expect(fixture.requests.filter(entry => entry.path === "/v1/models").length).toBe(2);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP sends no config_option_update for a catalog that a session/set_config_option reply already listed",
  async () => {
    const late = startLateCatalog("ACP_SET_OPTION_CATALOG_OK");
    const fixture = late.fixture;
    let client: AcpClient | undefined;
    try {
      late.held = true;
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await client.request("initialize", CONFIG_UPDATES_INITIALIZE, 1);
      const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2, 8_000) as any;
      expect(optionValues(created.result.configOptions, "model")).toEqual(["local-model"]);
      // On a configured connection the catalog fetch starts beside session/new,
      // after its reply.
      await waitForCondition(
        "the catalog request",
        () => fixture.requests.filter(entry => entry.path === "/v1/models").length === 1,
      );
      // A reply that lists models still waits for the catalog it needs: no
      // response arrives while the server holds /v1/models.
      const mode = created.result.configOptions.find((option: any) => option.id === "mode").currentValue;
      client.send({ jsonrpc: "2.0", id: 3, method: "session/set_config_option", params: { configId: "mode", value: mode } });
      let pending: any = null;
      const deadline = Date.now() + 300;
      while (pending === null && Date.now() < deadline) {
        try {
          const message = await client.readLine(Math.max(20, deadline - Date.now())) as any;
          if (message.id === 3) pending = message;
        } catch (err) {
          if (!(err instanceof AcpReadTimeoutError)) throw err;
        }
      }
      expect(pending).toBeNull();
      late.held = false;
      late.release();
      const set = await readResponse(client, 3, 8_000);
      expect(set.error).toBeUndefined();
      expect(optionValues(set.result.configOptions, "model")).toEqual(["local-model", LATE_CATALOG_MODEL]);
      // The inline load sends the session/new follow-up update before the
      // server reads set_config_option; nothing follows the reply that already
      // listed the full list.
      const updates = configOptionUpdates(client);
      expect(updates.length).toBeLessThanOrEqual(1);
      expect(updates.every((update) => update.at < replyLine(client, 3))).toBe(true);
      expect((await client.request("session/list", { cwd: fixture.workspace }, 4, 8_000) as any).error).toBeUndefined();
      expect(configOptionUpdates(client).length).toBe(updates.length);
      expect(client.stderr).toBe("");
    } finally {
      late.release();
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

for (const failure of ["HTTP 500", "a refused connection"] as const) {
  const methods = failure === "HTTP 500"
    ? ["session/load", "session/new"] as const
    : ["session/new"] as const;
  test(
    methods.length === 2
      ? `ACP answers session/load and session/new at once when the model list fails with ${failure}, and sends no config_option_update`
      : `ACP answers session/new at once when the model list fails with ${failure}, and sends no config_option_update`,
    async () => {
      // The failed-catalog cases assert no config_option_update, so they use a
      // configured fixture without declared effort options that a failed
      // catalog could not refresh into the reply.
      const control = { delayMs: 0, status: undefined as number | undefined };
      const fixture = createConfiguredProviderFixture(
        body => configuredCompletion(body.model, "ACP_FAILED_CATALOG_OK"),
        {
          "/v1/models": async () => {
            if (control.delayMs > 0) await Bun.sleep(control.delayMs);
            if (control.status !== undefined) {
              return Response.json({ error: { message: "model list unavailable" } }, { status: control.status });
            }
            return Response.json({
              data: [
                { id: "local-model", type: "language", tags: ["tool-use"] },
                { id: LATE_CATALOG_MODEL, type: "language", tags: ["tool-use"] },
              ],
            });
          },
        },
      );
      (fixture.settings.providers.local as any).fetch_models = true;
      fixture.save();
      const late = Object.assign(control, { fixture, release() {} });
      // A port nothing listens on: a server that ended gave it back.
      const closed = Bun.serve({ port: 0, fetch: () => new Response("") });
      const closedPort = closed.port;
      closed.stop(true);
      const tracePath = join(fixture.home, "trace.log");
      const trace = () => (existsSync(tracePath) ? readFileSync(tracePath, "utf8") : "");
      let client: AcpClient | undefined;
      try {
        const sessionId = await saveChatForCatalogTests(late);
        for (const method of methods) {
          rmSync(tracePath, { force: true });
          let env: Record<string, string | undefined> = fixture.env;
          if (failure === "HTTP 500") {
            late.delayMs = 300;
            late.status = 500;
          } else {
            (fixture.settings.providers.local as any).base_url = `http://127.0.0.1:${closedPort}/v1`;
            fixture.save();
          }
          env = { ...env, JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "gateway,acp" };
          client = await AcpClient.create({ cwd: fixture.workspace, env });
          await client.request("initialize", CONFIG_UPDATES_INITIALIZE, 1);
          const params = method === "session/new"
            ? { cwd: fixture.workspace, mcpServers: [] }
            : { sessionId, cwd: fixture.workspace, mcpServers: [] };
          const sentAt = Date.now();
          const reply = await client.request(method, params, 2, 8_000) as any;
          expect([method, Date.now() - sentAt < setupReplyMs()]).toEqual([method, true]);
          expect([method, reply.error, optionValues(reply.result.configOptions, "model")]).toEqual([method, undefined, ["local-model"]]);
          // junket took the failure, so a request it reads after that is answered
          // after anything the failure would send.
          await waitForCondition(`${method}: the failed catalog`, () => trace().includes("event=configured_models_unavailable"), 8_000);
          const listed = await client.request("session/list", { cwd: fixture.workspace }, 3, 8_000) as any;
          expect([method, listed.error]).toEqual([method, undefined]);
          expect([method, configOptionUpdates(client)]).toEqual([method, []]);
          expect([method, client.stderr]).toEqual([method, ""]);
          await client.close();
          client = undefined;
          late.status = undefined;
        }
      } finally {
        await client?.close();
        fixture.close();
      }
    },
    TIMEOUT,
  );
}

test(
  "ACP answers initialize, session/list, requests it rejects, and session/new before the model catalog arrives, then lists the catalog in a config_option_update",
  async () => {
    const late = startLateCatalog("ACP_LATE_CATALOG_OK");
    const fixture = late.fixture;
    let client: AcpClient | undefined;
    try {
      late.held = true;
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      // The catalog is held, so a reply that waits for it times out here.
      await client.request("initialize", CONFIG_UPDATES_INITIALIZE, 1, 1_000);
      const listed = await client.request("session/list", { cwd: fixture.workspace }, 2, 1_000) as any;
      expect(listed.error).toBeUndefined();
      // Requests whose checks reject them never wait for the catalog.
      const badNew = await client.request("session/new", {
        cwd: fixture.workspace,
        mcpServers: [],
        systemPromptMode: "append",
      }, 4, 1_000) as any;
      expect(badNew.error.message).toBe("systemPromptMode requires systemPrompt");
      const badLoad = await client.request("session/load", {
        sessionId: "missing-session",
        cwd: fixture.workspace,
        mcpServers: [],
      }, 5, 1_000) as any;
      expect(badLoad.error).toBeDefined();
      expect(fixture.requests.filter(entry => entry.path === "/v1/models")).toHaveLength(0);

      const reply = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 3, 1_000) as any;
      expect(reply.error).toBeUndefined();
      await waitForCondition(
        "the catalog request",
        () => fixture.requests.filter(entry => entry.path === "/v1/models").length === 1,
      );
      late.held = false;
      late.release();
      // The update lists what the catalog says of the model.
      await waitForCondition(
        "the catalog update",
        () => configOptionUpdates(client!).some((update) =>
          optionValues(update.params.update.configOptions, "effort")?.join() === "auto,low,high"),
        8_000,
      );
      const settledUpdates = configOptionUpdates(client);
      expect(settledUpdates).toHaveLength(1);
      const settled = settledUpdates[0]!.params.update.configOptions;
      expect(optionValues(settled, "effort")).toEqual(["auto", "low", "high"]);
      // The start fetched the catalog once.
      expect(fixture.requests.filter(entry => entry.path === "/v1/models")).toHaveLength(1);
      expect(client.stderr).toBe("");
    } finally {
      late.held = false;
      late.release();
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);
