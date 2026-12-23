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
// about the replay, not the model's route (D-20). Four tool-display cases from
// the end of `acp.test.ts` (FXC-2245, FXC-2576, FXC-2938, FXC-2598) joined the
// same connection: live `tool_call`/`tool_call_update` frames and
// `session/load` replay show plain failure text while the saved `tool_result`
// and model request keep the scalar-encoded bytes, and a web_fetch URL's
// secrets are hidden in both live and replayed tool calls. The source's
// toolbox-menu load case (`acp.test.ts:724`) also joined: a reloaded session
// sends the same toolbox menu as its first request, a skill added since is
// noted once at the end of the next turn, and requests keep the conversation
// prefix before it (`tests/tla/toolbox/Toolbox.tla` MenuFixed and Informed).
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
import { endedLogLines } from "./saved-sessions";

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

/// The conversation's requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here.
function turnRequests(fixture: ReturnType<typeof createConfiguredProviderFixture>) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

/// A Chat Completions stream sent as given: one data chunk per entry.
function chatSse(model: string, choices: Array<Record<string, unknown>>) {
  const chunks = choices.map((choice) => ({
    id: "chat-local",
    model,
    choices: [{ index: 0, ...choice }],
  }));
  return new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function startAutoSession(client: AcpClient): Promise<string> {
  await client.request("initialize", { protocolVersion: 1 }, 1);
  const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
  await client.readLine(); // consume the session/update notification
  await client.request("session/set_mode", { modeId: "auto" }, 3);
  const sessionId = created.result?.sessionId as string;
  expect(sessionId).toBeTruthy();
  return sessionId;
}

async function reloadSession(fixture: ReturnType<typeof createConfiguredProviderFixture>, sessionId: string) {
  const client = await AcpClient.create({
    cwd: fixture.workspace,
    env: fixture.env,
  });
  await client.request("initialize", { protocolVersion: 1 }, 10);
  client.send({
    jsonrpc: "2.0",
    id: 11,
    method: "session/load",
    params: { sessionId, cwd: fixture.workspace, mcpServers: [] },
  });
  const replay = await readUntilResponses(client, [11]);
  expect(replay.responses.get(11)?.error).toBeUndefined();
  return { client, messages: replay.messages };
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

test("FXC-2245: ACP live tool_call_update and session/load replay show plain failure text while model and tool_result stay unchanged", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "glob_files", { pattern: "*", path: 'nowhere"dir' }, "call_glob_quote"),
    (model) => configuredCompletion(model, "FXC2245_ACP_DONE"),
  ]));
  let client: AcpClient | undefined;
  let reloaded: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const sessionId = await startAutoSession(client);

    const live = await runPrompt(client, 'Search nowhere"dir for files.', TIMEOUT);
    expect(live.promptResult.result.stopReason).toBe("end_turn");

    const liveUpdates = live.messages
      .filter((n: any) => n.params?.update?.sessionUpdate === "tool_call_update" && n.params?.update?.toolCallId === "call_glob_quote")
      .map((n: any) => JSON.stringify(n.params.update));
    expect(liveUpdates.some((u: string) => u.includes('Path not found: nowhere\\"dir'))).toBe(true);
    expect(liveUpdates.some((u: string) => u.includes("nowhere&quot;dir"))).toBe(false);

    // Model still sees scalar-encoded failure text byte for byte.
    const turns = turnRequests(fixture);
    expect(turns.length).toBeGreaterThanOrEqual(2);
    const followUp = JSON.stringify(turns[1]!.body);
    expect(followUp).toContain("Path not found: nowhere&quot;dir");
    expect(followUp).not.toContain('Path not found: nowhere\\"dir');

    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    client = undefined;

    // Saved tool_result piece keeps main's exact bytes (no display_output field);
    // tool_display_output item is written beside it, with the plain text.
    // junket exited on its own, so the log is read strictly: a torn or blank line fails here.
    const records = endedLogLines(fixture.home, sessionId) as any[];
    const toolResults = records.filter((record) => record.type === "tool_result");
    expect(toolResults.length).toBeGreaterThanOrEqual(1);
    for (const record of toolResults) {
      expect(JSON.stringify(record)).not.toContain('"display_output":');
    }
    const displays = records.filter((record) => record.kind === "item" && record.type === "tool_display_output");
    expect(displays.map((record) => record.data?.call_id)).toEqual(["call_glob_quote"]);
    expect(displays[0].data.display_output).toContain('Path not found: nowhere"dir');
    expect(displays[0].data.display_output).not.toContain("nowhere&quot;dir");

    // ACP session/load replays plain text as well.
    const replay = await reloadSession(fixture, sessionId);
    reloaded = replay.client;
    const replayedUpdates = replay.messages
      .filter((n: any) => n.params?.update?.sessionUpdate === "tool_call_update" && n.params?.update?.toolCallId === "call_glob_quote")
      .map((n: any) => JSON.stringify(n.params.update));
    expect(replayedUpdates.some((u: string) => u.includes('Path not found: nowhere\\"dir'))).toBe(true);
    expect(replayedUpdates.some((u: string) => u.includes("nowhere&quot;dir"))).toBe(false);
  } finally {
    await client?.close();
    await reloaded?.close();
    fixture.close();
  }
}, TIMEOUT);

test("FXC-2576: ACP live tool_call_update and session/load replay show web_fetch invalid field text plain, alone and in a parallel batch", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "web_fetch", { url: "https://example.com", 'bad"field': 1 }, "call_fetch_quote"),
    (model) => configuredCompletion(model, "FXC2576_ACP_DONE_2"),
    (model) => chatSse(model, [
      {
        delta: {
          role: "assistant",
          tool_calls: [
            { index: 0, id: "par_read", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) } },
            { index: 1, id: "par_fetch", type: "function", function: { name: "web_fetch", arguments: JSON.stringify({ url: "https://example.com", 'bad"field': 1 }) } },
          ],
        },
        finish_reason: null,
      },
      { delta: {}, finish_reason: "tool_calls" },
    ]),
    (model) => configuredCompletion(model, "FXC2576_ACP_DONE_4"),
  ]));
  writeFileSync(join(fixture.workspace, "a.txt"), "hello\n");
  const plain = 'web_fetch field \\"bad\\"field\\" is not allowed';
  const updatesFor = (messages: any[], id: string) =>
    messages
      .filter((n: any) => n.params?.update?.sessionUpdate === "tool_call_update" && n.params?.update?.toolCallId === id)
      .map((n: any) => JSON.stringify(n.params.update));
  const expectPlain = (updates: string[]) => {
    expect(updates.some((u) => u.includes(plain))).toBe(true);
    expect(updates.some((u) => u.includes("bad&quot;field"))).toBe(false);
  };

  let client: AcpClient | undefined;
  let reloaded: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const sessionId = await startAutoSession(client);

    const alone = await runPrompt(client, "Fetch it.", TIMEOUT);
    expect(alone.promptResult.result.stopReason).toBe("end_turn");
    expectPlain(updatesFor(alone.messages, "call_fetch_quote"));

    const batch = await runPrompt(client, "Read and fetch.", TIMEOUT);
    expect(batch.promptResult.result.stopReason).toBe("end_turn");
    expectPlain(updatesFor(batch.messages, "par_fetch"));

    // The model still reads the scalar-encoded text.
    const turns = turnRequests(fixture);
    expect(turns).toHaveLength(4);
    for (const index of [1, 3]) {
      expect(JSON.stringify(turns[index]!.body)).toContain('web_fetch field \\"bad&quot;field\\" is not allowed');
    }

    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    client = undefined;

    expect((endedLogLines(fixture.home, sessionId) as any[]).filter((record) => record.type === "tool_display_output")).toHaveLength(2);

    const replay = await reloadSession(fixture, sessionId);
    reloaded = replay.client;
    expectPlain(updatesFor(replay.messages, "call_fetch_quote"));
    expectPlain(updatesFor(replay.messages, "par_fetch"));
  } finally {
    await client?.close();
    await reloaded?.close();
    fixture.close();
  }
}, TIMEOUT);

test("FXC-2938: ACP live tool_call and session/load replay hide the secrets of a web_fetch URL with a later :// and keep a valid @ path", async () => {
  // A denied domain never reaches the network, and the tool call still shows its URL.
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => chatSse(model, [
      {
        delta: {
          role: "assistant",
          tool_calls: [
            { id: "call_cb", url: "user:SECRET@example.com/v1?cb=https://other.com" },
            { id: "call_next", url: "https:/example.com/v1?token=SECRET&next=https://other.com" },
            { id: "call_user", url: "user:SECRET://ss@example.com/v1" },
            { id: "call_path", url: "https://example.com/@user/post" },
            { id: "call_pass", url: "https://user:pass?token=x@host/" },
          ].map((call, index) => ({
            index,
            id: call.id,
            type: "function",
            function: { name: "web_fetch", arguments: JSON.stringify({ url: call.url, prompt: "extract" }) },
          })),
        },
        finish_reason: null,
      },
      { delta: {}, finish_reason: "tool_calls" },
    ]),
    (model) => configuredCompletion(model, "FXC2938_ACP_DONE"),
  ]));
  (fixture.settings as any).permission = {
    web_fetch: { "domain:example.com": "deny", "domain:other.com": "deny" },
  };
  fixture.save();
  const calls = [
    { id: "call_cb", shown: "[redacted]@example.com/v1?cb=https://other.com" },
    { id: "call_next", shown: "https:/example.com/v1?token=[redacted]" },
    { id: "call_user", shown: "[redacted]@example.com/v1" },
    { id: "call_path", shown: "https://example.com/@user/post" },
    { id: "call_pass", shown: "https://user:[redacted]?token=[redacted]" },
  ];
  const toolCalls = (messages: any[]) =>
    messages.filter((n: any) => n.params?.update?.sessionUpdate === "tool_call").map((n: any) => n.params.update);
  const expectShown = (messages: any[]) => {
    const updates = toolCalls(messages);
    expect(JSON.stringify(updates)).not.toContain("SECRET");
    for (const call of calls) {
      const shown = updates.filter((update: any) => update.toolCallId === call.id).map((update: any) => update.rawInput?.url);
      expect(shown).toContain(call.shown);
    }
  };

  let client: AcpClient | undefined;
  let reloaded: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const sessionId = await startAutoSession(client);

    const live = await runPrompt(client, "Fetch them all.", TIMEOUT);
    expect(live.promptResult.result.stopReason).toBe("end_turn");
    expectShown(live.messages);

    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    client = undefined;

    const replay = await reloadSession(fixture, sessionId);
    reloaded = replay.client;
    expectShown(replay.messages);
  } finally {
    await client?.close();
    await reloaded?.close();
    fixture.close();
  }
}, TIMEOUT);

test("FXC-2598: ACP live tool_call_update of a parallel batch's truncated invalid field shows the prepared text, not the plain cut", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => chatSse(model, [
      {
        delta: {
          role: "assistant",
          tool_calls: [
            { index: 0, id: "par_read", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) } },
            {
              index: 1,
              id: "par_fetch",
              type: "function",
              function: {
                name: "web_fetch",
                arguments: JSON.stringify({ url: "https://example.com", [`bad"field${"x".repeat(1400)}`]: 1 }),
              },
            },
          ],
        },
        finish_reason: null,
      },
      { delta: {}, finish_reason: "tool_calls" },
    ]),
    (model) => configuredCompletion(model, "FXC2598_ACP_DONE_2"),
  ]));
  // The smallest profile cap, so the failure text is cut as the prepared path cuts it.
  (fixture.settings as any).max_tool_result_bytes = 1024;
  fixture.save();
  writeFileSync(join(fixture.workspace, "a.txt"), "hello\n");
  const updatesFor = (messages: any[], id: string) =>
    messages
      .filter((n: any) => n.params?.update?.sessionUpdate === "tool_call_update" && n.params?.update?.toolCallId === id)
      .map((n: any) => JSON.stringify(n.params.update));

  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startAutoSession(client);

    const batch = await runPrompt(client, "Read and fetch.", TIMEOUT);
    expect(batch.promptResult.result.stopReason).toBe("end_turn");

    // The live update is the prepared text, the model's scalar-encoded
    // preview, as the sequential path sends it; the plain cut is not shown.
    const updates = updatesFor(batch.messages, "par_fetch");
    expect(updates.some((u) => u.includes("&quot;"))).toBe(true);
    expect(updates.some((u) => u.includes('bad\\"field'))).toBe(false);
    // The model still reads the scalar-encoded text.
    const turns = turnRequests(fixture);
    expect(turns).toHaveLength(2);
    expect(JSON.stringify(turns[1]!.body)).toContain("bad&quot;field");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

// A loaded session sends the toolbox menu its first request sent, so each
// request still starts with the whole request before it, and a skill added
// since arrives as a change note at the end of the turn
// (tests/tla/toolbox/Toolbox.tla MenuFixed and Informed).
test("ACP session/load sends the toolbox menu the session sent first and notes a skill added since", async () => {
  const answers = ["ACP_MENU_FIRST", "ACP_MENU_SECOND", "ACP_MENU_THIRD"];
  let turn = 0;
  const fixture = createConfiguredProviderFixture((body) => {
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    return configuredCompletion(body.model, answers[turn] ?? "done");
  });
  const changeNote = "The toolbox now holds something other than the toolbox menu above lists.";
  const writeSkill = (name: string) => {
    const dir = join(fixture.home, ".junket", "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} steps.\n---\n\n# ${name}\n`);
  };
  const withoutProviderOptions = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(withoutProviderOptions);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "providerOptions").map(([key, item]) => [key, withoutProviderOptions(item)]));
    }
    return value;
  };
  writeSkill("menu-first");
  let sessionId = "";
  let client: AcpClient | undefined;
  try {
    for (const [index, prompt] of ["First question.", "Second question.", "Third question."].entries()) {
      turn = index;
      if (index === 1) writeSkill("menu-added");
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await client.request("initialize", { protocolVersion: 1 }, 1);
      if (index === 0) {
        const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
        if (created.error) throw new Error(JSON.stringify(created));
        sessionId = created.result.sessionId;
      } else {
        const loaded = await client.request("session/load", { sessionId, cwd: fixture.workspace, mcpServers: [] }, 2) as any;
        if (loaded.error) throw new Error(JSON.stringify(loaded));
      }
      const answered = await runPrompt(client, prompt, TIMEOUT);
      expect(answered.promptResult.result.stopReason).toBe("end_turn");
      expect(client.stderr).toBe("");
      client.endStdin();
      expect(await client.waitForExit()).toBe(0);
      await client.close();
      client = undefined;
    }

    const requests = turnRequests(fixture).map((request) => request.body);
    expect(requests).toHaveLength(3);
    for (let i = 1; i < requests.length; i++) {
      expect(JSON.stringify(requests[i].tools)).toBe(JSON.stringify(requests[i - 1].tools));
      const earlier = requests[i - 1].messages.map((message: unknown) => JSON.stringify(withoutProviderOptions(message)));
      const later = requests[i].messages.slice(0, earlier.length).map((message: unknown) => JSON.stringify(withoutProviderOptions(message)));
      expect(later).toEqual(earlier);
    }
    expect(JSON.stringify(requests[0].messages)).not.toContain("menu-added");
    const noted = JSON.stringify(requests[1].messages.at(-1));
    expect(noted).toContain(changeNote);
    expect(noted.split("menu-added").length - 1).toBe(1);
    expect(JSON.stringify(requests[2].messages).split(changeNote).length - 1).toBe(1);
  } finally {
    await client?.close();
    fixture.close();
  }
}, 90000);
