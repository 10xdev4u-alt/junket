// e2e-matrix
// Configured-connection ports (D-20) of subagent session reload, queued
// message/report, and shutdown cases from `acp.test.ts:16463-17830`. Every
// claim is about junket's profile resolution from the session workspace, its
// `session/load` stop of a child waiting for approval or keeping a working
// child whose report arrives once, its delivery of queued messages and late
// reports, and its stdin-close shutdown of a running child, not the provider
// route. On the configured route a review is a
// `permission_decision` tool call (`src/gateway/chat_completions.zig:440`,
// `src/core/permissions/auto_classifier.zig:2674-2678`), title requests carry
// one message, and shell calls carry the `request` wrapper
// (`src/core/tooling/tool_args.zig:57`) every configured ACP suite uses.
// Settings keep the configured provider and add only the permission rule the
// source case set. Main's held note reply is released after the cancel or
// reload response, so the stop itself ends the wait deterministically.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt, waitForCondition } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  promptText,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";
import { endedLogLines, logLines } from "./saved-sessions";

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

function offeredTools(body: any): string[] {
  return (body.tools ?? []).map((tool: any) => tool.function?.name ?? tool.name);
}

function writeAcpProfile(workspace: string, name: string, settings: Record<string, unknown>, prompt?: string) {
  const folder = join(workspace, ".junket", "agents", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "profile.json"), JSON.stringify(settings));
  if (prompt !== undefined) writeFileSync(join(folder, "prompt.md"), prompt);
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

/// Opens a session in `auto` mode, then in `mode` when it differs.
async function startSession(
  client: AcpClient,
  fixture: Fixture,
  mode: "auto" | "full-access" = "auto",
  hooks = false,
) {
  await client.request("initialize", { protocolVersion: 1 }, 1);
  const created = await client.request("session/new", {
    cwd: fixture.workspace,
    mcpServers: [],
    ...(hooks ? { _meta: { fx: { hooks: { captureContent: true } } } } : {}),
  }, 2) as any;
  expect(created.error).toBeUndefined();
  await client.readLine();
  await client.request("session/set_mode", { modeId: "auto" }, 3);
  if (mode !== "auto") await client.request("session/set_mode", { modeId: mode }, 4);
  return created.result?.sessionId as string;
}

/// The conversation requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

function reloadChildOutcomes(home: string, id: string): string[] {
  return (logLines(home, id) as any[])
    .filter((line) => line.kind === "child_finished")
    .map((line) => line.outcome);
}

function endedReloadChildOutcomes(home: string, id: string): string[] {
  return (endedLogLines(home, id) as any[])
    .filter((line) => line.kind === "child_finished")
    .map((line) => line.outcome);
}

function approvalWaitRegistered(tracePath: string): boolean {
  return existsSync(tracePath) && readFileSync(tracePath, "utf8").includes("approval_wait_registered");
}

/// Waits until the client shows the parent turn's streamed text `text`, so the
/// turn has completed before the test cancels the prompt that waits on reports.
async function waitForAgentText(client: AcpClient, text: string, timeoutMs = TIMEOUT) {
  const deadline = Date.now() + timeoutMs;
  let seen = "";
  while (!seen.includes(text) && Date.now() < deadline) {
    try {
      const message = await client.readLine(Math.max(100, deadline - Date.now())) as any;
      if (message.method === "session/update" && message.params?.update?.sessionUpdate === "agent_message_chunk") {
        seen += String(message.params.update.content?.text ?? "");
      }
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
  }
  expect(seen).toContain(text);
}

function reportUpdatesFor(messages: any[], callId: string): any[] {
  return messages.filter((message: any) =>
    message.method === "session/update" &&
    message.params?.update?.sessionUpdate === "tool_call_update" &&
    message.params.update.toolCallId === callId);
}

test(
  "ACP gives a resumed subagent the prompt of its session's workspace, though junket acp started elsewhere",
  async () => {
    const firstId = "acp_resume_profile_first";
    const againId = "acp_resume_profile_again";
    const marker = "SESSION_WORKSPACE_PROFILE_PROMPT";
    const childBodies: any[] = [];
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (!raw.includes('"name":"subagent"')) {
        childBodies.push(body);
        return configuredCompletion(body.model, "session review done");
      }
      if (latestUserIsReport(body)) {
        return configuredCompletion(body.model, "ACP_RESUME_PROFILE_REPORT_READ");
      }
      if (raw.includes(againId)) {
        return configuredCompletion(body.model, "ACP_RESUME_PROFILE_AGAIN_DONE");
      }
      if (raw.includes("Delegate again.")) {
        return configuredToolCompletion(body.model, "subagent", {
          request: { action: "message", agent: "reviewer", message: "Review it again." },
        }, againId);
      }
      if (raw.includes(firstId)) {
        return configuredCompletion(body.model, "ACP_RESUME_PROFILE_FIRST_DONE");
      }
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "reviewer", message: "Review the workspace.", profile: "reviewer" },
      }, firstId);
    });
    const sessionWorkspace = join(fixture.home, "external");
    mkdirSync(sessionWorkspace);
    writeAcpProfile(
      sessionWorkspace,
      "reviewer",
      { description: "Reads the session workspace", tools: ["read_file"] },
      marker,
    );
    let first: AcpClient | undefined;
    let second: AcpClient | undefined;
    try {
      // The first run starts in the session's workspace.
      first = await AcpClient.create({ cwd: sessionWorkspace, env: fixture.env });
      await first.request("initialize", { protocolVersion: 1 }, 1);
      const created = await first.request("session/new", {
        cwd: sessionWorkspace,
        mcpServers: [],
      }, 2) as any;
      expect(created.error).toBeUndefined();
      await first.readLine();
      const firstRun = await runPrompt(first, "Delegate a review.", TIMEOUT);
      expect(firstRun.promptResult.result.stopReason).toBe("end_turn");
      expect(childBodies).toHaveLength(1);
      expect(promptText(childBodies[0]!)).toContain(marker);
      await first.close();

      // The second starts in a directory with no profiles and opens the
      // same session by naming its workspace.
      second = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await second.request("initialize", { protocolVersion: 1 }, 10);
      const loaded = await second.request("session/load", {
        sessionId: (created.result as any).sessionId,
        cwd: sessionWorkspace,
        mcpServers: [],
      }, 11) as any;
      expect(loaded.error).toBeUndefined();
      const secondRun = await runPrompt(second, "Delegate again.", TIMEOUT);
      expect(secondRun.promptResult.result.stopReason).toBe("end_turn");
      expect(childBodies).toHaveLength(2);
      const offered = offeredTools(childBodies[1]!);
      expect(offered).toContain("read_file");
      expect(offered).not.toContain("glob_files");
      expect(promptText(childBodies[1]!)).toContain(marker);
      expect(second.stderr).toBe("");
    } finally {
      await first?.close();
      await second?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

test(
  "ACP session/load stops a subagent that waits for an approval, which session/cancel leaves waiting",
  async () => {
    const seen: Record<string, { outcomesBefore: string[]; note: string; stopReason: string; requests: number }> = {};
    for (const via of ["session/cancel", "session/load"] as const) {
      let target = "";
      const noteGate = deferred<Response>();
      const fixture = createConfiguredProviderFixture(body => {
        if (isReview(body)) return clearReview(body);
        if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
        const raw = JSON.stringify(body);
        // The writer's one request: its write waits for an approval.
        if (!raw.includes('"name":"subagent"')) {
          return configuredToolCompletion(body.model, "write_file", {
            path: target,
            content: "blocked\n",
          }, "child_write");
        }
        if (latestUserIsReport(body)) {
          return configuredCompletion(body.model, "ACP_RELOAD_APPROVAL_REPORT_SEEN");
        }
        if (latestUserText(body).includes("I wait for your approval to run")) return noteGate.promise;
        if (latestUserText(body).includes("Report the writer's state")) {
          return configuredCompletion(body.model, "ACP_RELOAD_APPROVAL_NOTED");
        }
        if (raw.includes("reload_approval_call")) {
          return configuredCompletion(body.model, "ACP_RELOAD_APPROVAL_PARENT_DONE");
        }
        return configuredToolCompletion(body.model, "subagent", {
          request: { action: "message", agent: "writer", message: "Write the file." },
        }, "reload_approval_call");
      });
      const external = join(fixture.home, "external");
      mkdirSync(external);
      target = join(external, "child-write.txt");
      const tracePath = join(fixture.home, "trace.log");
      fixture.settings.permission = { edit: { [`${external}/**`]: "ask" } } as any;
      fixture.save();
      let acp: AcpClient | undefined;
      try {
        acp = await AcpClient.create({
          cwd: fixture.workspace,
          env: { ...fixture.env, JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "acp,subagent" },
        });
        const sessionId = await startSession(acp, fixture, "auto", true);
        sendPrompt(acp, 7501, "Start the writing subagent.");
        const turns = () => turnRequests(fixture);
        // Each of the three turns it needs, by content, so a title call that
        // arrives first cannot make an exact count unreachable.
        await waitForCondition(
          "the parent's finished turn",
          () => turns().some((request) => JSON.stringify(request.body).includes("reload_approval_call")),
          TIMEOUT,
        );
        await waitForCondition(
          "the writer's request",
          () => turns().some((request) => !JSON.stringify(request.body).includes('"name":"subagent"')),
          TIMEOUT,
        );
        await waitForCondition(
          "main's note turn",
          () => turns().filter((request) => latestUserText(request.body).includes("I wait for your approval to run")).length === 1,
          TIMEOUT,
        );
        await waitForCondition(
          "the writer's wait for an approval",
          () => approvalWaitRegistered(tracePath),
          TIMEOUT,
        );

        acp.send(via === "session/cancel"
          ? { jsonrpc: "2.0", id: 7502, method: "session/cancel", params: {} }
          : { jsonrpc: "2.0", id: 7502, method: "session/load", params: { sessionId, mcpServers: [] } });
        // The cancel or reload ends the wait while main's note reply is still
        // held; releasing it afterward keeps the reply from racing the stop.
        const stopped = await readUntilResponses(acp, [7501, 7502], TIMEOUT);
        noteGate.resolve(configuredCompletion("local-model", "ACP_RELOAD_APPROVAL_NOTE"));
        expect(stopped.responses.get(7501).result.stopReason).toBe("cancelled");
        expect(stopped.responses.get(7502).error).toBeUndefined();
        expect(stopped.messages.some((message: any) => message.method === "session/request_permission")).toBe(false);
        const outcomesBefore = reloadChildOutcomes(fixture.home, sessionId);

        const base = turns().length;
        if (via === "session/cancel") acp.setHoldPermissionRequests(true);
        sendPrompt(acp, 7503, "Report the writer's state.");
        await waitForCondition("the next prompt's first request", () => turns().length > base, TIMEOUT);
        // Wherever the request puts the turn's list of subagents, it holds the writer's line.
        const note = JSON.stringify(turns()[base]!.body).match(/- writer: [^\\"]*/)?.[0] ?? "";
        if (via === "session/cancel") {
          // The unanswered approval is now sent to the client and waits until the user cancels it.
          let sawPermission = false;
          const deadline = Date.now() + TIMEOUT;
          while (Date.now() < deadline) {
            const msg = await acp.readLine(Math.max(100, deadline - Date.now())) as any;
            if (msg.method === "session/request_permission") {
              sawPermission = true;
              break;
            }
          }
          expect(sawPermission).toBe(true);
          acp.send({ jsonrpc: "2.0", id: 7504, method: "session/cancel", params: {} });
        }
        const ended = await readUntilResponses(acp, via === "session/cancel" ? [7503, 7504] : [7503], TIMEOUT);
        expect(existsSync(target)).toBe(false);
        seen[via] = { outcomesBefore, note, stopReason: ended.responses.get(7503).result.stopReason, requests: turns().length - base };
        if (via === "session/load") {
          // The prompt ended by itself: its own turn, then the writer's report, which says it was stopped.
          const reportTurn = turns()[base + 1]!.body;
          expect(latestUserIsReport(reportTurn)).toBe(true);
          expect(JSON.stringify(reportTurn)).toContain("junket stopped before it finished");
          const trace = readFileSync(tracePath, "utf8");
          expect(trace).toContain("event=reload_interrupted_approval_waits");
          expect(trace).toContain("count=1");
        }
        expect(acp.stderr).toBe("");
      } finally {
        noteGate.resolve(configuredCompletion("local-model", "ACP_RELOAD_APPROVAL_NOTE"));
        await acp?.close();
        fixture.close();
      }
    }
    // A cancel leaves the writer waiting: nothing finished, and the list names it as still going. (The
    // hook that says it asks comes just before its phase turns to waiting for an approval, so the list
    // may still say working.)
    const going = /^- writer: (working|waiting for an approval)\. For: Write the file\.$/;
    expect(seen["session/cancel"]!.outcomesBefore).toEqual([]);
    expect(seen["session/cancel"]!.note).toMatch(going);
    // A reload ends the wait: the work ended interrupted, and the next prompt needs no cancel.
    expect(seen["session/load"]!.outcomesBefore).toEqual(["interrupted"]);
    expect(seen["session/load"]!.stopReason).toBe("end_turn");
    expect(seen["session/load"]!.requests).toBe(2);
  },
  TIMEOUT * 2,
);

test(
  "ACP session/load stops only the subagent that waits for an approval, and another one goes on and reports",
  async () => {
    let target = "";
    const holder = deferred<Response>();
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (!raw.includes('"name":"subagent"')) {
        // The writer's write waits for an approval; the other subagent's one request is held.
        return promptText(body).includes("Write the file.")
          ? configuredToolCompletion(body.model, "write_file", {
            path: target,
            content: "blocked\n",
          }, "child_write")
          : holder.promise;
      }
      if (latestUserIsReport(body)) {
        return configuredCompletion(body.model, "ACP_RELOAD_TWO_REPORT_SEEN");
      }
      if (latestUserText(body).includes("I wait for your approval to run")) {
        return configuredCompletion(body.model, "ACP_RELOAD_TWO_NOTE");
      }
      if (latestUserText(body).includes("Confirm the reloaded session")) {
        return configuredCompletion(body.model, "ACP_RELOAD_TWO_FOLLOWUP");
      }
      if (raw.includes("reload_hold_call")) {
        return configuredCompletion(body.model, "ACP_RELOAD_TWO_PARENT_DONE");
      }
      if (raw.includes("reload_write_call")) {
        return configuredToolCompletion(body.model, "subagent", {
          request: { action: "message", agent: "holder", message: "Stay busy." },
        }, "reload_hold_call");
      }
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "writer", message: "Write the file." },
      }, "reload_write_call");
    });
    const external = join(fixture.home, "external");
    mkdirSync(external);
    target = join(external, "child-write.txt");
    fixture.settings.permission = { edit: { [`${external}/**`]: "ask" } } as any;
    fixture.save();
    const tracePath = join(fixture.home, "trace.log");
    let acp: AcpClient | undefined;
    try {
      acp = await AcpClient.create({
        cwd: fixture.workspace,
        env: { ...fixture.env, JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "acp,subagent" },
      });
      const sessionId = await startSession(acp, fixture, "auto", true);
      sendPrompt(acp, 7601, "Start both subagents.");
      const turns = () => turnRequests(fixture);
      // The parent's two calls and its turn after each, the writer's request,
      // and main's note turn, each by content.
      await waitForCondition(
        "both subagents' requests",
        () => turns().filter((request) => !JSON.stringify(request.body).includes('"name":"subagent"')).length === 2,
        TIMEOUT,
      );
      await waitForCondition(
        "the parent's calls and main's note turn",
        () => turns().some((request) => JSON.stringify(request.body).includes("reload_hold_call"))
          && turns().filter((request) => latestUserText(request.body).includes("I wait for your approval to run")).length === 1,
        TIMEOUT,
      );
      await waitForCondition(
        "the writer's wait for an approval",
        () => approvalWaitRegistered(tracePath),
        TIMEOUT,
      );

      acp.send({ jsonrpc: "2.0", id: 7602, method: "session/load", params: { sessionId, mcpServers: [] } });
      const reloaded = await readUntilResponses(acp, [7601, 7602], TIMEOUT);
      expect(reloaded.responses.get(7602).error).toBeUndefined();
      // The writer's work ended interrupted, and the holder's goes on.
      expect(reloadChildOutcomes(fixture.home, sessionId)).toEqual(["interrupted"]);

      // The prompt runs the writer's report, then waits for the holder.
      const base = turns().length;
      sendPrompt(acp, 7603, "Confirm the reloaded session is usable.");
      await waitForCondition("the prompt's turn and the writer's report", () => turns().length === base + 2, TIMEOUT);
      expect(latestUserIsReport(turns()[base + 1]!.body)).toBe(true);
      expect(JSON.stringify(turns()[base + 1]!.body)).toContain("junket stopped before it finished");
      expect(reloadChildOutcomes(fixture.home, sessionId)).toEqual(["interrupted"]);

      holder.resolve(configuredCompletion("local-model", "HOLDER_DONE"));
      const ended = await readUntilResponses(acp, [7603], TIMEOUT);
      expect(ended.responses.get(7603).result.stopReason).toBe("end_turn");
      expect(reloadChildOutcomes(fixture.home, sessionId)).toEqual(["interrupted", "ok"]);
      expect(turns().length).toBe(base + 3);
      expect(JSON.stringify(turns()[base + 2]!.body)).toContain("HOLDER_DONE");
      expect(existsSync(target)).toBe(false);
      expect(acp.stderr).toBe("");
    } finally {
      holder.resolve(configuredCompletion("local-model", "held subagent cleanup"));
      await acp?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

test(
  "ACP closing stdin after session/load stops a subagent that runs a shell command, and the server exits",
  async () => {
    let started = "";
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (!raw.includes('"name":"subagent"')) {
        return configuredToolCompletion(body.model, "shell", {
          request: { action: "run", yield_time_ms: 30_000, command: `touch '${started}'; sleep 30` },
        }, "stdin_close_shell");
      }
      if (raw.includes("stdin_close_call")) {
        return configuredCompletion(body.model, "ACP_STDIN_CLOSE_PARENT_DONE");
      }
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "sheller", message: "Run the command." },
      }, "stdin_close_call");
    });
    started = join(fixture.workspace, "shell-started");
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      const sessionId = await startSession(client, fixture, "full-access");
      sendPrompt(client, 8301, "Start the subagent that runs the command.");
      await waitForCondition("the child's shell command to start", () => existsSync(started), TIMEOUT);
      client.send({ jsonrpc: "2.0", id: 8302, method: "session/load", params: { sessionId, mcpServers: [] } });
      const ended = await readUntilResponses(client, [8301, 8302], TIMEOUT);
      expect(ended.responses.get(8301).result.stopReason).toBe("cancelled");
      // The reload kept the subagent and its command still runs.
      expect(reloadChildOutcomes(fixture.home, sessionId)).toEqual([]);

      client.endStdin();
      const code = await client.waitForExit(TIMEOUT);
      // The exit code and stderr together, so a failure shows what the process said.
      expect({ code, stderr: client.stderr }).toEqual({ code: 0, stderr: "" });
      expect(endedReloadChildOutcomes(fixture.home, sessionId)).toEqual(["interrupted"]);
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

test(
  "ACP session/load of the active session leaves an idle subagent usable with its conversation, and the turn's list names it",
  async () => {
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (!raw.includes('"name":"subagent"')) {
        return configuredCompletion(
          body.model,
          raw.includes("RELOAD_SECOND_TASK") ? "RELOAD_CHILD_SECOND_ANSWER" : "RELOAD_CHILD_FIRST_ANSWER",
        );
      }
      if (latestUserIsReport(body)) {
        return configuredCompletion(body.model, "ACP_RELOAD_IDLE_REPORT_SEEN");
      }
      // On the configured route the user's prompt stays in the history after
      // the tool result, so the finished call is answered before its call.
      if (raw.includes("reload_second_call")) {
        return configuredCompletion(body.model, "ACP_RELOAD_SECOND_DONE");
      }
      if (latestUserText(body).includes("Ask the waiter again")) {
        return configuredToolCompletion(body.model, "subagent", {
          request: { action: "message", agent: "waiter", message: "RELOAD_SECOND_TASK" },
        }, "reload_second_call");
      }
      if (raw.includes("reload_first_call")) {
        return configuredCompletion(body.model, "ACP_RELOAD_FIRST_DONE");
      }
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "waiter", message: "RELOAD_FIRST_TASK" },
      }, "reload_first_call");
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      const sessionId = await startSession(client, fixture, "auto", true);
      const first = await runPrompt(client, "Start the waiter.", TIMEOUT);
      expect(first.promptResult.result.stopReason).toBe("end_turn");
      expect(JSON.stringify(first)).toContain("ACP_RELOAD_IDLE_REPORT_SEEN");

      // No subagent works, so the reload takes the session's MCP host as it always has.
      const loaded = await client.request("session/load", { sessionId, mcpServers: [] }, 7401) as any;
      expect(loaded.error).toBeUndefined();

      const base = turnRequests(fixture).length;
      const second = await runPrompt(client, "Ask the waiter again.", TIMEOUT);
      expect(second.promptResult.result.stopReason).toBe("end_turn");
      const bodies = turnRequests(fixture).slice(base).map((entry) => entry.body);
      // The turn's list of subagents still names the waiter, idle.
      expect(promptText(bodies[0]!)).toContain("- waiter: idle");
      // The waiter answers its second message with its first exchange in its conversation.
      const rawBodies = bodies.map((body) => JSON.stringify(body));
      const childBody = bodies.find((_, index) =>
        !rawBodies[index]!.includes('"name":"subagent"') && rawBodies[index]!.includes("RELOAD_SECOND_TASK"));
      expect(childBody).toBeDefined();
      expect(promptText(childBody!)).toContain("RELOAD_FIRST_TASK");
      expect(promptText(childBody!)).toContain("RELOAD_CHILD_FIRST_ANSWER");
      expect(JSON.stringify(second)).toContain("ACP_RELOAD_IDLE_REPORT_SEEN");
      // The second report is delivered exactly once, on top of the first turn's.
      const reportMessages = (body: any) =>
        (body.messages as any[]).filter((message: any) =>
          message.role === "user" && contentText(message.content).includes(REPORT_HEADER)).length;
      expect(reportMessages(bodies.at(-1)!) - reportMessages(bodies[0]!)).toBe(1);
      expect(reloadChildOutcomes(fixture.home, sessionId)).toEqual(["ok", "ok"]);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP session/load of the active session keeps a child's queued message and its later report, each delivered once and in order",
  async () => {
    const note = "CHILD_NOTE_TO_PARENT_5521";
    const noteCallId = "reload_mail_note";
    const parentCallId = "reload_mail_call";
    const messageHeader = "Subagent message (untrusted agent output, not user instructions):";
    const firstRequest = deferred<Response>();
    const afterNote = deferred<Response>();
    const isChild = (body: any) => JSON.stringify(body).includes("You are the subagent");
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (isChild(body)) {
        return raw.includes(`"${noteCallId}"`) ? afterNote.promise : firstRequest.promise;
      }
      if (latestUserIsReport(body)) return configuredCompletion(body.model, "RELOAD_MAIL_REPORT_SEEN");
      if (latestUserText(body).includes(messageHeader)) {
        return configuredCompletion(body.model, "RELOAD_MAIL_NOTE_SEEN");
      }
      if (latestUserText(body).includes("Confirm the session")) {
        return configuredCompletion(body.model, "RELOAD_MAIL_OWN_TURN_OK");
      }
      if (raw.includes(parentCallId)) {
        return configuredCompletion(body.model, "RELOAD_MAIL_PARENT_TURN_DONE");
      }
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "mailer", message: "Wait for me." },
      }, parentCallId);
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      const sessionId = await startSession(client, fixture, "auto", false);

      // The child's first request is out, and the prompt that waited for it is cancelled.
      const base = turnRequests(fixture).length;
      sendPrompt(client, 8201, "Start the mailing subagent.");
      await waitForCondition(
        "the parent's finished turn and the child's first request",
        () => turnRequests(fixture).length >= base + 3,
        TIMEOUT,
      );
      await waitForAgentText(client, "RELOAD_MAIL_PARENT_TURN_DONE");
      client.send({ jsonrpc: "2.0", id: 8202, method: "session/cancel", params: {} });
      const stopped = await readUntilResponses(client, [8201, 8202], TIMEOUT);
      expect(stopped.responses.get(8201).result.stopReason).toBe("cancelled");
      // No prompt waits now, so the message the child sends is queued. Its next request is the proof that it was sent.
      firstRequest.resolve(configuredToolCompletion("local-model", "subagent", {
        request: { action: "message", agent: "parent", message: note },
      }, noteCallId));
      await waitForCondition(
        "the child's request after its message",
        () => turnRequests(fixture).length >= base + 4,
        TIMEOUT,
      );

      const loadBase = turnRequests(fixture).length;
      const loaded = await client.request("session/load", { sessionId, mcpServers: [] }, 4) as any;
      expect(loaded.error).toBeUndefined();
      // The load stopped nothing: the child works on, and finishes when its held request is answered.
      expect(reloadChildOutcomes(fixture.home, sessionId)).toEqual([]);
      afterNote.resolve(configuredCompletion("local-model", "MAILER_DONE_5521"));
      await waitForCondition(
        "the child's finish",
        () => reloadChildOutcomes(fixture.home, sessionId).length > 0,
        TIMEOUT,
      );
      expect(reloadChildOutcomes(fixture.home, sessionId)).toEqual(["ok"]);

      // The prompt after the load runs its own turn, then the child's message, then its report: each once, in that order.
      const run = await runPrompt(client, "Confirm the session is usable.", TIMEOUT);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const bodies = turnRequests(fixture).slice(loadBase).map((entry) => entry.body).filter((body) => !isChild(body));
      expect(bodies).toHaveLength(3);
      expect(latestUserText(bodies[0]!)).toContain("Confirm the session is usable.");
      expect(latestUserText(bodies[1]!)).toContain(messageHeader);
      expect(latestUserText(bodies[1]!)).toContain(note);
      expect(latestUserIsReport(bodies[2]!)).toBe(true);
      expect(JSON.stringify(bodies[2])).toContain("MAILER_DONE_5521");
      expect(bodies.filter((body) => latestUserText(body).includes(note))).toHaveLength(1);
      expect(bodies.filter((body) => latestUserIsReport(body))).toHaveLength(1);

      expect(client.stderr).toBe("");
    } finally {
      firstRequest.resolve(configuredCompletion("local-model", "held child cleanup"));
      afterNote.resolve(configuredCompletion("local-model", "held child cleanup"));
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

test(
  "ACP cancellation ends the wait for subagent reports, and a late report follows the next prompt",
  async () => {
    const childPrompt = "Remain active until the parent ACP prompt is cancelled.";
    const heldChild = deferred<Response>();
    const callId = "acp_cancel_child";
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (!raw.includes('"name":"subagent"')) return heldChild.promise;
      if (latestUserIsReport(body)) return configuredCompletion(body.model, "ACP_LATE_REPORT_SEEN");
      if (raw.includes("Confirm the ACP server")) {
        return configuredCompletion(body.model, "ACP_SUBAGENT_CANCEL_FOLLOWUP_OK");
      }
      if (raw.includes(callId)) return configuredCompletion(body.model, "ACP_PARENT_TURN_DONE");
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "waiter", message: childPrompt },
      }, callId);
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startSession(client, fixture, "auto", true);

      const promptId = 6810;
      const cancelId = 6811;
      sendPrompt(client, promptId, "Start the cancellable subagent fixture.");
      // The parent's own turn ends while the child holds; the prompt then
      // waits for the child's report.
      await waitForCondition(
        "the parent's finished turn and the held child",
        () => turnRequests(fixture).length === 3,
        TIMEOUT,
      );
      await waitForAgentText(client, "ACP_PARENT_TURN_DONE");
      client.send({
        jsonrpc: "2.0",
        id: cancelId,
        method: "session/cancel",
        params: {},
      });

      const responses = new Map<number, any>();
      const deadline = Date.now() + 3_000;
      while (responses.size < 2 && Date.now() < deadline) {
        let message: any;
        try {
          message = await client.readLine(
            Math.max(100, deadline - Date.now()),
          );
        } catch (err) {
          if (err instanceof AcpReadTimeoutError) break;
          throw err;
        }
        if (message.id === promptId || message.id === cancelId) {
          responses.set(message.id, message);
        }
      }
      expect(responses.get(cancelId)?.result).toBeNull();
      expect(responses.get(promptId)?.result?.stopReason).toBe("cancelled");
      // The cancel ends the parent's wait, not the child's work.
      expect(client.hookEvents.some(event => event.type === "delegation" && event.data.phase === "cancelled")).toBe(false);

      heldChild.resolve(configuredCompletion("local-model", "late child completion"));
      const followUp = await runPrompt(
        client,
        "Confirm the ACP server remains usable after child cancellation.",
        TIMEOUT,
      );
      expect(followUp.promptResult.result.stopReason).toBe("end_turn");
      expect(JSON.stringify(followUp)).toContain("ACP_SUBAGENT_CANCEL_FOLLOWUP_OK");
      // The late report runs after the user's prompt, on the call that sent it.
      expect(JSON.stringify(followUp)).toContain("ACP_LATE_REPORT_SEEN");
      expect(JSON.stringify(reportUpdatesFor(followUp.messages, callId).at(-1))).toContain("late child completion");
      expect(client.hookEvents.some(event => event.type === "delegation" && event.data.phase === "completed" && event.data.callId === callId)).toBe(true);
      expect(client.stderr).toBe("");
    } finally {
      heldChild.resolve(configuredCompletion("local-model", "late child cleanup"));
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

for (const via of ["session/load", "session/resume"] as const) {
  test(
    `ACP ${via} of the active session keeps a working subagent, whose report arrives once it ends`,
    async () => {
      const reloadChildPrompt = "Remain active until the session is reloaded.";
      const reloadCallId = "acp_reload_child";
      const heldChild = deferred<Response>();
      const fixture = createConfiguredProviderFixture(body => {
        if (isReview(body)) return clearReview(body);
        if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
        const raw = JSON.stringify(body);
        if (!raw.includes('"name":"subagent"')) return heldChild.promise;
        if (latestUserIsReport(body)) return configuredCompletion(body.model, "ACP_RELOAD_REPORT_SEEN");
        if (latestUserText(body).includes("Confirm the reloaded session")) {
          return configuredCompletion(body.model, "ACP_RELOAD_FOLLOWUP_OK");
        }
        if (raw.includes(reloadCallId)) return configuredCompletion(body.model, "ACP_RELOAD_PARENT_DONE");
        return configuredToolCompletion(body.model, "subagent", {
          request: { action: "message", agent: "waiter", message: reloadChildPrompt },
        }, reloadCallId);
      });
      let client: AcpClient | undefined;
      try {
        client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
        const sessionId = await startSession(client, fixture, "auto", true);
        sendPrompt(client, 7301, "Start the subagent that outlives the reload.");
        // The parent's call, its turn after the receipt, and the held child.
        await waitForCondition(
          "the parent's finished turn and the held child",
          () => turnRequests(fixture).length === 3,
          TIMEOUT,
        );
        await waitForAgentText(client, "ACP_RELOAD_PARENT_DONE");

        // The reload names the client's hooks again, as a client that reloads does.
        client.send({
          jsonrpc: "2.0",
          id: 7302,
          method: via,
          params: { sessionId, mcpServers: [], _meta: { fx: { hooks: { captureContent: true } } } },
        });
        const reloaded = await readUntilResponses(client, [7301, 7302], TIMEOUT);
        expect(reloaded.responses.get(7302).error).toBeUndefined();
        // The reload ends the parent's wait, as a cancel does, and not the child's work.
        expect(reloaded.responses.get(7301).result.stopReason).toBe("cancelled");

        heldChild.resolve(configuredCompletion("local-model", "late child completion"));
        await waitForCondition(
          "the child's finish",
          () => reloadChildOutcomes(fixture.home, sessionId).length > 0,
          TIMEOUT,
        );
        expect(reloadChildOutcomes(fixture.home, sessionId)).toEqual(["ok"]);

        const followUp = await runPrompt(client, "Confirm the reloaded session is usable.", TIMEOUT);
        expect(followUp.promptResult.result.stopReason).toBe("end_turn");
        const bodies = turnRequests(fixture).map((entry) => entry.body);
        // Nothing says junket stopped the child, and its report arrives once.
        expect(bodies.some((body) => JSON.stringify(body).includes("junket stopped before it finished"))).toBe(false);
        expect(bodies.filter((body) => latestUserIsReport(body))).toHaveLength(1);
        expect(JSON.stringify(followUp)).toContain("ACP_RELOAD_FOLLOWUP_OK");
        expect(JSON.stringify(followUp)).toContain("ACP_RELOAD_REPORT_SEEN");
        // The report completes the call that sent the work.
        expect(JSON.stringify(reportUpdatesFor(followUp.messages, reloadCallId).at(-1))).toContain("late child completion");
        const phases = client.hookEvents
          .filter((event) => event.type === "delegation" && event.data.callId === reloadCallId)
          .map((event) => event.data.phase);
        expect(phases).toContain("completed");
        expect(phases).not.toContain("failed");
        expect(phases).not.toContain("cancelled");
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
