// e2e-matrix
// `continueRecovery` when its save fails, when the continuation ends in a
// provider error, when the continuation compacts and then fails to save, and
// when a reload reads what the process kept. `acp.test.ts:3987-4416` drove
// these on the retired gateway route; every claim is about junket's own failed
// turn record, its continuation, and the history a reload reads, not the
// model's route (D-20). On a configured connection a title request carries one
// message, an auto-mode review rides as a `permission_decision` tool, and a
// stream error chunk throws `ProviderError`
// (`src/gateway/chat_completions_protocol.zig:709`) where the gateway's error
// event ended a provider_error finish. A provider's context refusal still
// compacts mid-turn because the configured transport keeps its detail and
// `isContextOverflow` matches it (`src/core/agent/stream_provider.zig:645-660`),
// as `compaction-policy.test.ts` proves on this route; the summary request is
// the one whose system prompt starts the compactor's own
// (`src/core/compactor/summarize.zig:181`). The failed-save hook fails the
// first turn commit in the process (`src/acp/prompt.zig:5141-5152`).
import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt, waitForCondition } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  promptText,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";
import { parseCompleteJsonlLines, sessionDir } from "./saved-sessions";

const TIMEOUT = 30_000;
const NOTICE = "Resuming from unexpected session interruption.";
const COMPACTION_SYSTEM_PROMPT = "You write compaction notes";

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// The compactor's summary request: its system prompt is its own, and it asks
/// no tool (`src/core/compactor/summarize.zig:181`).
function isSummary(body: any) {
  return (body.messages as any[]).some((message: any) =>
    message.role === "system"
    && typeof message.content === "string"
    && message.content.startsWith(COMPACTION_SYSTEM_PROMPT));
}

/// A title carries the prompt alone; a review is an auto-mode
/// `permission_decision` call; every other request goes to `reply` with the
/// text it carries.
function scripted(reply: (body: any, text: string) => Response | Promise<Response>) {
  return (body: any) => {
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    return reply(body, promptText(body));
  };
}

/// The conversation's requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here. A compaction's summary request is a conversation
/// request a crash waits on as `acp.test.ts` counted `gateway.requests`.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

function occurrenceCount(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
}

function sendContinueRecovery(client: AcpClient, id: number): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [], _meta: { fx: { continueRecovery: true } } },
  });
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

async function startAutoSession(client: AcpClient): Promise<string> {
  await client.request("initialize", { protocolVersion: 1 }, 1);
  const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
  await client.readLine(); // consume the session/update notification
  await client.request("session/set_mode", { modeId: "auto" }, 3);
  const sessionId = created.result?.sessionId as string;
  expect(sessionId).toBeTruthy();
  return sessionId;
}

/// A Chat Completions stream sent as given: one data chunk per entry.
function chatSse(model: string, chunks: Array<Record<string, unknown>>) {
  return new Response(
    chunks.map(chunk => `data: ${JSON.stringify({ id: "chat-local", model, ...chunk })}\n\n`).join("") +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

/// The continuation's reply fails inside a tool call: the partial call arrives,
/// then an error chunk. Chat Completions has no error finish; the error chunk
/// itself throws `ProviderError` (`src/gateway/chat_completions_protocol.zig:709`).
function rejectedContinuation(model: string) {
  return chatSse(model, [
    {
      choices: [{
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [{
            index: 0,
            id: "search_open",
            type: "function",
            function: { name: "provider_publish", arguments: "" },
          }],
        },
        finish_reason: null,
      }],
    },
    {
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, function: { arguments: "{\"query\":" } }] },
        finish_reason: null,
      }],
    },
    { error: { code: "invalid_request_error", message: "rejected continuation" } },
  ]);
}

/// The request that fails before any text or tool call.
function rejectedRequest(model: string) {
  return chatSse(model, [
    { error: { code: "invalid_request_error", message: "rejected" } },
  ]);
}

/// The provider's context refusal, which junket reads as an overflow and
/// compacts for (`src/core/agent/stream_provider.zig:645-660`).
function contextOverflow() {
  return new Response(
    JSON.stringify({ error: { message: "AI_APICallError: Your input exceeds the context window of this model." } }),
    { status: 400, headers: { "content-type": "application/json" } },
  );
}

/// Starts an junket session over ACP, sends `prompt`, and kills junket with
/// SIGKILL once the fixture has `requests` more conversation requests, as a
/// crash stops the turn.
async function crashAcpTurn(
  fixture: Fixture,
  prompt: string,
  requests: number,
  before?: string,
): Promise<string> {
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    const sessionId = await startAutoSession(client);
    if (before !== undefined) {
      expect((await runPrompt(client, before, TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
    }
    const sent = turnRequests(fixture).length;
    sendPrompt(client, 40, prompt);
    await waitForCondition("the stopped turn's requests", () => turnRequests(fixture).length === sent + requests, TIMEOUT);
    const exited = client.waitForExit();
    client.kill("SIGKILL");
    await exited;
    expect(client.signalCode).toBe("SIGKILL");
    return sessionId;
  } catch (err) {
    await client.close();
    throw err;
  }
}

async function loadAcpSession(
  fixture: Fixture,
  sessionId: string,
  env: Record<string, string | undefined> = {},
): Promise<AcpClient> {
  const client = await AcpClient.create({ cwd: fixture.workspace, env: { ...fixture.env, ...env } });
  await client.request("initialize", { protocolVersion: 1 }, 10);
  const loaded = await client.request("session/load", { sessionId, cwd: fixture.workspace, mcpServers: [] }, 11) as any;
  expect(loaded.error).toBeUndefined();
  return client;
}

async function continueRecovery(client: AcpClient, id: number): Promise<any> {
  sendContinueRecovery(client, id);
  return readResponse(client, id, TIMEOUT);
}

/// Loads the session, continues its stopped turn, and kills junket with
/// SIGKILL once `ready()` holds, as a crash stops the continuation too.
async function crashAcpContinuation(
  fixture: Fixture,
  sessionId: string,
  ready: () => boolean,
): Promise<void> {
  const client = await loadAcpSession(fixture, sessionId);
  try {
    sendContinueRecovery(client, 41);
    await waitForCondition("the continuation's requests", ready, TIMEOUT);
    const exited = client.waitForExit();
    client.kill("SIGKILL");
    await exited;
    expect(client.signalCode).toBe("SIGKILL");
  } finally {
    if (client.isRunning()) await client.close();
  }
}

/// Sends one prompt in the same process and one after a reload, and returns
/// both request bodies: the history junket keeps and the one a reload reads.
async function liveAndReloadedBodies(
  fixture: Fixture,
  sessionId: string,
  client: AcpClient,
): Promise<{ live: any; reloaded: any }> {
  sendPrompt(client, 30, "ACP follow-up in the same process");
  expect(((await readResponse(client, 30, TIMEOUT)) as any).result.stopReason).toBe("end_turn");
  const live = turnRequests(fixture).at(-1)!.body;
  expect(client.stderr).toBe("");
  await client.close();
  const reloaded = await loadAcpSession(fixture, sessionId);
  try {
    sendPrompt(reloaded, 31, "ACP follow-up after the reload");
    expect(((await readResponse(reloaded, 31, TIMEOUT)) as any).result.stopReason).toBe("end_turn");
    expect(reloaded.stderr).toBe("");
    return { live, reloaded: turnRequests(fixture).at(-1)!.body };
  } finally {
    await reloaded.close();
  }
}

for (const steps of ["no finished step", "a finished step"]) {
  const withStep = steps === "a finished step";
  for (const reload of [false, true]) {
    test(
      `ACP continueRecovery whose save fails can be sent again ${reload ? "after a reload" : "in the same process"}, with ${steps}`,
      async () => {
        const prompt = "ACP retried-continuation prompt";
        let stoppedRequests = 0;
        const fixture = createConfiguredProviderFixture(scripted((body, text) => {
          if (text.includes(NOTICE)) return configuredCompletion(body.model, "ACP_CONTINUED_OK");
          stoppedRequests += 1;
          if (withStep && stoppedRequests === 1) return configuredToolCompletion(body.model, "read_file", { path: "notes.txt" }, "call_notes_1");
          return new Promise<Response>(() => {});
        }));
        writeFileSync(join(fixture.workspace, "notes.txt"), "ACP_STOPPED_TOOL_EVIDENCE");
        let client: AcpClient | null = null;
        try {
          const sessionId = await crashAcpTurn(fixture, prompt, withStep ? 2 : 1);
          // The new process's first turn commit, the continued turn's, fails
          // as a full disk fails it (`src/acp/prompt.zig:5141-5152`).
          client = await loadAcpSession(fixture, sessionId, { JUNKET_TEST_ACP_COMMIT_FAIL: "1" });
          const failed = await continueRecovery(client, 12);
          expect(failed.error?.message).toContain("Session could not be saved");
          if (reload) {
            await client.close();
            client = await loadAcpSession(fixture, sessionId);
          }
          const sent = turnRequests(fixture).length;
          const resumed = await continueRecovery(client, 13);
          expect(resumed.error).toBeUndefined();
          expect(resumed.result.stopReason).toBe("end_turn");
          expect(turnRequests(fixture)).toHaveLength(sent + 1);
          const body = turnRequests(fixture).at(-1)!.body;
          const text = promptText(body);
          expect(occurrenceCount(text, prompt)).toBe(1);
          expect(occurrenceCount(text, NOTICE)).toBe(1);
          expect(text.includes("ACP_STOPPED_TOOL_EVIDENCE")).toBe(withStep);
          expect(client.stderr).toBe("");
        } finally {
          await client?.close();
          fixture.close();
        }
      },
      TIMEOUT * 3,
    );
  }

  test(
    `ACP continueRecovery that ends in a JSON-RPC error, with ${steps}, keeps the turn as failed with its work, live and after a reload`,
    async () => {
      const prompt = "ACP prompt whose continuation fails";
      let stoppedRequests = 0;
      let continued = 0;
      const fixture = createConfiguredProviderFixture(scripted((body, text) => {
        if (text.includes("ACP follow-up")) return configuredCompletion(body.model, "ACP_FOLLOW_UP_OK");
        if (text.includes(NOTICE)) {
          continued += 1;
          // The continuation's stream fails inside a tool call, so the prompt
          // ends with a JSON-RPC error after the notice.
          return rejectedContinuation(body.model);
        }
        stoppedRequests += 1;
        if (withStep && stoppedRequests === 1) return configuredToolCompletion(body.model, "read_file", { path: "notes.txt" }, "call_notes_1");
        return new Promise<Response>(() => {});
      }));
      writeFileSync(join(fixture.workspace, "notes.txt"), "ACP_STOPPED_TOOL_EVIDENCE");
      let client: AcpClient | null = null;
      try {
        const sessionId = await crashAcpTurn(fixture, prompt, withStep ? 2 : 1);
        client = await loadAcpSession(fixture, sessionId);
        const failed = await continueRecovery(client, 12);
        expect(failed.error).toBeDefined();
        expect(continued).toBe(1);
        // The continued turn did work, so it ends as failed with that work,
        // and nothing is left to continue.
        const again = await continueRecovery(client, 13);
        expect(again.error?.message).toBe("No interrupted turn to resume");
        sendPrompt(client, 14, "ACP follow-up in the same process");
        const live = await readResponse(client, 14, TIMEOUT) as any;
        expect(live.result.stopReason).toBe("end_turn");
        const liveBody = promptText(turnRequests(fixture).at(-1)!.body);
        expect(occurrenceCount(liveBody, prompt)).toBe(1);
        expect(occurrenceCount(liveBody, "ACP_STOPPED_TOOL_EVIDENCE")).toBe(withStep ? 1 : 0);
        expect(client.stderr).toBe("");
        await client.close();

        // A reload reads the same history the process kept.
        client = await loadAcpSession(fixture, sessionId);
        sendPrompt(client, 15, "ACP follow-up after the reload");
        const reloaded = await readResponse(client, 15, TIMEOUT) as any;
        expect(reloaded.result.stopReason).toBe("end_turn");
        const reloadedBody = promptText(turnRequests(fixture).at(-1)!.body);
        for (const text of [prompt, NOTICE, "ACP_STOPPED_TOOL_EVIDENCE"]) {
          expect(occurrenceCount(reloadedBody, text), text).toBe(occurrenceCount(liveBody, text));
        }
        expect(client.stderr).toBe("");
      } finally {
        await client?.close();
        fixture.close();
      }
    },
    TIMEOUT * 3,
  );

  test(
    `ACP keeps a stopped turn whose continuation failed to save, with ${steps}, when the same prompt follows and the session reloads`,
    async () => {
      const prompt = "ACP same-text prompt after a failed continuation";
      const after = "ACP prompt after the reload";
      let stoppedRequests = 0;
      // What the model answers once the stopped turn's own requests are sent.
      let reply = "ACP_CONTINUED_OK";
      const fixture = createConfiguredProviderFixture(scripted((body, text) => {
        if (text.includes(after)) return configuredCompletion(body.model, "ACP_AFTER_RELOAD_OK");
        stoppedRequests += 1;
        if (withStep && stoppedRequests === 1) return configuredToolCompletion(body.model, "read_file", { path: "notes.txt" }, "call_notes_1");
        if (stoppedRequests <= (withStep ? 2 : 1)) return new Promise<Response>(() => {});
        return configuredCompletion(body.model, reply);
      }));
      writeFileSync(join(fixture.workspace, "notes.txt"), "ACP_STOPPED_TOOL_EVIDENCE");
      let client: AcpClient | null = null;
      try {
        const sessionId = await crashAcpTurn(fixture, prompt, withStep ? 2 : 1);
        client = await loadAcpSession(fixture, sessionId, { JUNKET_TEST_ACP_COMMIT_FAIL: "1" });
        const failed = await continueRecovery(client, 12);
        expect(failed.error?.message).toContain("Session could not be saved");
        // The user sends the stopped turn's prompt again instead.
        reply = "ACP_SAME_TEXT_OK";
        sendPrompt(client, 13, prompt);
        const same = await readResponse(client, 13, TIMEOUT) as any;
        expect(same.result.stopReason).toBe("end_turn");
        await client.close();

        client = await loadAcpSession(fixture, sessionId);
        sendPrompt(client, 14, after);
        const next = await readResponse(client, 14, TIMEOUT) as any;
        expect(next.result.stopReason).toBe("end_turn");
        // The model reads the stopped turn, its step, and the same prompt after it.
        const text = promptText(turnRequests(fixture).at(-1)!.body);
        expect(occurrenceCount(text, prompt)).toBe(2);
        expect(occurrenceCount(text, "ACP_STOPPED_TOOL_EVIDENCE")).toBe(withStep ? 1 : 0);
        expect(occurrenceCount(text, "ACP_SAME_TEXT_OK")).toBe(1);
        expect(client.stderr).toBe("");
      } finally {
        await client?.close();
        fixture.close();
      }
    },
    TIMEOUT * 3,
  );

  for (const then of ["a follow-up", "a second continueRecovery"]) test(
    `ACP continueRecovery that compacts and then fails to save, with ${steps}, then ${then}, keeps the history a reload reads`,
    async () => {
      const first = "ACP turn before the stopped one";
      const prompt = "ACP stopped turn that may read big.md";
      let continued = 0;
      let stoppedRequests = 0;
      const fixture = createConfiguredProviderFixture(scripted((body, text) => {
        if (isSummary(body)) return configuredCompletion(body.model, "ACP_COMPACTED_SUMMARY");
        if (text.includes("ACP follow-up")) return configuredCompletion(body.model, "ACP_FOLLOW_UP_OK");
        if (text.includes(NOTICE)) {
          continued += 1;
          // The continued turn's first request overflows the context, so it
          // compacts (`src/core/agent/stream_provider.zig:645-660`).
          if (continued === 1) return contextOverflow();
          return configuredCompletion(body.model, "ACP_CONTINUED_OK");
        }
        if (text.includes(prompt)) {
          stoppedRequests += 1;
          if (withStep && stoppedRequests === 1) return configuredToolCompletion(body.model, "read_file", { path: "big.md" }, "call_big_1");
          return new Promise<Response>(() => {});
        }
        return configuredCompletion(body.model, "ACP_FIRST_OK");
      }));
      writeFileSync(join(fixture.workspace, "big.md"), "context padding line ".repeat(400));
      let client: AcpClient | null = null;
      try {
        const sessionId = await crashAcpTurn(fixture, prompt, withStep ? 2 : 1, first);
        client = await loadAcpSession(fixture, sessionId, { JUNKET_TEST_ACP_COMMIT_FAIL: "1" });
        const failed = await continueRecovery(client, 12);
        expect(failed.error?.message).toContain("Session could not be saved");
        expect(continued).toBe(2);
        // The failed continuation leaves a superseded turn, so the log is read as it is.
        const log = parseCompleteJsonlLines<{ kind?: string }>(readFileSync(join(sessionDir(fixture.home, sessionId), "log.jsonl"), "utf8"));
        expect(log.some((line) => line.kind === "compacted")).toBe(true);
        if (then === "a second continueRecovery") {
          // The stopped turn stands again, whole, and this time it finishes.
          const again = await continueRecovery(client, 20);
          expect(again.error).toBeUndefined();
          expect(again.result.stopReason).toBe("end_turn");
          expect(continued).toBe(3);
        }
        sendPrompt(client, 13, "ACP follow-up in the same process");
        const live = await readResponse(client, 13, TIMEOUT) as any;
        expect(live.result.stopReason).toBe("end_turn");
        const liveBody = promptText(turnRequests(fixture).at(-1)!.body);
        expect(client.stderr).toBe("");
        await client.close();

        // A reload reads the same history the process kept.
        client = await loadAcpSession(fixture, sessionId);
        sendPrompt(client, 14, "ACP follow-up after the reload");
        const reloaded = await readResponse(client, 14, TIMEOUT) as any;
        expect(reloaded.result.stopReason).toBe("end_turn");
        const reloadedBody = promptText(turnRequests(fixture).at(-1)!.body);
        for (const text of ["ACP_COMPACTED_SUMMARY", prompt, "context padding line", first, NOTICE, "ACP_CONTINUED_OK"]) {
          expect(occurrenceCount(reloadedBody, text), text).toBe(occurrenceCount(liveBody, text));
        }
        // The stopped prompt stays in the model's history.
        expect(occurrenceCount(liveBody, prompt)).toBe(1);
        expect(client.stderr).toBe("");
      } finally {
        await client?.close();
        fixture.close();
      }
    },
    TIMEOUT * 4,
  );
}

test(
  "ACP continueRecovery of a turn that crashed twice, which compacts and then fails to save, keeps both runs' steps live and after a reload",
  async () => {
    const prompt = "ACP stopped turn that crashes twice";
    let run = 1;
    let requests = 0;
    const fixture = createConfiguredProviderFixture(scripted((body, text) => {
      if (isSummary(body)) return configuredCompletion(body.model, "ACP_COMPACTED_SUMMARY");
      if (text.includes("ACP follow-up")) return configuredCompletion(body.model, "ACP_FOLLOW_UP_OK");
      if (!text.includes(prompt)) return configuredCompletion(body.model, "ACP_FIRST_OK");
      requests += 1;
      if (run < 3) {
        if (requests > 1) return new Promise<Response>(() => {});
        return configuredToolCompletion(body.model, "read_file", { path: run === 1 ? "first.txt" : "second.txt" }, `call_run_${run}`);
      }
      // The third run's first request overflows the context, so it compacts.
      if (requests === 1) return contextOverflow();
      return configuredCompletion(body.model, "ACP_CONTINUED_OK");
    }));
    writeFileSync(join(fixture.workspace, "first.txt"), "ACP_FIRST_RUN_STEP " + "pad ".repeat(400));
    writeFileSync(join(fixture.workspace, "second.txt"), "ACP_SECOND_RUN_STEP " + "pad ".repeat(400));
    let client: AcpClient | null = null;
    try {
      const sessionId = await crashAcpTurn(fixture, prompt, 2, "ACP turn before the stopped one");
      run = 2;
      requests = 0;
      await crashAcpContinuation(fixture, sessionId, () => requests >= 2);
      run = 3;
      requests = 0;
      client = await loadAcpSession(fixture, sessionId, { JUNKET_TEST_ACP_COMMIT_FAIL: "1" });
      const failed = await continueRecovery(client, 12);
      expect(failed.error?.message).toContain("Session could not be saved");
      const log = parseCompleteJsonlLines<{ kind?: string }>(readFileSync(join(sessionDir(fixture.home, sessionId), "log.jsonl"), "utf8"));
      expect(log.some((line) => line.kind === "compacted")).toBe(true);
      const bodies = await liveAndReloadedBodies(fixture, sessionId, client);
      client = null;
      const live = promptText(bodies.live);
      const reloaded = promptText(bodies.reloaded);
      // Both runs' steps stay in the stopped turn, and a reload reads them as junket kept them.
      expect(occurrenceCount(live, "ACP_FIRST_RUN_STEP")).toBe(1);
      expect(occurrenceCount(live, "ACP_SECOND_RUN_STEP")).toBe(1);
      for (const text of ["ACP_COMPACTED_SUMMARY", prompt, "ACP_FIRST_RUN_STEP", "ACP_SECOND_RUN_STEP"]) {
        expect(occurrenceCount(reloaded, text), text).toBe(occurrenceCount(live, text));
      }
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 4,
);

test(
  "ACP continueRecovery of a turn that compacted before it crashed, which compacts again and then fails to save, keeps the earlier cut live and after a reload",
  async () => {
    const prompt = "ACP stopped turn that compacted before it crashed";
    let stoppedRequests = 0;
    let continued = 0;
    const fixture = createConfiguredProviderFixture(scripted((body, text) => {
      if (isSummary(body)) return configuredCompletion(body.model, "ACP_COMPACTED_SUMMARY");
      if (text.includes("ACP follow-up")) return configuredCompletion(body.model, "ACP_FOLLOW_UP_OK");
      if (text.includes(NOTICE)) {
        continued += 1;
        // The continuation's first request overflows the context, so it compacts again.
        return continued === 1 ? contextOverflow() : configuredCompletion(body.model, "ACP_CONTINUED_OK");
      }
      if (!text.includes(prompt)) return configuredCompletion(body.model, "ACP_FIRST_OK");
      stoppedRequests += 1;
      if (stoppedRequests <= 3) {
        const name = ["one.txt", "two.txt", "three.txt"][stoppedRequests - 1]!;
        return configuredToolCompletion(body.model, "read_file", { path: name }, `call_cut_${stoppedRequests}`);
      }
      // The fourth request overflows, so the turn compacts before it crashes.
      if (stoppedRequests === 4) return contextOverflow();
      return new Promise<Response>(() => {});
    }));
    for (const [name, marker] of [["one.txt", "ACP_CUT_STEP_ONE"], ["two.txt", "ACP_CUT_STEP_TWO"], ["three.txt", "ACP_CUT_STEP_THREE"]]) {
      writeFileSync(join(fixture.workspace, name!), `${marker} ` + "pad ".repeat(600));
    }
    let client: AcpClient | null = null;
    try {
      const sessionId = await crashAcpTurn(fixture, prompt, 6, "ACP turn before the stopped one");
      expect(stoppedRequests).toBe(5);
      client = await loadAcpSession(fixture, sessionId, { JUNKET_TEST_ACP_COMMIT_FAIL: "1" });
      const failed = await continueRecovery(client, 12);
      expect(failed.error?.message).toContain("Session could not be saved");
      expect(continued).toBe(2);
      const bodies = await liveAndReloadedBodies(fixture, sessionId, client);
      client = null;
      // A reload reads the stopped turn with the cut junket's history had, not whole.
      for (const text of ["ACP_COMPACTED_SUMMARY", prompt, "ACP_CUT_STEP_ONE", "ACP_CUT_STEP_TWO", "ACP_CUT_STEP_THREE"]) {
        expect(occurrenceCount(promptText(bodies.reloaded), text), text).toBe(occurrenceCount(promptText(bodies.live), text));
      }
      // Equal counts must not both be zero: the stopped prompt stays in both histories.
      expect(occurrenceCount(promptText(bodies.live), prompt)).toBe(1);
      expect(occurrenceCount(promptText(bodies.reloaded), prompt)).toBe(1);
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 4,
);

test(
  "ACP continueRecovery after a new prompt fails at its first request continues the stopped turn as one turn, live and after a reload",
  async () => {
    const prompt = "ACP stopped turn before a failed prompt";
    const failing = "ACP prompt whose request fails";
    let stoppedRequests = 0;
    const fixture = createConfiguredProviderFixture(scripted((body, text) => {
      if (text.includes("ACP follow-up")) return configuredCompletion(body.model, "ACP_FOLLOW_UP_OK");
      if (text.includes(NOTICE)) return configuredCompletion(body.model, "ACP_CONTINUED_OK");
      // The provider rejects the new prompt's first request, so junket drops that turn.
      if (text.includes(failing)) return rejectedRequest(body.model);
      stoppedRequests += 1;
      if (stoppedRequests === 1) return configuredToolCompletion(body.model, "read_file", { path: "notes.txt" }, "call_notes_1");
      return new Promise<Response>(() => {});
    }));
    writeFileSync(join(fixture.workspace, "notes.txt"), "ACP_STOPPED_TOOL_EVIDENCE");
    let client: AcpClient | null = null;
    try {
      const sessionId = await crashAcpTurn(fixture, prompt, 2);
      client = await loadAcpSession(fixture, sessionId);
      sendPrompt(client, 12, failing);
      const failed = await readResponse(client, 12, TIMEOUT) as any;
      expect(failed.error).toBeDefined();
      const resumed = await continueRecovery(client, 13);
      expect(resumed.error).toBeUndefined();
      expect(resumed.result.stopReason).toBe("end_turn");
      const bodies = await liveAndReloadedBodies(fixture, sessionId, client);
      client = null;
      const live = promptText(bodies.live);
      const reloaded = promptText(bodies.reloaded);
      // The model reads the stopped prompt once, with its step and the continued reply.
      expect(occurrenceCount(live, prompt)).toBe(1);
      for (const text of [prompt, "ACP_STOPPED_TOOL_EVIDENCE", "ACP_CONTINUED_OK", failing]) {
        expect(occurrenceCount(reloaded, text), text).toBe(occurrenceCount(live, text));
      }
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 3,
);

test(
  "ACP loads a session whose continued turn compacted inside and finished",
  async () => {
    const prompt = "ACP stopped turn that compacts when it goes on";
    let continued = 0;
    let stoppedRequests = 0;
    const fixture = createConfiguredProviderFixture(scripted((body, text) => {
      if (isSummary(body)) return configuredCompletion(body.model, "ACP_COMPACTED_SUMMARY");
      if (text.includes(NOTICE)) {
        continued += 1;
        if (continued === 1) return contextOverflow();
        return configuredCompletion(body.model, "ACP_CONTINUED_AFTER_COMPACTION");
      }
      if (text.includes(prompt)) {
        stoppedRequests += 1;
        if (stoppedRequests === 1) return configuredToolCompletion(body.model, "read_file", { path: "big.md" }, "call_big_1");
        return new Promise<Response>(() => {});
      }
      return configuredCompletion(body.model, "ACP_FIRST_OK");
    }));
    writeFileSync(join(fixture.workspace, "big.md"), "context padding line ".repeat(400));
    let client: AcpClient | null = null;
    try {
      const sessionId = await crashAcpTurn(fixture, prompt, 2, "ACP turn before the stopped one");
      client = await loadAcpSession(fixture, sessionId);
      const resumed = await continueRecovery(client, 12);
      expect(resumed.result.stopReason).toBe("end_turn");
      await client.close();

      // The load replays the whole session, past the compaction inside the turn.
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await client.request("initialize", { protocolVersion: 1 }, 20);
      const loaded = await client.request("session/load", { sessionId, cwd: fixture.workspace, mcpServers: [] }, 21) as any;
      expect(loaded.error).toBeUndefined();
      const replayed = client.rawLines.join("\n");
      expect(replayed).toContain(prompt);
      expect(replayed).toContain("ACP_CONTINUED_AFTER_COMPACTION");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 3,
);
