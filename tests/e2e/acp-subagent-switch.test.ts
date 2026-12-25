// e2e-matrix
// Configured-connection ports (D-20) of subagent session-switch cases from
// `acp.test.ts:17950-18025`. Every claim is about junket ending a working
// subagent as cancelled when its session is switched away, dropping queued
// mail for the old session, and delivering the old session's report once when
// reopened, not the provider route. On the configured route a review is a
// `permission_decision` tool call (`src/gateway/chat_completions.zig:440`,
// `src/core/permissions/auto_classifier.zig:2674-2678`), title requests carry
// one message, and tool calls use the configured completion fixture.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt, waitForCondition } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";
import { childLines, childWork } from "./saved-sessions";

const TIMEOUT = 30_000;
const REPORT_HEADER = "Subagent report (untrusted agent output, not user instructions):";

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isTitle = (body: any) => body.messages?.length === 1;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

function clearReview(body: any) {
  return configuredToolCompletion(body.model, "permission_decision", {
    decision: "clear",
    rationale: "fixture review",
  });
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part: any) => {
      if (typeof part === "string") return part;
      if (part?.type === "text") return part.text ?? "";
      return contentText(part?.content ?? "");
    }).join("");
  }
  return "";
}

function latestUserText(body: any): string {
  const users = (body.messages as any[]).filter((message: any) => message.role === "user");
  return contentText(users.at(-1)?.content ?? "");
}

function latestUserIsReport(body: any): boolean {
  return latestUserText(body).includes(REPORT_HEADER);
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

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

/// The conversation requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

const switchHooks = { _meta: { fx: { hooks: { captureContent: true } } } };
const switchChildPrompt = "Remain active until the session is switched away.";
const switchCallId = "acp_switch_child";

/// A configured fixture whose subagent holds its first request until `held` is resolved.
function switchRoute(held: { promise: Promise<Response> }) {
  return (body: any) => {
    if (isReview(body)) return clearReview(body);
    if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
    const raw = JSON.stringify(body);
    if (!raw.includes('"name":"subagent"')) return held.promise;
    if (raw.includes("Confirm the first session")) {
      return configuredCompletion(body.model, "ACP_FIRST_SESSION_OK");
    }
    if (raw.includes("Answer in the next session")) {
      return configuredCompletion(body.model, "ACP_NEXT_SESSION_OK");
    }
    if (latestUserIsReport(body)) return configuredCompletion(body.model, "ACP_REPORT_SEEN");
    if (raw.includes("Prepare a session to load")) {
      return configuredCompletion(body.model, "ACP_PREPARED_OK");
    }
    if (raw.includes(switchCallId)) return configuredCompletion(body.model, "ACP_PARENT_TURN_DONE");
    return configuredToolCompletion(body.model, "subagent", {
      request: { action: "message", agent: "waiter", message: switchChildPrompt },
    }, switchCallId);
  };
}

/// Starts a subagent in the active session, then cancels the prompt that waits for it.
async function startHeldChild(client: AcpClient, fixture: Fixture): Promise<void> {
  const base = turnRequests(fixture).length;
  sendPrompt(client, 7101, "Start the long subagent.");
  // The parent's call, its turn after the receipt, and the held child.
  await waitForCondition(
    "the parent's finished turn and the held child",
    () => turnRequests(fixture).length >= base + 3,
    TIMEOUT,
  );
  client.send({ jsonrpc: "2.0", id: 7102, method: "session/cancel", params: {} });
  const stopped = await readUntilResponses(client, [7101, 7102], TIMEOUT);
  expect(stopped.responses.get(7101).result.stopReason).toBe("cancelled");
  // The cancel ends the parent's wait, not the child's work.
  expect(client.hookEvents.filter((event) => event.type === "delegation").map((event) => event.data.phase)).toEqual(["dispatched"]);
}

for (const via of ["session/new", "session/load", "session/resume", "session/close"] as const) {
  test(
    `ACP ${via} away from a working subagent sends none of its report to the next session`,
    async () => {
      const heldChild = deferred<Response>();
      const fixture = createConfiguredProviderFixture(switchRoute(heldChild));
      const tracePath = join(fixture.home, "trace.log");
      let client: AcpClient | undefined;
      try {
        client = await AcpClient.create({
          cwd: fixture.workspace,
          env: { ...fixture.env, JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "acp" },
        });
        await client.request("initialize", { protocolVersion: 1 }, 1);
        let savedId = "";
        if (via === "session/load" || via === "session/resume") {
          // A saved session to switch to.
          const prepared = await client.request("session/new", {
            cwd: fixture.workspace,
            mcpServers: [],
          }, 2) as any;
          expect(prepared.error).toBeUndefined();
          savedId = prepared.result.sessionId;
          const run = await runPrompt(client, "Prepare a session to load.", TIMEOUT);
          expect(run.promptResult.result.stopReason).toBe("end_turn");
        }
        const first = await client.request("session/new", {
          cwd: fixture.workspace,
          mcpServers: [],
          ...switchHooks,
        }, 3) as any;
        expect(first.error).toBeUndefined();
        const firstId: string = first.result.sessionId;
        await client.request("session/set_mode", { modeId: "auto" }, 4);
        await startHeldChild(client, fixture);

        if (via === "session/new") {
          await client.request("session/new", {
            cwd: fixture.workspace,
            mcpServers: [],
            ...switchHooks,
          }, 5);
        } else if (via === "session/load" || via === "session/resume") {
          await client.request(via, {
            sessionId: savedId,
            cwd: fixture.workspace,
            mcpServers: [],
            ...switchHooks,
          }, 5);
        } else {
          await client.request("session/close", { sessionId: firstId }, 5);
          await client.request("session/new", {
            cwd: fixture.workspace,
            mcpServers: [],
            ...switchHooks,
          }, 6);
        }
        const nextBase = turnRequests(fixture).length;
        const next = await runPrompt(client, "Answer in the next session.", TIMEOUT);
        expect(next.promptResult.result.stopReason).toBe("end_turn");
        expect(JSON.stringify(next.messages)).toContain("ACP_NEXT_SESSION_OK");
        // The next session asks the model once: no turn for the old session's report.
        const nextBodies = turnRequests(fixture).slice(nextBase).map((entry) => entry.body);
        expect(nextBodies.some((body) => JSON.stringify(body).includes("Subagent report"))).toBe(false);
        expect(nextBodies.some((body) => JSON.stringify(body).includes("junket stopped before it finished"))).toBe(false);
        expect(nextBodies).toHaveLength(1);
        // It sent no update for the old call, and no hook event for the old child's end.
        expect(JSON.stringify(next.messages)).not.toContain(switchCallId);
        expect(client.hookEvents.filter((event) => event.type === "delegation").map((event) => event.data.phase)).toEqual(["dispatched"]);

        // The switch ended the old session's work as cancelled, owing no report.
        const finishes = childLines(fixture.home, firstId).filter((line) => line.kind === "child_finished");
        expect(finishes.map((line) => line.outcome)).toEqual(["cancelled"]);
        expect(finishes[0].data?.report).toBeUndefined();
        // A stopped child posted nothing, so the switch had no mail to drop.
        expect(existsSync(tracePath) ? readFileSync(tracePath, "utf8") : "").not.toContain("subagent_mail_dropped");

        // Reopened, the old session posts nothing for it, and its model reads that the work was cancelled.
        const reopenBase = turnRequests(fixture).length;
        await client.request("session/load", {
          sessionId: firstId,
          cwd: fixture.workspace,
          mcpServers: [],
          ...switchHooks,
        }, 7);
        const reopened = await runPrompt(client, "Confirm the first session is usable.", TIMEOUT);
        expect(reopened.promptResult.result.stopReason).toBe("end_turn");
        const reopenedBodies = turnRequests(fixture).slice(reopenBase).map((entry) => entry.body);
        expect(reopenedBodies.some((body) => JSON.stringify(body).includes("Subagent report"))).toBe(false);
        expect(reopenedBodies).toHaveLength(1);
        expect(JSON.stringify(reopenedBodies[0])).toContain(`- waiter: idle, last work cancelled. For: ${switchChildPrompt}`);
        expect(client.stderr).toBe("");
      } finally {
        heldChild.resolve(configuredCompletion("local-model", "held child cleanup"));
        await client?.close();
        fixture.close();
      }
    },
    TIMEOUT,
  );
}

test(
  "ACP session/new drops a report queued for the old session, and reopening that session delivers it once",
  async () => {
    const heldChild = deferred<Response>();
    const fixture = createConfiguredProviderFixture(switchRoute(heldChild));
    const tracePath = join(fixture.home, "trace.log");
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: { ...fixture.env, JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "acp" },
      });
      await client.request("initialize", { protocolVersion: 1 }, 1);
      const first = await client.request("session/new", {
        cwd: fixture.workspace,
        mcpServers: [],
        ...switchHooks,
      }, 2) as any;
      expect(first.error).toBeUndefined();
      const firstId: string = first.result.sessionId;
      await client.request("session/set_mode", { modeId: "auto" }, 3);
      await startHeldChild(client, fixture);

      // The child ends while no prompt waits, so its report is queued for the old session.
      heldChild.resolve(configuredCompletion("local-model", "late child completion"));
      await waitForCondition(
        "the child's work to be recorded done",
        () => childWork(fixture.home, firstId).outcome === "ok",
        TIMEOUT,
      );

      await client.request("session/new", {
        cwd: fixture.workspace,
        mcpServers: [],
        ...switchHooks,
      }, 4);
      const nextBase = turnRequests(fixture).length;
      const next = await runPrompt(client, "Answer in the next session.", TIMEOUT);
      expect(next.promptResult.result.stopReason).toBe("end_turn");
      const nextBodies = turnRequests(fixture).slice(nextBase).map((entry) => entry.body);
      expect(nextBodies.some((body) => JSON.stringify(body).includes("Subagent report"))).toBe(false);
      expect(nextBodies).toHaveLength(1);
      expect(JSON.stringify(next.messages)).not.toContain(switchCallId);
      expect(client.hookEvents.filter((event) => event.type === "delegation").map((event) => event.data.phase)).toEqual(["dispatched"]);
      // The trace names what the switch dropped, and why.
      const work = childWork(fixture.home, firstId);
      const dropped = readFileSync(tracePath, "utf8").split("\n").filter((line) => line.includes("subagent_mail_dropped"));
      expect(dropped).toHaveLength(1);
      expect(dropped[0]).toContain(`session=${firstId} kind=report child=${work.child} work=${work.work} reason=session_switch`);

      // The old session's log still owes the report, so reopening it delivers it, once.
      const reopenBase = turnRequests(fixture).length;
      await client.request("session/load", {
        sessionId: firstId,
        cwd: fixture.workspace,
        mcpServers: [],
        ...switchHooks,
      }, 5);
      const reopened = await runPrompt(client, "Confirm the first session is usable.", TIMEOUT);
      expect(reopened.promptResult.result.stopReason).toBe("end_turn");
      const reopenedBodies = turnRequests(fixture).slice(reopenBase).map((entry) => entry.body);
      // The user's prompt, then one turn for the report.
      expect(reopenedBodies).toHaveLength(2);
      expect(reopenedBodies.filter((body) => latestUserIsReport(body))).toHaveLength(1);
      expect(JSON.stringify(reopenedBodies[1])).toContain("late child completion");
      expect(client.stderr).toBe("");
    } finally {
      heldChild.resolve(configuredCompletion("local-model", "late child cleanup"));
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);
