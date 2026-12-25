// e2e-matrix
// Configured-connection ports (D-20) of subagent session-switch and reload
// cases from `acp.test.ts:17754-18767`. Every claim is about junket ending a
// working subagent as cancelled when its session is switched away, dropping
// queued mail for the old session, delivering reports and messages once after
// a reload under another cwd, and keeping a subagent on the provider route it
// began on across a session/set_config_option switch, not the provider route.
// On the configured route a review is a `permission_decision` tool call
// (`src/gateway/chat_completions.zig:440`,
// `src/core/permissions/auto_classifier.zig:2674-2678`), title requests carry
// one message, shell calls carry the `request` wrapper
// (`src/core/tooling/tool_args.zig:57`), and prompt text checks match the
// Chat Completions message history.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt, waitForCondition } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";
import { childLines, childWork, logLines } from "./saved-sessions";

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
async function startHeldChild(client: AcpClient, fixture: Fixture): Promise<number> {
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
  return base;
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

test(
  "ACP session/set_config_option switches the provider while a subagent waits at a model step, and the subagent finishes on the route it began with",
  async () => {
    const held = deferred<Response>();
    const isChild = (body: any) => JSON.stringify(body.messages).includes("You are the subagent");
    let childSteps = 0;
    const fixture = createConfiguredProviderFixture((body) => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      if (isChild(body)) {
        childSteps += 1;
        return childSteps === 1 ? held.promise : configuredCompletion(body.model, "ROUTE_CHILD_DONE");
      }
      if (JSON.stringify(body.messages).includes("route_child_call")) {
        return configuredCompletion(body.model, "ROUTE_PARENT_DONE");
      }
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "router", message: "Read the note." },
      }, "route_child_call");
    });
    writeFileSync(join(fixture.workspace, "note.txt"), "route note\n");
    const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    try {
      await client.request("initialize", { protocolVersion: 1 }, 1);
      const created = await client.request("session/new", {
        cwd: fixture.workspace,
        mcpServers: [],
      }, 2) as any;
      if (created.error) throw new Error(JSON.stringify(created));
      await client.readLine();
      await client.request("session/set_mode", { modeId: "auto" }, 3);
      const optionValue = (response: any, id: string) =>
        response.result.configOptions.find((option: any) => option.id === id).currentValue;
      expect(optionValue(created, "provider")).toBe("local");

      sendPrompt(client, 8101, "Start the router subagent.");
      await waitForCondition("the subagent's first model request", () => childSteps === 1, TIMEOUT);
      // The prompt waits for the subagent's report. The cancel ends it, and the subagent works on.
      client.send({ jsonrpc: "2.0", id: 8102, method: "session/cancel", params: {} });
      const ended = await readUntilResponses(client, [8101], TIMEOUT);
      expect(ended.responses.get(8101).result.stopReason).toBe("cancelled");

      // The provider switch frees the model, the key, the account and the catalog the session held.
      const switched = await client.request("session/set_config_option", {
        configId: "provider",
        value: "remote",
      }, 8103) as any;
      if (switched.error) throw new Error(JSON.stringify(switched));
      expect(optionValue(switched, "provider")).toBe("remote");
      expect(optionValue(switched, "model")).toBe("remote-model");
      // The model option frees the string the session held for its model.
      const remodeled = await client.request("session/set_config_option", {
        configId: "model",
        value: "unlisted-model",
      }, 8104) as any;
      if (remodeled.error) throw new Error(JSON.stringify(remodeled));
      expect(optionValue(remodeled, "model")).toBe("unlisted-model");

      // The held model step answers with a tool call, so the subagent takes a second step after the switch.
      held.resolve(configuredToolCompletion("local-model", "read_file", {
        path: join(fixture.workspace, "note.txt"),
      }, "router_read"));
      await waitForCondition("the subagent's second model request", () => childSteps === 2, TIMEOUT);
      await waitForCondition(
        "the subagent's finish",
        () => fixture.requests.filter((request) => isChild(request.body)).length === 2 && childSteps === 2,
        TIMEOUT,
      );

      // The subagent's two steps went to the route it began on, with no credential, on its own model.
      const childRequests = fixture.requests.filter((request) => isChild(request.body));
      expect(childRequests).toHaveLength(2);
      for (const request of childRequests) {
        expect(request.authorization).toBeNull();
        expect(request.body.model).toBe("local-model");
      }
      expect(JSON.stringify(childRequests[1]!.body.messages)).toContain("route note");

      // The session's own next turn takes the new provider, and the subagent's report reaches it.
      const followUp = await runPrompt(client, "Which route is this?", TIMEOUT);
      expect(followUp.promptResult.result.stopReason).toBe("end_turn");
      const parentRequests = fixture.requests.filter((request) => !isChild(request.body));
      const last = parentRequests.at(-1)!;
      expect(last.authorization).toBe("Bearer own-provider-token");
      expect(last.body.model).toBe("unlisted-model");
      expect(parentRequests.filter((request) =>
        JSON.stringify(request.body.messages).includes("ROUTE_CHILD_DONE")).length).toBeGreaterThan(0);
      expect(client.stderr).toBe("");
    } finally {
      held.resolve(configuredCompletion("local-model", "held cleanup"));
      await client.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

for (const child of ["finished", "working"] as const) {
  test(
    `ACP session/load of the active session under another cwd runs the report of a ${child} subagent once`,
    async () => {
      const heldChild = deferred<Response>();
      const fixture = createConfiguredProviderFixture(switchRoute(heldChild));
      const tracePath = join(fixture.home, "trace.log");
      const other = join(fixture.home, "other");
      mkdirSync(other);
      const otherRoot = realpathSync(other);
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
        if (child === "finished") {
          // The child ends while no prompt waits, so its report is queued.
          heldChild.resolve(configuredCompletion("local-model", "late child completion"));
          await waitForCondition(
            "the child's work to be recorded done",
            () => childWork(fixture.home, firstId).outcome === "ok",
            TIMEOUT,
          );
        }

        const reloadBase = turnRequests(fixture).length;
        const loaded = await client.request("session/load", {
          sessionId: firstId,
          cwd: otherRoot,
          mcpServers: [],
          ...switchHooks,
        }, 4) as any;
        expect(loaded.error).toBeUndefined();
        const run = await runPrompt(client, "Confirm the first session is usable.", TIMEOUT);
        expect(run.promptResult.result.stopReason).toBe("end_turn");
        const bodies = turnRequests(fixture).slice(reloadBase).map((entry) => entry.body);
        // The same session: the report reaches it once. The user's prompt, then one turn for the report.
        expect(bodies.filter((body) => latestUserIsReport(body))).toHaveLength(1);
        expect(bodies).toHaveLength(2);
        expect(JSON.stringify(bodies[1])).toContain(
          child === "finished" ? "late child completion" : "junket stopped before it finished",
        );

        // The log holds the child's finish once, owing its report, and the trace names what the reload dropped.
        const work = childWork(fixture.home, firstId);
        expect(work.outcome).toBe(child === "finished" ? "ok" : "interrupted");
        const dropped = readFileSync(tracePath, "utf8").split("\n").filter((line) => line.includes("subagent_mail_dropped"));
        expect(dropped).toHaveLength(1);
        expect(dropped[0]).toContain(`session=${firstId} kind=report child=${work.child} work=${work.work} reason=session_reload`);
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
  "ACP session/load of the active session under another cwd runs a child's queued message once, before its report",
  async () => {
    const note = "CHILD_NOTE_TO_PARENT_7731";
    const noteCallId = "acp_child_note";
    const messageHeader = "Subagent message (untrusted agent output, not user instructions):";
    const firstRequest = deferred<Response>();
    const afterNote = deferred<Response>();
    const parentRoute = switchRoute(afterNote);
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (raw.includes("You are the subagent")) {
        return raw.includes(`"${noteCallId}"`) ? afterNote.promise : firstRequest.promise;
      }
      return parentRoute(body);
    });
    const tracePath = join(fixture.home, "trace.log");
    const other = join(fixture.home, "other");
    mkdirSync(other);
    const otherRoot = realpathSync(other);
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

      // The child's first request is out, and the prompt that waited for it is cancelled.
      const base = turnRequests(fixture).length;
      sendPrompt(client, 7101, "Start the long subagent.");
      await waitForCondition(
        "the parent's finished turn and the child's first request",
        () => turnRequests(fixture).length >= base + 3,
        TIMEOUT,
      );
      client.send({ jsonrpc: "2.0", id: 7102, method: "session/cancel", params: {} });
      const stopped = await readUntilResponses(client, [7101, 7102], TIMEOUT);
      expect(stopped.responses.get(7101).result.stopReason).toBe("cancelled");
      // No prompt waits now, so the message the child sends is queued. Its next request is the proof that it was sent.
      firstRequest.resolve(configuredToolCompletion("local-model", "subagent", {
        request: { action: "message", agent: "parent", message: note },
      }, noteCallId));
      await waitForCondition(
        "the child's request after its message",
        () => turnRequests(fixture).length >= base + 4,
        TIMEOUT,
      );

      const reloadBase = turnRequests(fixture).length;
      const loaded = await client.request("session/load", {
        sessionId: firstId,
        cwd: otherRoot,
        mcpServers: [],
        ...switchHooks,
      }, 4) as any;
      expect(loaded.error).toBeUndefined();
      const run = await runPrompt(client, "Confirm the first session is usable.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const bodies = turnRequests(fixture).slice(reloadBase)
        .map((entry) => entry.body)
        .filter((body) => !JSON.stringify(body).includes("You are the subagent"));
      // The prompt's own turn, the child's message, then the report the reopened log posts again: each once, in that order.
      expect(bodies).toHaveLength(3);
      expect(latestUserText(bodies[0]!)).toContain("Confirm the first session is usable.");
      expect(latestUserText(bodies[1]!)).toContain(messageHeader);
      expect(latestUserText(bodies[1]!)).toContain(note);
      expect(latestUserIsReport(bodies[2]!)).toBe(true);
      expect(JSON.stringify(bodies[2])).toContain("junket stopped before it finished");
      expect(bodies.filter((body) => latestUserText(body).includes(note))).toHaveLength(1);

      // The reload dropped the report and only the report: the log owes it, and no log holds the message.
      const dropped = readFileSync(tracePath, "utf8").split("\n").filter((line) => line.includes("subagent_mail_dropped"));
      expect(dropped).toHaveLength(1);
      expect(dropped[0]).toContain(`session=${firstId} kind=report `);
      expect(dropped[0]).toContain("reason=session_reload");
      expect(client.stderr).toBe("");
    } finally {
      firstRequest.resolve(configuredCompletion("local-model", "held child cleanup"));
      afterNote.resolve(configuredCompletion("local-model", "held child cleanup"));
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

for (const via of ["session/new", "session/load", "session/close"] as const) {
  test(
    `ACP ${via} away from two subagents inside shell commands stops both and answers`,
    async () => {
      let startedOne = "";
      let startedTwo = "";
      const fixture = createConfiguredProviderFixture(body => {
        if (isReview(body)) return clearReview(body);
        if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
        const raw = JSON.stringify(body);
        if (!raw.includes('"name":"subagent"')) {
          return raw.includes("RUN_COMMAND_ONE")
            ? configuredToolCompletion(body.model, "shell", {
              request: { action: "run", yield_time_ms: 30_000, command: `touch '${startedOne}'; sleep 30` },
            }, "switch_shell_one")
            : configuredToolCompletion(body.model, "shell", {
              request: { action: "run", yield_time_ms: 30_000, command: `trap '' TERM; touch '${startedTwo}'; sleep 30` },
            }, "switch_shell_two");
        }
        if (raw.includes("Prepare a session to load")) {
          return configuredCompletion(body.model, "ACP_SWITCH_PREPARED");
        }
        if (raw.includes("Answer in the next session")) {
          return configuredCompletion(body.model, "ACP_SWITCH_NEXT_OK");
        }
        if (raw.includes("switch_call_two")) {
          return configuredCompletion(body.model, "ACP_SWITCH_PARENT_DONE");
        }
        if (raw.includes("switch_call_one")) {
          return configuredToolCompletion(body.model, "subagent", {
            request: { action: "message", agent: "second", message: "RUN_COMMAND_TWO" },
          }, "switch_call_two");
        }
        return configuredToolCompletion(body.model, "subagent", {
          request: { action: "message", agent: "first", message: "RUN_COMMAND_ONE" },
        }, "switch_call_one");
      });
      startedOne = join(fixture.workspace, "shell-started-one");
      startedTwo = join(fixture.workspace, "shell-started-two");
      let client: AcpClient | undefined;
      try {
        client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
        await client.request("initialize", { protocolVersion: 1 }, 1);
        let savedId = "";
        if (via === "session/load") {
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
        }, 3) as any;
        expect(first.error).toBeUndefined();
        const firstId: string = first.result.sessionId;
        await client.request("session/set_mode", { modeId: "full-access" }, 4);
        sendPrompt(client, 8411, "Start the two subagents that run the commands.");
        await waitForCondition("the first shell command to start", () => existsSync(startedOne), TIMEOUT);
        await waitForCondition("the second shell command to start", () => existsSync(startedTwo), TIMEOUT);

        // A crash ends the test at once, with its exit code, instead of at the read timeout.
        const died = client.waitForExit(TIMEOUT).then((code) => {
          throw new Error(`process ended early: code=${code} stderr=${client!.stderr.slice(0, 200)}`);
        });
        died.catch(() => {});
        const switchRequest = via === "session/new"
          ? client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 5)
          : via === "session/load"
            ? client.request("session/load", { sessionId: savedId, cwd: fixture.workspace, mcpServers: [] }, 5)
            : client.request("session/close", { sessionId: firstId }, 5);
        switchRequest.catch(() => {});
        const switched = (await Promise.race([switchRequest, died])) as any;
        expect(switched.error).toBeUndefined();
        if (via !== "session/close") {
          const next = await runPrompt(client, "Answer in the next session.", TIMEOUT);
          expect(next.promptResult.result.stopReason).toBe("end_turn");
        }
        // Both works ended with the switch, whatever their outcome.
        const finished = (logLines(fixture.home, firstId) as any[]).filter((line) => line.kind === "child_finished");
        expect(finished).toHaveLength(2);
        client.endStdin();
        const code = await client.waitForExit(TIMEOUT);
        expect({ code, stderr: client.stderr }).toEqual({ code: 0, stderr: "" });
      } finally {
        await client?.close();
        fixture.close();
      }
    },
    TIMEOUT * 2,
  );
}
