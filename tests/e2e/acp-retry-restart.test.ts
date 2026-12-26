// e2e-matrix
// An ACP turn that dies while junket is retrying a failed model reply reopens
// interrupted on `session/load`: the finished tool result is replayed once, the
// partial text of the attempt being retried is dropped, and the next prompt
// sends the finished result and gets the replacement answer once, live and
// after a reload. `acp.test.ts:4934-5135` drove these on the retired gateway
// route; every claim is about the finished tool evidence and replay, not the
// model's route (D-20). On a configured connection the partial stream is ended
// by the connection's `timeouts.stall_ms` bound instead of the gateway's EOF
// without finish: `IncompleteStream` ends the turn without a resend
// (`src/gateway/client.zig:53-67`), while a stalled stream is a retryable
// `StreamStalled` transport failure classified as `transport_interrupted`
// (src/core/agent/stream_provider.zig:136-147; configured_transport.zig:258-285).
// The ask retry-budget case from `acp.test.ts:2864` also runs on a configured
// connection: three transient 503 replies then an answer, with
// `JUNKET_TEST_RECOVERY_RETRY_BUDGET_MS` set so ACP keeps retrying past junket
// ask's shorter budget.
// The recovery metadata case from `acp.test.ts:2796` runs on the configured
// connection too: its partial attempt is retried through `timeouts.stall_ms`
// (same citations as above), and `turnRequests` is that case's
// `gateway.requests` conversation-request list.
import { expect, test } from "bun:test";
import { spawn as nodeSpawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fxChildEnv, JUNKET_BIN } from "../evals/eval-helpers";
import { AcpClient, runPrompt, waitForCondition } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  promptText,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";
import { logLines, savedSessionIds } from "./saved-sessions";

const TIMEOUT = 30_000;

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isTitle = (body: any) => body.messages?.length === 1;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// The conversation's requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

function occurrenceCount(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/// A Chat Completions stream that sends `text` and then stalls, so the
/// connection's `stall_ms` bound fails the attempt and junket sends it again.
function stalledPartial(model: string, text: string): Response {
  const chunk = {
    id: "chat-stall",
    model,
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
  };
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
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

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
}

async function loadSession(
  fixture: Fixture,
  sessionId: string,
  id: number,
): Promise<{ client: AcpClient; messages: any[]; response: any }> {
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  await client.request("initialize", { protocolVersion: 1 }, id);
  client.send({
    jsonrpc: "2.0",
    id: id + 1,
    method: "session/load",
    params: { sessionId, cwd: fixture.workspace, mcpServers: [] },
  });
  const messages: any[] = [];
  let response: any = null;
  while (response === null) {
    const message = await client.readLine(TIMEOUT) as any;
    if (message.id === id + 1) response = message;
    else messages.push(message);
  }
  expect(response.error).toBeUndefined();
  return { client, messages, response };
}

/// A scripted session: turn 1 calls `read_file` on `fileName`, turn 2 streams
/// `partialText` and stalls so the retry is sent, turn 3 is held while the
/// process is killed, and turn 4 answers the next prompt with `replacement`.
function crashDuringRetryFixture(
  fileName: string,
  callId: string,
  partialText: string,
  replacement: string,
) {
  let turn = 0;
  const fixture = createConfiguredProviderFixture(async (body) => {
    if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
    }
    turn += 1;
    if (turn === 1) return configuredToolCompletion(body.model, "read_file", { path: fileName }, callId);
    if (turn === 2) return stalledPartial(body.model, partialText);
    // The retry parks on this held request; the process dies while it is in flight.
    if (turn === 3) return new Promise<Response>(() => {});
    return configuredCompletion(body.model, replacement);
  });
  (fixture.settings as any).providers.local.timeouts = { stall_ms: 300 };
  fixture.save();
  return fixture;
}

test(
  "ACP reload after a crash during a retry shows the finished tool result once and a new prompt goes on",
  async () => {
    const toolEvidence = "ACP_RESTART_TOOL_EVIDENCE";
    const partialText = "ACP_RESTART_PARTIAL_SENTINEL";
    const replacementText = "ACP_RESTART_FINAL_SENTINEL";
    const prompt = "Preserve this ACP prompt across a process restart.";
    const fixture = crashDuringRetryFixture(
      "recovery-fixture.txt",
      "recovery_read_1",
      partialText,
      replacementText,
    );
    writeFileSync(join(fixture.workspace, "recovery-fixture.txt"), `${toolEvidence}\n`);
    const proc = nodeSpawn(JUNKET_BIN, ["acp"], {
      cwd: fixture.workspace,
      env: fxChildEnv({ ...fixture.env, NO_COLOR: "1" }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let client: AcpClient | undefined;
    try {
      client = new AcpClient(proc);
      const sessionId = await startAutoSession(client);
      sendPrompt(client, 40, prompt);
      await waitForCondition(
        "held in-flight retry request",
        () => turnRequests(fixture).length === 3,
        TIMEOUT,
      );
      const exited = client.waitForExit();
      proc.kill("SIGKILL");
      await exited;
      expect(proc.signalCode).toBe("SIGKILL");
      expect(client.stderr).toBe("");

      const firstLoad = await loadSession(fixture, sessionId, 10);
      client = firstLoad.client;
      const loadUpdates = JSON.stringify(firstLoad.messages);
      // The crashed turn reopens interrupted, with its prompt and finished
      // tool result once but not the streamed text of the attempt being
      // retried (D80) or v1's saved recovery status (D54).
      expect(loadUpdates).not.toContain("modelResponseRecovery");
      expect(loadUpdates).toContain(prompt);
      expect(loadUpdates).toContain("\"sessionUpdate\":\"tool_call\"");
      expect(loadUpdates).toContain("\"sessionUpdate\":\"tool_call_update\"");
      expect(loadUpdates).toContain("recovery_read_1");
      expect(occurrenceCount(loadUpdates, toolEvidence)).toBe(1);
      expect(occurrenceCount(loadUpdates, partialText)).toBe(0);

      // A new prompt goes on: the model gets the finished result, never the
      // partial text.
      const resumed = await runPrompt(client, "Restart that response from the saved result.", TIMEOUT);
      expect(resumed.promptResult.error).toBeUndefined();
      expect(resumed.promptResult.result.stopReason).toBe("end_turn");
      // Three requests before the kill; the new prompt gets the scripted success.
      expect(turnRequests(fixture)).toHaveLength(4);
      const nextBody = turnRequests(fixture)[3]!.body;
      expect(JSON.stringify(nextBody)).toContain(toolEvidence);
      expect(JSON.stringify(nextBody)).not.toContain(partialText);
      expect(promptText(nextBody)).toContain("Restart that response");
      expect(occurrenceCount(JSON.stringify(resumed.messages), replacementText)).toBe(1);

      await client.close();
      client = undefined;
      const secondLoad = await loadSession(fixture, sessionId, 20);
      client = secondLoad.client;
      const completedLoadUpdates = JSON.stringify(secondLoad.messages);
      expect(completedLoadUpdates).not.toContain("modelResponseRecovery");
      expect(occurrenceCount(completedLoadUpdates, toolEvidence)).toBe(1);
      expect(occurrenceCount(completedLoadUpdates, partialText)).toBe(0);
      expect(occurrenceCount(completedLoadUpdates, replacementText)).toBe(1);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP keeps the finished tool result when the process dies during a retry",
  async () => {
    const partialText = "ACP_CRASH_PARTIAL_PREVIEW";
    const toolEvidence = "ACP_CRASH_SETTLED_TOOL";
    const replacementText = "ACP_CRASH_REPLACEMENT";
    const fixture = crashDuringRetryFixture(
      "fixture.txt",
      "crash_read_1",
      partialText,
      replacementText,
    );
    writeFileSync(join(fixture.workspace, "fixture.txt"), `${toolEvidence}\n`);
    const proc = nodeSpawn(JUNKET_BIN, ["acp"], {
      cwd: fixture.workspace,
      env: fxChildEnv({ ...fixture.env, NO_COLOR: "1" }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let client: AcpClient | undefined;
    try {
      client = new AcpClient(proc);
      const sessionId = await startAutoSession(client);
      sendPrompt(client, 40, "Read fixture.txt once and preserve its result through recovery.");
      await waitForCondition(
        "reserved retry request",
        () => turnRequests(fixture).length === 3,
        TIMEOUT,
      );
      expect(JSON.stringify(turnRequests(fixture)[2]!.body)).not.toContain(partialText);
      const exited = client.waitForExit();
      proc.kill("SIGKILL");
      await exited;
      expect(proc.signalCode).toBe("SIGKILL");

      const loaded = await loadSession(fixture, sessionId, 10);
      client = loaded.client;
      const loadUpdates = JSON.stringify(loaded.messages);
      // The finished read comes back once; the streamed text of the attempt
      // being retried does not (D80).
      expect(occurrenceCount(loadUpdates, partialText)).toBe(0);
      expect(occurrenceCount(loadUpdates, toolEvidence)).toBe(1);

      const resumed = await runPrompt(client, "Carry on from the saved read.", TIMEOUT);
      expect(resumed.promptResult.result.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(4);
      const nextBody = turnRequests(fixture)[3]!.body;
      expect(toolResultText(nextBody, "crash_read_1")).toContain(toolEvidence);
      expect(JSON.stringify(nextBody)).not.toContain(partialText);
      expect(occurrenceCount(JSON.stringify(resumed.messages), replacementText)).toBe(1);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP keeps retrying past the junket ask retry budget",
  async () => {
    let replies = 0;
    const fixture = createConfiguredProviderFixture(body => {
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      replies += 1;
      if (replies <= 3) {
        return new Response(
          JSON.stringify({ error: { message: "provider temporarily unavailable" } }),
          {
            status: 503,
            headers: { "content-type": "application/json", "retry-after": "0" },
          },
        );
      }
      return configuredCompletion(body.model, "ACP recovered after three transient failures.");
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: { ...fixture.env, JUNKET_TEST_RECOVERY_RETRY_BUDGET_MS: "1500" },
      });
      await startAutoSession(client);

      const result = await runPrompt(
        client,
        "Keep retrying in ACP past the ask budget.",
        TIMEOUT,
      );
      expect(result.promptResult.error).toBeUndefined();
      expect(result.promptResult.result.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(4);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP recovers an interrupted response autonomously within one prompt",
  async () => {
    const partialText = "ACP partial output before EOF.";
    const replacementText = `${partialText} ACP recovery completed.`;
    let replies = 0;
    const fixture = createConfiguredProviderFixture(body => {
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      if (isReview(body)) {
        return configuredToolCompletion(body.model, "permission_decision", {
          decision: "clear",
          rationale: "fixture review",
        });
      }
      replies += 1;
      if (replies === 1) return stalledPartial(body.model, partialText);
      if (replies === 2 || replies === 3) {
        return new Response(
          JSON.stringify({ error: { message: "provider temporarily unavailable" } }),
          {
            status: 503,
            headers: { "content-type": "application/json", "retry-after": "0" },
          },
        );
      }
      return configuredCompletion(body.model, replacementText);
    });
    // A configured EOF without finish is IncompleteStream, which ends the turn
    // without a resend (`src/gateway/client.zig:53-67`); the stalled stream is
    // the retryable `StreamStalled` transport failure instead
    // (src/core/agent/stream_provider.zig:136-147; configured_transport.zig:258-285).
    (fixture.settings.providers.local as any).timeouts = { stall_ms: 300 };
    fixture.save();
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSession(client);

      // The turn retries on its own: no pause, no explicit continuation.
      const result = await runPrompt(
        client,
        "Preserve this ACP prompt through recovery.",
        TIMEOUT,
      );
      expect(result.promptResult.error).toBeUndefined();
      expect(result.promptResult.result.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(4);
      const allUpdates = JSON.stringify(result.messages);
      // The module's status shape, then a `recovered` that carries the
      // attempt that succeeded and the last failure.
      expect(allUpdates).toMatch(
        /"modelResponseRecovery":\{"state":"waiting","attempt":1,"cause":"dropped","message":"Connection lost · retrying in 1s \(try 2\)"\}/,
      );
      expect(allUpdates).toContain(
        '"modelResponseRecovery":{"state":"recovered","attempt":4,"cause":"server"}',
      );
      // The partial streamed once, then the full replacement (which carries
      // the partial as its prefix) streamed once.
      expect(occurrenceCount(allUpdates, partialText)).toBe(2);
      expect(occurrenceCount(allUpdates, replacementText)).toBe(1);
      // In-turn retries never inject a synthetic restart message and never
      // parrot the partial back to the model.
      const lastBody = JSON.stringify(turnRequests(fixture)[3]!.body);
      expect(lastBody).toContain("Preserve this ACP prompt through recovery.");
      expect(lastBody).not.toContain(partialText);
      expect(client.stderr).toBe("");
      // The session log keeps the recovery as a timeline; its last status is the outcome.
      const [sessionId] = savedSessionIds(fixture.home);
      const timeline = logLines(fixture.home, sessionId!).filter(
        (line: any) => line.kind === "item" && line.type === "model_recovery",
      ) as any[];
      const last = timeline.at(-1);
      expect(typeof last?.data === "string" ? JSON.parse(last.data) : last?.data).toEqual({
        state: "recovered",
        attempt: 4,
        cause: "server",
      });
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);
