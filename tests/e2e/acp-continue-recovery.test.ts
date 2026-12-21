// e2e-matrix
// Leaving a reply unanswered after junket is killed keeps the turn open for
// `session/load` plus a `continueRecovery` prompt: the notice rides after the
// stopped turn's own text, a 503 sends the whole turn back through the retry
// path with the resumed try number, a failed save keeps the stopped turn for
// the next prompt, a turn with nothing interrupted is refused, a turn that
// kept crashing stops at the guard with its reason, and an junket session drops
// the rerun ids a client sends. `acp.test.ts` drove these on the retired gateway
// route; every claim is about junket's own session record and resume path, not
// the model's route (D-20).
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, waitForCondition } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  promptText,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";

const TIMEOUT = 30_000;
const NOTICE = "Resuming from unexpected session interruption.";
const CRASH_LOOP_NOTICE =
  "This turn crashed junket three times, so junket stopped it. Send a message to go on.";

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// A title carries the prompt alone (`body.messages.length === 1`); a review is
/// an auto-mode `permission_decision` call; every other request goes to `reply`
/// with the text it carries.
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
/// call, so neither is here.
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

function sendContinueRecovery(client: AcpClient, id: number, fx: Record<string, unknown> = {}): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [], _meta: { fx: { continueRecovery: true, ...fx } } },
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

/// A turn held on the wire: junket stops with its first request unanswered, and
/// the next process loads the session and continues it.
async function startHeldTurn(fixture: Fixture, text: string) {
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  try {
    const sessionId = await startAutoSession(client);
    sendPrompt(client, 40, text);
    await waitForCondition("the first request", () => turnRequests(fixture).length === 1, TIMEOUT);
    const exited = client.waitForExit();
    client.kill("SIGKILL");
    await exited;
    expect(client.signalCode).toBe("SIGKILL");
    return sessionId;
  } catch (err) {
    // The caller's `finally` has no handle yet.
    await client.close();
    throw err;
  }
}

/// A fresh process on the same fixture, with the session loaded and ready for a
/// `continueRecovery` prompt.
async function resumeSession(fixture: Fixture, sessionId: string, env = fixture.env) {
  const client = await AcpClient.create({ cwd: fixture.workspace, env });
  await client.request("initialize", { protocolVersion: 1 }, 10);
  const loaded = await client.request("session/load", { sessionId, cwd: fixture.workspace, mcpServers: [] }, 11) as any;
  expect(loaded.error).toBeUndefined();
  return client;
}

test(
  "ACP continueRecovery goes on with the cut-off turn as the same turn, with the notice",
  async () => {
    const prompt = "ACP same-turn prompt";
    const fixture = createConfiguredProviderFixture(scripted((body, text) => {
      if (text.includes(NOTICE)) return configuredCompletion(body.model, "ACP_SAME_TURN_OK");
      if (text.includes(prompt)) return new Promise<Response>(() => {});
      return configuredCompletion(body.model, "UNRELATED");
    }));
    let client: AcpClient | undefined;
    try {
      const sessionId = await startHeldTurn(fixture, prompt);
      client = await resumeSession(fixture, sessionId);
      sendContinueRecovery(client, 12);
      const resumed = await readResponse(client, 12, TIMEOUT) as any;
      expect(resumed.error).toBeUndefined();
      expect(resumed.result.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(2);
      const body = turnRequests(fixture)[1]!.body;
      const text = promptText(body);
      expect(JSON.stringify(body.messages)).not.toContain("<session_resumed>");
      expect(occurrenceCount(text, prompt)).toBe(1);
      expect(occurrenceCount(text, NOTICE)).toBe(1);
      expect(text.indexOf(prompt)).toBeLessThan(text.indexOf(NOTICE));
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

test(
  "ACP reports a resumed request's attempt as the try its status names",
  async () => {
    const prompt = "ACP resumed-try prompt";
    let resumedSends = 0;
    const fixture = createConfiguredProviderFixture(scripted((body, text) => {
      if (text.includes(NOTICE)) {
        resumedSends += 1;
        // A 503 with `retry-after` is the configured route's transient failure,
        // read as `retry_after_seconds` exactly as the old gateway read it
        // (`src/gateway/configured_transport.zig:301`).
        return resumedSends === 1
          ? new Response(JSON.stringify({ error: { message: "provider temporarily unavailable" } }), {
              status: 503,
              headers: { "content-type": "application/json", "retry-after": "1" },
            })
          : configuredCompletion(body.model, "ACP_RESUMED_TRY_OK");
      }
      if (text.includes(prompt)) return new Promise<Response>(() => {});
      return configuredCompletion(body.model, "UNRELATED");
    }));
    let client: AcpClient | undefined;
    try {
      const sessionId = await startHeldTurn(fixture, prompt);
      client = await resumeSession(fixture, sessionId);
      sendContinueRecovery(client, 12);
      const reports: any[] = [];
      let resumed: any = null;
      while (resumed === null) {
        const message = await client.readLine(TIMEOUT) as any;
        if (message.id === 12) resumed = message;
        const report = message.params?.update?._meta?.fx?.modelResponseRecovery;
        if (report) reports.push(report);
      }
      expect(resumed.error).toBeUndefined();
      expect(resumed.result.stopReason).toBe("end_turn");
      expect(resumedSends).toBe(2);
      // A wait for try N reports N - 1, the sends so far, and try N on the
      // wire reports N, counted across both processes as the text counts.
      const named = reports.map((report) => {
        const tryNumber = /\(try (\d+)\)$/.exec(report.message ?? "")?.[1];
        return { state: report.state, attempt: report.attempt, tryNumber: tryNumber === undefined ? null : Number(tryNumber) };
      });
      expect(named[0]).toEqual({ state: "retrying", attempt: 2, tryNumber: 2 });
      expect(named).toContainEqual({ state: "waiting", attempt: 2, tryNumber: 3 });
      expect(named).toContainEqual({ state: "retrying", attempt: 3, tryNumber: 3 });
      for (const report of named.filter((each) => each.tryNumber !== null)) {
        expect(report.attempt).toBe(report.state === "waiting" ? report.tryNumber! - 1 : report.tryNumber);
      }
      expect(reports.at(-1)).toEqual({ state: "recovered", attempt: 3, cause: "server" });
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

// G-008 design fact 3: a tool runs only after its intent is saved. ACP used
// to trace a failed tool-call write and run the tool anyway.
test(
  "ACP continueRecovery whose save fails keeps the stopped turn for the next prompt",
  async () => {
    const prompt = "ACP stopped-turn prompt";
    const followUp = "ACP follow-up after the failed save";
    const fixture = createConfiguredProviderFixture(scripted((body, text) => {
      if (text.includes(followUp)) return configuredCompletion(body.model, "ACP_FOLLOW_UP_OK");
      if (text.includes(NOTICE)) return configuredCompletion(body.model, "ACP_CONTINUED_OK");
      if (text.includes(prompt)) return new Promise<Response>(() => {});
      return configuredCompletion(body.model, "UNRELATED");
    }));
    let client: AcpClient | undefined;
    try {
      const sessionId = await startHeldTurn(fixture, prompt);

      // The new process's first turn commit, the continued turn's, fails as a
      // full disk fails it (`src/acp/prompt.zig:5141`).
      client = await resumeSession(fixture, sessionId, {
        ...fixture.env,
        JUNKET_TEST_ACP_COMMIT_FAIL: "1",
      });
      sendContinueRecovery(client, 12);
      const failed = await readResponse(client, 12, TIMEOUT) as any;
      expect(failed.error?.message).toContain("Session could not be saved");
      expect(turnRequests(fixture)).toHaveLength(2);

      // The next prompt in the same process still reads the stopped turn.
      sendPrompt(client, 13, followUp);
      const next = await readResponse(client, 13, TIMEOUT) as any;
      expect(next.error).toBeUndefined();
      expect(next.result.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(3);
      const text = promptText(turnRequests(fixture)[2]!.body);
      expect(occurrenceCount(text, prompt)).toBe(1);
      expect(occurrenceCount(text, followUp)).toBe(1);
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

test(
  "ACP continueRecovery with nothing to resume answers that there is no interrupted turn",
  async () => {
    const fixture = createConfiguredProviderFixture((body: any) => configuredCompletion(body.model, "UNRELATED"));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSession(client);
      sendContinueRecovery(client, 10);
      const refused = await readResponse(client, 10, TIMEOUT) as any;
      expect(refused.error.code).toBe(-32602);
      expect(refused.error.message).toBe("No interrupted turn to resume");
      expect(turnRequests(fixture)).toHaveLength(0);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP continueRecovery stops a turn that crashed junket three times, with the reason",
  async () => {
    const prompt = "ACP crash loop prompt";
    // Every request of the turn stays on the wire, so each kill lands mid-request.
    const fixture = createConfiguredProviderFixture(scripted((body, text) => {
      if (text.includes(prompt) || text.includes(NOTICE)) return new Promise<Response>(() => {});
      return configuredCompletion(body.model, "UNRELATED");
    }));
    let client: AcpClient | undefined;
    try {
      const sessionId = await startHeldTurn(fixture, prompt);

      // The first two continues go on; each kill lands on the request it sent.
      client = await resumeSession(fixture, sessionId);
      sendContinueRecovery(client, 12);
      await waitForCondition("the first continued request", () => turnRequests(fixture).length === 2, TIMEOUT);
      let exited = client.waitForExit();
      client.kill("SIGKILL");
      await exited;
      expect(client.signalCode).toBe("SIGKILL");
      client = undefined;

      client = await resumeSession(fixture, sessionId);
      sendContinueRecovery(client, 22);
      await waitForCondition("the second continued request", () => turnRequests(fixture).length === 3, TIMEOUT);
      exited = client.waitForExit();
      client.kill("SIGKILL");
      await exited;
      expect(client.signalCode).toBe("SIGKILL");
      client = undefined;

      // The third continue is the guard: the reason as the RPC error, and no
      // request.
      client = await resumeSession(fixture, sessionId);
      sendContinueRecovery(client, 32);
      const stopped = await readResponse(client, 32, TIMEOUT) as any;
      expect(stopped.error.code).toBe(-32001);
      expect(stopped.error.message).toBe(CRASH_LOOP_NOTICE);
      expect(stopped.error.data).toEqual({ code: "crash_loop" });
      expect(turnRequests(fixture)).toHaveLength(3);

      // A fourth continue finds nothing to resume.
      sendContinueRecovery(client, 33);
      const refused = await readResponse(client, 33, TIMEOUT) as any;
      expect(refused.error.code).toBe(-32602);
      expect(refused.error.message).toBe("No interrupted turn to resume");
      expect(turnRequests(fixture)).toHaveLength(3);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 3,
);

test(
  "ACP continueRecovery on an junket session drops rerun ids and continues the stopped turn",
  async () => {
    const prompt = "ACP rerun-dropped prompt";
    const traceHolder: { path: string } = { path: "" };
    const fixture = createConfiguredProviderFixture(scripted((body, text) => {
      if (text.includes(NOTICE)) return configuredCompletion(body.model, "ACP_RERUN_DROPPED_OK");
      if (text.includes(prompt)) return new Promise<Response>(() => {});
      return configuredCompletion(body.model, "UNRELATED");
    }));
    traceHolder.path = join(fixture.home, "trace.log");
    let client: AcpClient | undefined;
    try {
      const sessionId = await startHeldTurn(fixture, prompt);
      client = await resumeSession(fixture, sessionId, {
        ...fixture.env,
        JUNKET_TRACE_LOG: traceHolder.path,
        JUNKET_TRACE_SCOPES: "session",
      });
      sendContinueRecovery(client, 12, { rerun: ["call_read_1"] });
      const resumed = await readResponse(client, 12, TIMEOUT) as any;
      expect(resumed.error).toBeUndefined();
      expect(resumed.result.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(2);
      const text = promptText(turnRequests(fixture)[1]!.body);
      expect(occurrenceCount(text, prompt)).toBe(1);
      expect(occurrenceCount(text, NOTICE)).toBe(1);
      const trace = existsSync(traceHolder.path) ? readFileSync(traceHolder.path, "utf8") : "";
      expect(trace).toContain("event=acp_resume_rerun_ignored count=1 reason=native_log_has_no_journal");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

test(
  "ACP continueRecovery after a cancelled turn answers that there is no interrupted turn",
  async () => {
    const prompt = "ACP cancelled-turn prompt";
    // The cancelled turn's own request is held, then the cancel ends the turn:
    // nothing was interrupted, so the next continue is refused.
    const fixture = createConfiguredProviderFixture(scripted((body, text) => {
      if (text.includes(prompt)) return new Promise<Response>(() => {});
      return configuredCompletion(body.model, "UNRELATED");
    }));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSession(client);
      sendPrompt(client, 40, prompt);
      await waitForCondition("the first request", () => turnRequests(fixture).length === 1, TIMEOUT);
      client.send({ jsonrpc: "2.0", id: 41, method: "session/cancel", params: {} });
      const responses = new Map<number, any>();
      while (responses.size < 2) {
        const message = await client.readLine() as any;
        if (message.id === 40 || message.id === 41) responses.set(message.id, message);
      }
      expect(responses.get(40)?.result?.stopReason).toBe("cancelled");

      sendContinueRecovery(client, 42);
      const refused = await readResponse(client, 42, TIMEOUT) as any;
      expect(refused.error.code).toBe(-32602);
      expect(refused.error.message).toBe("No interrupted turn to resume");
      expect(turnRequests(fixture)).toHaveLength(1);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);
