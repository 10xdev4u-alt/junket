// e2e-matrix
// ACP /compact on a configured connection: the summary request follows the
// conversation turns without gateway trace headers, empty or uncompactable
// sessions are refused without touching history, the saved-thinking note
// appears only for OpenAI and Anthropic models and only as a notice when the
// client accepts notices, a rerun stays an ordinary prompt, cancel and steer
// stop and reject cleanly, PreCompact and PostCompact hooks run with the manual
// trigger, and a failed summary request answers -32603 and leaves history
// untouched. `acp.test.ts:3135-3613` drove these on the retired gateway route;
// every claim is about the command, hooks, notices and history, not the model's
// route (D-20). Configured connections do not send the gateway's agent trace
// headers (`src/gateway/host_stream_provider.zig:194-200`), and a non-gateway
// provider does not fall back to another model family when a summary fails
// (`src/core/compactor/model.zig:185-190`).
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runFx } from "../evals/eval-helpers";
import { AcpClient, AcpReadTimeoutError, runPrompt } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";
import { FAKE_GATEWAY_MODEL } from "./tmux-helpers";

const TIMEOUT = 30_000;
const COMPACTION_SYSTEM_PROMPT = "You write compaction notes";

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// The compactor's summary request: its system prompt is its own, and it asks
/// no tool (`src/core/compactor/summarize.zig:181`).
function isSummary(body: any) {
  // After the conversation a chat-completions summary request appends the
  // compactor's prompt as the final user message
  // (`src/core/compactor/summarize.zig:677-690`); a written-out summary
  // request carries it as the system prompt instead.
  return (body.messages as any[]).some((message: any) =>
    typeof message.content === "string"
    && message.content.startsWith(COMPACTION_SYSTEM_PROMPT));
}

/// One scripted reply per conversation step; the title carries the prompt
/// alone and is answered without taking a step, and an auto-mode review is
/// answered clear.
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

/// The conversation's requests: the prompt's, one after each tool call, and a
/// compaction's summary request. A title carries one message, and a review
/// rides as a `permission_decision` call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

/// Selects a model declared by the fixture's configured provider at the
/// source's 128,000-token context window.
function useModel(fixture: Fixture, model: string) {
  (fixture.settings.models as Record<string, string>).local = model;
  (fixture.settings.providers.local.model_metadata as Record<string, any>)[model] = {
    context_window: 128_000,
    supports_tool_use: true,
  };
  fixture.save();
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

async function startNoticeSession(client: AcpClient, cwd: string, clientCapabilities: Record<string, unknown>) {
  const init = await client.request("initialize", { protocolVersion: 1, clientCapabilities }, 1) as any;
  expect(init.error).toBeUndefined();
  const created = await client.request("session/new", { cwd, mcpServers: [] }, 2) as any;
  expect(created.error).toBeUndefined();
  await client.readLine(); // consume the session/update notification
  await client.request("session/set_mode", { modeId: "auto" }, 3);
}

function noticeUpdates(messages: any[]) {
  const updates = messages.map((message) => message.params?.update).filter(Boolean);
  return {
    messages: updates
      .filter((update) => update.sessionUpdate === "agent_message_chunk")
      .map((update) => ({ text: update.content?.text as string, messageId: update.messageId as string })),
    notices: updates
      .filter((update) => update.sessionUpdate === "notice")
      .map((update) => ({ severity: update.severity, title: update.title })),
  };
}

async function noticeTurn(client: AcpClient, text: string) {
  const { promptResult, messages } = await runPrompt(client, text, TIMEOUT);
  expect(promptResult.error).toBeUndefined();
  return { stopReason: promptResult.result.stopReason as string, ...noticeUpdates(messages) };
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

/// Turns on hooks in the profile and trusts the workspace's `.junket/hooks.json`,
/// as a person does, so the ACP session runs these compaction hooks.
async function trustCompactHooks(fixture: Fixture, hooks: Record<string, unknown>) {
  Object.assign(fixture.settings, { experimental: { hooks: true } });
  fixture.save();
  mkdirSync(join(fixture.workspace, ".junket"), { recursive: true });
  writeFileSync(join(fixture.workspace, ".junket", "hooks.json"), JSON.stringify({ hooks }));
  const trusted = await runFx(["hook", "trust"], {
    cwd: fixture.workspace,
    env: { HOME: fixture.home, AI_AGENT: undefined, JUNKET_SOUND: "0" },
    timeoutMs: TIMEOUT,
  });
  expect(trusted.code).toBe(0);
}

test(
  "ACP /compact sends the summary request as a conversation turn without gateway trace headers",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      (model) => configuredToolCompletion(model, "read_file", { path: "notes.txt" }, "compact_trace_read"),
      (model) => configuredCompletion(model, "Read notes.txt."),
      (model) => configuredCompletion(model, "Second reply."),
      (model) => configuredCompletion(model, "Condensed notes from reading notes.txt."),
    ]));
    let client: AcpClient | undefined;
    try {
      writeFileSync(join(fixture.workspace, "notes.txt"), "ACP_COMPACT_TRACE_LINE\n".repeat(3_500));
      (fixture.settings.providers.local.model_metadata as Record<string, any>)["local-model"].context_window = 128_000;
      fixture.save();
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSession(client);
      expect((await runPrompt(client, "Read notes.txt.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
      expect((await runPrompt(client, "Short follow-up.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(3);

      const compact = await runPrompt(client, "/compact", TIMEOUT);
      expect(compact.promptResult.error).toBeUndefined();
      expect(turnRequests(fixture)).toHaveLength(4);
      const summary = turnRequests(fixture)[3]!;
      expect(JSON.stringify(summary.body)).toContain(COMPACTION_SYSTEM_PROMPT);
      // The gateway route names the main agent in its trace headers
      // (`src/gateway/host_stream_provider.zig:194-200`); a configured
      // connection sends none of them (D-20).
      expect({
        session: summary.headers["x-session-id"] ?? null,
        trace: summary.headers["x-ai-trace-id"] ?? null,
        kind: summary.headers["x-ai-trace-kind"] ?? null,
        parent: summary.headers["x-ai-parent-trace-id"] ?? null,
      }).toEqual({ session: null, trace: null, kind: null, parent: null });
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP /compact rejects empty or uncompactable sessions without modifying history",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      (model) => configuredCompletion(model, "Short reply."),
      (model) => configuredCompletion(model, "Follow-up reply."),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSession(client);

      const emptyCompact = await runPrompt(client, "/compact", TIMEOUT);
      expect(emptyCompact.promptResult.error?.code).toBe(-32600);
      expect(emptyCompact.promptResult.error?.message).toBe("No context to compact.");
      expect(turnRequests(fixture)).toHaveLength(0);

      expect((await runPrompt(client, "Hello.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
      const tinyCompact = await runPrompt(client, "/compact", TIMEOUT);
      expect(tinyCompact.promptResult.error?.code).toBe(-32600);
      expect(tinyCompact.promptResult.error?.message).toBe("No context to compact.");
      expect(turnRequests(fixture)).toHaveLength(1);
      // Nothing compacts, so nothing can drop: no note about saved thinking.
      expect(JSON.stringify(tinyCompact.messages)).not.toContain("saved thinking");

      // Next turn still sends the untouched first turn without compaction or /compact.
      expect((await runPrompt(client, "Still here?", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(2);
      const next = JSON.stringify(turnRequests(fixture)[1]!.body);
      expect(next).toContain("Short reply.");
      expect(next).not.toContain("compacted_conversation");
      expect(next).not.toContain("\"/compact\"");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

for (const { model, notices } of [
  { model: FAKE_GATEWAY_MODEL, notices: true },
  { model: FAKE_GATEWAY_MODEL, notices: false },
  { model: "google/gemini-3-flash", notices: true },
]) {
  test(
    `ACP /compact on ${model} ${notices ? "with" : "without"} client notices notes the saved thinking only for OpenAI and Anthropic models, and never to the model`,
    async () => {
      const note = `Compaction can drop the saved thinking of ${model}, so the next reply may miss some context. Stop this prompt to cancel.`;
      const fixture = createConfiguredProviderFixture(scripted([
        (replyModel) => configuredToolCompletion(replyModel, "read_file", { path: "notes.txt" }, "compact_note_read"),
        (replyModel) => configuredCompletion(replyModel, "Read notes.txt."),
        (replyModel) => configuredCompletion(replyModel, "Second reply."),
        (replyModel) => configuredCompletion(replyModel, "Condensed notes from reading notes.txt."),
        (replyModel) => configuredCompletion(replyModel, "ACP_AFTER_COMPACT_NOTE"),
      ]));
      let client: AcpClient | undefined;
      try {
        writeFileSync(join(fixture.workspace, "notes.txt"), "ACP_MANUAL_COMPACT_NOTE_LINE\n".repeat(3_500));
        useModel(fixture, model);
        client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
        await startNoticeSession(client, fixture.workspace, notices ? { session: { notices: {} } } : {});
        expect((await noticeTurn(client, "Read notes.txt.")).stopReason).toBe("end_turn");
        expect((await noticeTurn(client, "Short follow-up.")).stopReason).toBe("end_turn");

        const compact = await noticeTurn(client, "/compact");
        expect(compact.stopReason).toBe("end_turn");
        expect(turnRequests(fixture)).toHaveLength(4);
        const shown = [...compact.notices.map((notice) => notice.title), ...compact.messages.map((message) => message.text)];
        if (model === FAKE_GATEWAY_MODEL) {
          expect(shown).toEqual([note]);
          if (notices) expect(compact.notices).toEqual([{ severity: "info", title: note }]);
          else expect(compact.notices).toEqual([]);
        } else {
          expect(shown.join("\n")).not.toContain("saved thinking");
        }
        expect(JSON.stringify(turnRequests(fixture)[3]!.body)).not.toContain("saved thinking");

        expect((await noticeTurn(client, "Continue after compact.")).stopReason).toBe("end_turn");
        expect(JSON.stringify(turnRequests(fixture)[4]!.body)).not.toContain("saved thinking");
        expect(client.stderr).toBe("");
      } finally {
        await client?.close();
        fixture.close();
      }
    },
    TIMEOUT,
  );
}

test(
  "ACP /compact that names calls to rerun is an ordinary prompt, not a compaction",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      (model) => configuredCompletion(model, "Answered as a prompt."),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      const sessionId = await startAutoSession(client);

      // `_meta.fx.rerun` is a list of call ids on the wire.
      client.send({
        jsonrpc: "2.0",
        id: 40,
        method: "session/prompt",
        params: {
          sessionId,
          prompt: [{ type: "text", text: "/compact" }],
          _meta: { fx: { rerun: ["call-1"] } },
        },
      });
      const answer = await readUntilResponses(client, [40], TIMEOUT);
      expect(answer.responses.get(40)?.error).toBeUndefined();
      expect(answer.responses.get(40)?.result?.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(1);
      expect(JSON.stringify(turnRequests(fixture)[0]!.body)).toContain("/compact");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP session/cancel stops an in-flight /compact cleanly and rejects steered /compact",
  async () => {
    const firstArrived = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const compactArrived = Promise.withResolvers<void>();
    const releaseCompact = Promise.withResolvers<void>();
    let requestCount = 0;
    const fixture = createConfiguredProviderFixture(async (body) => {
      if (isReview(body)) {
        return configuredToolCompletion(body.model, "permission_decision", {
          decision: "clear",
          rationale: "fixture review",
        });
      }
      if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
      requestCount += 1;
      if (requestCount === 1) {
        firstArrived.resolve();
        await releaseFirst.promise;
        return configuredToolCompletion(body.model, "read_file", { path: "big.txt" }, "compact_read_1");
      }
      if (requestCount === 2) return configuredCompletion(body.model, "Read big.txt successfully.");
      if (requestCount === 3) return configuredCompletion(body.model, "Second turn complete.");
      if (requestCount === 4) {
        compactArrived.resolve();
        await releaseCompact.promise;
        return configuredCompletion(body.model, "Summary should be cancelled.");
      }
      return configuredCompletion(body.model, "Post-cancel follow-up.");
    });
    let client: AcpClient | undefined;
    try {
      writeFileSync(join(fixture.workspace, "big.txt"), "ACP_CANCEL_COMPACT_LINE\n".repeat(4_000));
      // The saved-thinking note names OpenAI and Anthropic models
      // (`src/gateway/vercel_model_policy.zig:85-100`), so the session runs on
      // the OpenAI id the source used.
      useModel(fixture, FAKE_GATEWAY_MODEL);
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      const sessionId = await startAutoSession(client);

      // Start a turn, hold its reply, and verify steering /compact is rejected.
      client.send({
        jsonrpc: "2.0",
        id: 30,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "Read big.txt." }] },
      });
      await firstArrived.promise;
      client.send({
        jsonrpc: "2.0",
        id: 31,
        method: "session/prompt",
        params: {
          sessionId,
          prompt: [{ type: "text", text: "/compact" }],
          _meta: { fx: { steer: true } },
        },
      });
      const steerResp = await readUntilResponses(client, [31], TIMEOUT);
      expect(steerResp.responses.get(31)?.error?.code).toBe(-32600);
      expect(steerResp.responses.get(31)?.error?.message).toBe("Compaction cannot steer a running turn");

      releaseFirst.resolve();
      const firstDone = await readUntilResponses(client, [30], TIMEOUT);
      expect(firstDone.responses.get(30)?.result?.stopReason).toBe("end_turn");

      // Add a second turn so turn 1 (with its large read_file tool call) is compacted.
      expect((await runPrompt(client, "Keep going.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");

      // Now run /compact; once the summary request reaches the fixture, verify
      // steering is rejected promptly, then cancel the compaction.
      client.send({
        jsonrpc: "2.0",
        id: 32,
        method: "session/prompt",
        params: { sessionId, prompt: [{ type: "text", text: "/compact" }] },
      });
      await compactArrived.promise;
      client.send({
        jsonrpc: "2.0",
        id: 34,
        method: "session/prompt",
        params: {
          sessionId,
          prompt: [{ type: "text", text: "Steer during compact" }],
          _meta: { fx: { steer: true } },
        },
      });
      const steerDuringCompact = await readUntilResponses(client, [34], TIMEOUT);
      expect(steerDuringCompact.responses.get(34)?.error?.code).toBe(-32600);
      expect(steerDuringCompact.responses.get(34)?.error?.message).toBe("Prompt already in progress");

      client.send({ jsonrpc: "2.0", id: 33, method: "session/cancel", params: { sessionId } });
      const cancelDone = await readUntilResponses(client, [32, 33], TIMEOUT);
      releaseCompact.resolve();
      expect(cancelDone.responses.get(32)?.result?.stopReason).toBe("cancelled");
      // The note came before the summary was asked for, so the cancel had it to act on.
      expect(noticeUpdates([...steerDuringCompact.messages, ...cancelDone.messages]).messages.map((message) => message.text)).toEqual([
        `Compaction can drop the saved thinking of ${FAKE_GATEWAY_MODEL}, so the next reply may miss some context. Stop this prompt to cancel.`,
      ]);

      // Session stays healthy after cancelled compaction and keeps uncompacted history.
      const followUp = await runPrompt(client, "Still working?", TIMEOUT);
      expect(followUp.promptResult.result.stopReason).toBe("end_turn");
      const followUpText = followUp.messages
        .filter((message) => message.params?.update?.sessionUpdate === "agent_message_chunk")
        .map((message) => message.params.update.content?.text ?? "")
        .join("");
      expect(followUpText).toContain("Post-cancel follow-up.");
      const last = JSON.stringify(turnRequests(fixture).at(-1)!.body);
      expect(last).toContain("Read big.txt successfully.");
      expect(last).not.toContain("compacted_conversation");
      expect(client.stderr).toBe("");
    } finally {
      releaseFirst.resolve();
      releaseCompact.resolve();
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP /compact that a PreCompact hook blocks sends the hook notice, answers -32600, and leaves history untouched",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      (model) => configuredToolCompletion(model, "read_file", { path: "big.txt" }, "compact_block_read"),
      (model) => configuredCompletion(model, "Read big.txt."),
      (model) => configuredCompletion(model, "Second reply."),
      (model) => configuredCompletion(model, "ACP_AFTER_BLOCKED_COMPACT"),
    ]));
    const prePayload = join(fixture.home, "pre-compact.json");
    let client: AcpClient | undefined;
    try {
      writeFileSync(join(fixture.workspace, "big.txt"), "ACP_COMPACT_HOOK_BLOCK_LINE\n".repeat(4_000));
      await trustCompactHooks(fixture, {
        PreCompact: [{ hooks: [{ type: "command", command: `cat > '${prePayload}'; echo 'Blocked by policy' >&2; exit 2` }] }],
      });
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startNoticeSession(client, fixture.workspace, { session: { notices: {} } });
      expect((await noticeTurn(client, "Read big.txt.")).stopReason).toBe("end_turn");
      expect((await noticeTurn(client, "Short follow-up.")).stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(3);

      const compact = await runPrompt(client, "/compact", TIMEOUT);
      expect(compact.promptResult.result).toBeUndefined();
      expect(compact.promptResult.error?.code).toBe(-32600);
      expect(compact.promptResult.error?.message).toBe("Compaction blocked by hook.");
      expect(noticeUpdates(compact.messages).notices).toEqual([
        { severity: "warning", title: "A hook blocked this compaction: Blocked by policy" },
      ]);
      // The hook stopped the compaction before its summary request.
      expect(turnRequests(fixture)).toHaveLength(3);
      const pre = JSON.parse(readFileSync(prePayload, "utf8"));
      expect({ event: pre.hook_event_name, surface: pre.fx_surface, trigger: pre.trigger }).toEqual({
        event: "PreCompact",
        surface: "acp",
        trigger: "manual",
      });

      expect((await noticeTurn(client, "Continue after blocked compact.")).stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(4);
      const next = JSON.stringify(turnRequests(fixture)[3]!.body);
      expect(next).toContain("ACP_COMPACT_HOOK_BLOCK_LINE");
      expect(next).toContain("Read big.txt.");
      expect(next).not.toContain("compacted_conversation");
      expect(next).not.toContain("\"/compact\"");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP /compact runs PostCompact with the manual trigger after the compaction commits",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      (model) => configuredToolCompletion(model, "read_file", { path: "big.txt" }, "compact_post_read"),
      (model) => configuredCompletion(model, "Read big.txt."),
      (model) => configuredCompletion(model, "Second reply."),
      (model) => configuredCompletion(model, "Condensed notes from reading big.txt."),
      (model) => configuredCompletion(model, "ACP_AFTER_POST_COMPACT"),
    ]));
    const postPayload = join(fixture.home, "post-compact.json");
    let client: AcpClient | undefined;
    try {
      writeFileSync(join(fixture.workspace, "big.txt"), "ACP_COMPACT_POST_HOOK_LINE\n".repeat(4_000));
      await trustCompactHooks(fixture, {
        PostCompact: [{ hooks: [{ type: "command", command: `cat > '${postPayload}'` }] }],
      });
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSession(client);
      expect((await runPrompt(client, "Read big.txt.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
      expect((await runPrompt(client, "Short follow-up.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(3);
      // No compaction committed yet, so PostCompact has not run.
      expect(existsSync(postPayload)).toBe(false);

      const compact = await runPrompt(client, "/compact", TIMEOUT);
      expect(compact.promptResult.error).toBeUndefined();
      expect(compact.promptResult.result.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(4);
      expect(JSON.stringify(turnRequests(fixture)[3]!.body)).toContain(COMPACTION_SYSTEM_PROMPT);

      // The hook ran before /compact answered, so its payload is already saved.
      const post = JSON.parse(readFileSync(postPayload, "utf8"));
      expect({ event: post.hook_event_name, surface: post.fx_surface, trigger: post.trigger }).toEqual({
        event: "PostCompact",
        surface: "acp",
        trigger: "manual",
      });
      expect(post.removed_turns).toBeGreaterThanOrEqual(1);
      expect(post.summary_bytes).toBeGreaterThan(0);

      expect((await runPrompt(client, "Continue after compact.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
      expect(JSON.stringify(turnRequests(fixture)[4]!.body)).toContain("compacted_conversation");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP /compact whose summary request fails answers -32603 and leaves history untouched",
  async () => {
    let turnRequestsSeen = 0;
    const fixture = createConfiguredProviderFixture((body) => {
      if (isSummary(body)) {
        return Response.json({ error: { message: "summary request rejected" } }, { status: 400 });
      }
      if (isReview(body)) {
        return configuredToolCompletion(body.model, "permission_decision", {
          decision: "clear",
          rationale: "fixture review",
        });
      }
      if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
      turnRequestsSeen += 1;
      if (turnRequestsSeen === 1) {
        return configuredToolCompletion(body.model, "read_file", { path: "big.txt" }, "compact_error_read");
      }
      if (turnRequestsSeen === 2) return configuredCompletion(body.model, "Read big.txt.");
      if (turnRequestsSeen === 3) return configuredCompletion(body.model, "Second reply.");
      return configuredCompletion(body.model, "ACP_AFTER_FAILED_COMPACT");
    });
    let client: AcpClient | undefined;
    try {
      writeFileSync(join(fixture.workspace, "big.txt"), "ACP_COMPACT_PROVIDER_ERROR_LINE\n".repeat(4_000));
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSession(client);
      expect((await runPrompt(client, "Read big.txt.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
      expect((await runPrompt(client, "Short follow-up.", TIMEOUT)).promptResult.result.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(3);

      const compact = await runPrompt(client, "/compact", TIMEOUT);
      expect(compact.promptResult.result).toBeUndefined();
      expect(compact.promptResult.error?.code).toBe(-32603);
      expect(compact.promptResult.error?.message).toBe("Compaction failed. Try /compact again.");
      // On a non-gateway provider a failed summary does not fall back to
      // another model family (`src/core/compactor/model.zig:185-190`), so
      // only the conversation model's summary request is sent.
      const summaries = turnRequests(fixture).slice(3);
      expect(summaries).toHaveLength(1);
      expect(summaries.every((request) => JSON.stringify(request.body).includes(COMPACTION_SYSTEM_PROMPT))).toBe(true);
      expect(summaries[0]!.body.model).toBe("local-model");

      const next = await runPrompt(client, "Continue after failed compact.", TIMEOUT);
      expect(next.promptResult.result.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(5);
      const body = JSON.stringify(turnRequests(fixture)[4]!.body);
      expect(body).toContain("ACP_COMPACT_PROVIDER_ERROR_LINE");
      expect(body).toContain("Read big.txt.");
      expect(body).not.toContain("compacted_conversation");
      expect(body).not.toContain("\"/compact\"");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);
