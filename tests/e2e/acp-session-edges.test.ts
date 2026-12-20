// e2e-matrix
// The ACP session store's edges: `session/list` leaves an empty home untouched,
// the durable-mutation sentinel ends a writable `session/new` with code 86,
// without HOME `session/list` stays available while `session/new` reports the
// store unavailable, and `session/load` replays a completed tool execution
// before the final answer. The first three sat on the retired gateway route,
// where a placeholder AI_GATEWAY_API_KEY was enough to initialize. A profile
// with no provider now seeds gateway (`src/core/config/startup_state.zig:738`),
// which has no catalog route outside a host bundle, so `initialize` answers
// "Selected provider is unavailable in this host"
// (`src/acp/server.zig:3795-3799`). They therefore use the configured fixture
// (D-20): the empty-home cases keep HOME empty and move the fixture's profile
// with JUNKET_HOME (`src/core/shared/profile_paths.zig:35-68`), and the no-HOME
// case keeps JUNKET_HOME for the profile while a symlinked `sessions` folder
// keeps the store closed (`src/core/session/session_adapter.zig:293-305`). The
// load replay moved to the connection a user configures, since its claims are
// about the replay, not the model's route (D-20).
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// One scripted reply per turn; the title carries the prompt alone and is
/// answered without taking a step, and an auto-mode review is answered clear.
function scripted(replies: Array<(model: string) => Response>) {
  let turn = 0;
  return (body: any) => {
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    const reply = replies[turn];
    turn += 1;
    return reply ? reply(body.model) : configuredCompletion(body.model, "done");
  };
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
    let message: any;
    try {
      message = await client.readLine(Math.min(3_000, Math.max(100, deadline - Date.now())));
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
    if (ids.includes(message.id) && (message.result !== undefined || message.error !== undefined)) {
      responses.set(message.id, message);
    } else {
      messages.push(message);
    }
  }
  if (responses.size < ids.length) {
    throw new Error(`timed out waiting for ACP responses ${JSON.stringify(ids)}; got ${JSON.stringify([...responses.keys()])}`);
  }
  return { responses, messages };
}

test("session/list leaves an empty home unchanged", async () => {
  const fixture = createConfiguredProviderFixture();
  const root = mkdtempSync(join(tmpdir(), "fx-acp-no-create-"));
  let client: AcpClient | undefined;
  try {
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    mkdirSync(home);
    mkdirSync(workspace);

    // JUNKET_HOME moves the configured profile out of the empty home under
    // test; the source's placeholder env could only seed the retired route.
    // Home stays empty while the configured profile sits under JUNKET_HOME;
    // the sentinel exits 86 before `session/new` writes anything durable.
    // The connected profile is the active one under JUNKET_HOME, so check it
    // directly: neither `session/list` nor its shutdown may write inside it.
    const profile = join(fixture.home, ".junket");
    const before = readdirSync(profile, { recursive: true }).map(String).sort();
    client = await AcpClient.create({
      cwd: realpathSync(workspace),
      env: {
        ...fixture.env,
        HOME: realpathSync(home),
        JUNKET_HOME: profile,
        JUNKET_TEST_FAIL_ON_DURABLE_MUTATION: "1",
      },
    });
    expect((await client.request("initialize", { protocolVersion: 1 }, 1) as any).result).toBeDefined();
    const response = await client.request("session/list", {}, 2) as any;
    expect(response.result).toEqual({ sessions: [] });
    await client.close();

    expect(existsSync(join(home, ".junket"))).toBe(false);
    expect(readdirSync(profile, { recursive: true }).map(String).sort()).toEqual(before);
  } finally {
    await client?.close();
    fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
}, TIMEOUT);

test("durable mutation sentinel terminates a writable session path", async () => {
  const fixture = createConfiguredProviderFixture();
  const root = mkdtempSync(join(tmpdir(), "fx-acp-write-sentinel-"));
  let client: AcpClient | undefined;
  try {
    const home = join(root, "home");
    const workspace = join(root, "workspace");
    mkdirSync(home);
    mkdirSync(workspace);

    const profile = join(fixture.home, ".junket");
    const before = readdirSync(profile, { recursive: true }).map(String).sort();
    client = await AcpClient.create({
      cwd: realpathSync(workspace),
      env: {
        ...fixture.env,
        HOME: realpathSync(home),
        JUNKET_HOME: profile,
        JUNKET_TEST_FAIL_ON_DURABLE_MUTATION: "1",
      },
    });
    expect((await client.request("initialize", { protocolVersion: 1 }, 1) as any).result).toBeDefined();
    client.send({
      jsonrpc: "2.0",
      id: 2,
      method: "session/new",
      params: { mcpServers: [] },
    });
    expect(await client.waitForExit()).toBe(86);
    expect(existsSync(join(home, ".junket"))).toBe(false);
    expect(readdirSync(profile, { recursive: true }).map(String).sort()).toEqual(before);
  } finally {
    await client?.close();
    fixture.close();
    rmSync(root, { recursive: true, force: true });
  }
}, TIMEOUT);

test("session list stays available and session create reports store unavailable without HOME", async () => {
  const fixture = createConfiguredProviderFixture();
  const elsewhere = join(fixture.home, "sessions-elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(fixture.home, ".junket", "sessions"));
  let client: AcpClient | undefined;
  try {
    // With HOME unset, homeDir falls back to JUNKET_HOME's parent
    // (`src/core/shared/io.zig:1295-1300`) and the store opens from it
    // (`src/core/session/session_adapter.zig:304-305`). The configured profile
    // lives at JUNKET_HOME, and the symlinked `sessions` folder makes the store
    // refuse to open (`src/core/session/session_adapter.zig:293-300`), leaving
    // the no-store answers: initialize succeeds through the profile, listing
    // answers empty (`src/acp/sessions.zig:1502`), and create reports it
    // unavailable (`src/acp/sessions.zig:870-872`, `src/acp/server.zig:1379-1384`).
    client = await AcpClient.create({
      omitHome: true,
      env: {
        ...fixture.env,
        HOME: undefined,
        JUNKET_HOME: join(fixture.home, ".junket"),
      },
    });
    expect(
      (await client.request(
        "initialize",
        { protocolVersion: 1 },
        1,
      ) as any).result,
    ).toBeDefined();
    expect(
      (await client.request("session/list", {}, 2) as any).result,
    ).toEqual({ sessions: [] });
    expect(
      (await client.request("session/new", { mcpServers: [] }, 3) as any).error,
    ).toEqual(expect.objectContaining({
      code: -32603,
      message: "Session store not available",
    }));
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("session load replays completed assistant execution before the final answer", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "read_file", { path: "fixture.txt" }, "history_read_1"),
    (model) => configuredCompletion(model, "ACP load replay complete."),
  ]));
  writeFileSync(
    join(fixture.workspace, "fixture.txt"),
    "ACP_HISTORY_EVIDENCE\n",
  );
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: fixture.env,
    });
    expect(
      (await client.request(
        "initialize",
        { protocolVersion: 1 },
        1,
      ) as any).result,
    ).toBeDefined();
    const newResponse = await client.request("session/new", { mcpServers: [] }, 2) as any;
    await client.readLine();
    const sessionId = newResponse.result.sessionId;
    await client.request("session/set_mode", { modeId: "auto" }, 3);
    const prompt = await runPrompt(
      client,
      "Read fixture.txt and report what it contains.",
      TIMEOUT,
    );
    expect(prompt.promptResult.result.stopReason).toBe("end_turn");
    expect(JSON.stringify(prompt.messages)).toContain("tool_call_update");
    expect(client.stderr).toBe("");
    await client.close();

    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: fixture.env,
    });
    await client.request("initialize", { protocolVersion: 1 }, 4);
    client.send({
      jsonrpc: "2.0",
      id: 5,
      method: "session/load",
      params: { sessionId, mcpServers: [] },
    });

    const loaded = await readUntilResponses(client, [5]);
    const loadResponse = loaded.responses.get(5)!;
    const loadMessages = loaded.messages;

    expect(loadResponse.error).toBeUndefined();
    const replayedToolCalls = loadMessages
      .filter((message) =>
        message.method === "session/update" &&
        message.params?.update?.sessionUpdate === "tool_call"
      )
      .map((message) => message.params.update);
    const replayedToolUpdates = loadMessages
      .filter((message) =>
        message.method === "session/update" &&
        message.params?.update?.sessionUpdate === "tool_call_update"
      )
      .map((message) => message.params.update);
    expect(replayedToolCalls).toHaveLength(1);
    expect(replayedToolCalls[0]).toMatchObject({
      toolCallId: "history_read_1",
      name: "read_file",
      kind: "read",
      status: "pending",
      rawInput: { path: "fixture.txt" },
    });
    expect(replayedToolUpdates).toHaveLength(1);
    expect(replayedToolUpdates[0].toolCallId).toBe("history_read_1");
    expect(replayedToolUpdates[0].status).toBe("completed");
    expect(JSON.stringify(replayedToolUpdates[0].content)).toContain("ACP_HISTORY_EVIDENCE");
    const replayedText = loadMessages
      .filter((message) =>
        message.method === "session/update" &&
        message.params?.update?.sessionUpdate === "agent_message_chunk"
      )
      .map((message) => message.params.update.content.text);
    expect(replayedText).toEqual([
      "ACP load replay complete.",
    ]);
    // The execution replay precedes the final answer, not the other way round.
    const updateIndex = (sessionUpdate: string, predicate: (update: any) => boolean) =>
      loadMessages.findIndex((message) =>
        message.method === "session/update" &&
        message.params?.update?.sessionUpdate === sessionUpdate &&
        predicate(message.params.update));
    const callAt = updateIndex("tool_call", (update) => update.toolCallId === "history_read_1");
    const resultAt = updateIndex("tool_call_update", (update) => update.toolCallId === "history_read_1");
    const answerAt = updateIndex("agent_message_chunk", (update) => update.content?.text === "ACP load replay complete.");
    expect(callAt).toBeGreaterThanOrEqual(0);
    expect(resultAt).toBeGreaterThan(callAt);
    expect(answerAt).toBeGreaterThan(resultAt);
    expect(JSON.stringify(loadMessages)).not.toContain("Previous tool execution:");
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);
