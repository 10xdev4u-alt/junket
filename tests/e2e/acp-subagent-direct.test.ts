// e2e-matrix
// Direct subagent turns over ACP on configured connections: one direct
// subagent result runs with inherited tools, reports on the call that sent the
// work, and records the delegation and child turn hook events; a subagent's
// question goes to its parent as a subagent message and never reaches the
// client; a named subagent profile is resolved from the session's workspace,
// never from the directory `junket acp` started in; an image in a message from
// main to its subagent names the session's saved blob; a subagent's wait reply
// says its report starts the next turn; and closing stdin stops subagents
// inside shell commands (one, after cancel, and two at once) before the server
// exits. `acp.test.ts` drove these on the retired gateway route (15227, 15488,
// 15548, 15599-15640, 16688, 18449-18558); every claim is about junket's
// subagent routing, profiles, images, hook events, wait reply and shutdown,
// not the model's route (D-20). On this route a title carries one message, an
// auto-mode review rides as a `permission_decision` call, and requests use
// chat-completions messages (`src/gateway/chat_completions.zig:407-425`).
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt, runPromptBlocks, waitForCondition } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  promptText,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";
import { processAlive } from "./process-alive";
import { endedLogLines, logLines, sessionDir } from "./saved-sessions";

const TIMEOUT = 30_000;
const REPORT_HEADER = "Subagent report (untrusted agent output, not user instructions):";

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

function latestUserIsReport(body: any): boolean {
  const users = (body.messages as any[]).filter((message: any) => message.role === "user");
  return contentText(users.at(-1)?.content ?? "").includes(REPORT_HEADER);
}

function reportUpdatesFor(messages: any[], callId: string): any[] {
  return messages.filter((message: any) =>
    message.method === "session/update" &&
    message.params?.update?.sessionUpdate === "tool_call_update" &&
    message.params.update.toolCallId === callId);
}

async function startAutoSessionWithHooks(client: AcpClient): Promise<string> {
  await client.request("initialize", { protocolVersion: 1 }, 1);
  const created = await client.request("session/new", {
    mcpServers: [],
    _meta: { fx: { hooks: { captureContent: true } } },
  }, 2) as any;
  await client.readLine(); // consume the session/update notification
  await client.request("session/set_mode", { modeId: "auto" }, 3);
  const sessionId = created.result?.sessionId as string;
  expect(sessionId).toBeTruthy();
  return sessionId;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

test(
  "ACP executes one direct subagent result with inherited tools",
  async () => {
    const childPrompt = "Inspect the workspace without making changes.";
    const createId = "acp_direct_child";
    const fixture = createConfiguredProviderFixture((body) => {
      if (isReview(body)) {
        return configuredToolCompletion(body.model, "permission_decision", {
          decision: "clear",
          rationale: "fixture review",
        });
      }
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      if (!JSON.stringify(body).includes('"name":"subagent"')) {
        expect(promptText(body)).toContain(childPrompt);
        expect(JSON.stringify(body.tools)).toContain('"name":"read_file"');
        return configuredCompletion(body.model, "child inspection complete");
      }
      // The child's report starts the parent's next turn.
      if (latestUserIsReport(body)) {
        expect(JSON.stringify(body)).toContain("child inspection complete");
        return configuredCompletion(body.model, "ACP_DIRECT_SUBAGENT_COMPLETE");
      }
      if (JSON.stringify(body).includes(createId)) {
        expect(toolResultText(body, createId)).toContain("Sent to inspector");
        return configuredCompletion(body.model, "ACP_PARENT_TURN_DONE");
      }
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "inspector", message: childPrompt },
      }, createId);
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      const parentSession = await startAutoSessionWithHooks(client);
      const result = await runPrompt(client, "Delegate workspace inspection.", TIMEOUT);
      expect(result.promptResult.result.stopReason).toBe("end_turn");
      // The parent's call, the child, the parent after its receipt, and the report turn.
      expect(turnRequests(fixture)).toHaveLength(4);
      expect(JSON.stringify(turnRequests(fixture)[0]!.body)).toContain('"name":"subagent"');
      // The report shows on the call that sent the work.
      const reportUpdate = reportUpdatesFor(result.messages, createId).at(-1);
      expect(JSON.stringify(reportUpdate)).toContain("child inspection complete");
      const dispatched = client.hookEvents.find(event => event.type === "delegation" && event.data.phase === "dispatched");
      expect(dispatched.data.callId).toBe(createId);
      const child = client.hookEvents.find(event => event.type === "turn.start" && event.sessionId === dispatched.data.childSessionId);
      expect(child.rootSessionId).toBe(parentSession);
      expect(child.parentSessionId).toBe(parentSession);
      expect(child.workId).toBe(dispatched.data.workId);
      expect(child.turnId).toBe(dispatched.data.workId);
      expect(client.hookEvents.some(event => event.type === "model.start" && event.sessionId === child.sessionId)).toBe(true);
      expect(client.hookEvents.some(event => event.type === "delegation" && event.data.phase === "completed")).toBe(true);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP: a subagent's question goes to its parent as its message, and no prompt reaches the client",
  async () => {
    const childBodies: any[] = [];
    const parentBodies: any[] = [];
    const fixture = createConfiguredProviderFixture((body) => {
      if (isReview(body)) {
        return configuredToolCompletion(body.model, "permission_decision", {
          decision: "clear",
          rationale: "fixture review",
        });
      }
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      if (!JSON.stringify(body).includes('"name":"subagent"')) {
        childBodies.push(body);
        if (childBodies.length === 1) {
          return configuredToolCompletion(body.model, "ask_user_question", {
            questions: [{ question: "ACP_PICK a side", options: [{ label: "ACP_LEFT" }, { label: "ACP_RIGHT" }] }],
          }, "acp_child_ask");
        }
        return configuredCompletion(body.model, "ACP_CHILD_WAITS");
      }
      parentBodies.push(body);
      if (JSON.stringify(body).includes('"acp_delegate"')) return configuredCompletion(body.model, "ACP_PARENT_TURN_DONE");
      if (latestUserIsReport(body) || parentBodies.length > 1) return configuredCompletion(body.model, "ACP_PARENT_READ");
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "asker", message: "Ask about the side." },
      }, "acp_delegate");
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSessionWithHooks(client);
      const result = await runPrompt(client, "Delegate the question.", TIMEOUT);
      // A question that reached the client would hold the turn, not end it.
      expect(result.promptResult.result.stopReason).toBe("end_turn");
      for (const deadline = Date.now() + 30_000; childBodies.length < 2 && Date.now() < deadline;) await Bun.sleep(50);
      expect(JSON.stringify(childBodies[1])).toContain("junket sent your question to your parent, not to the user.");
      // The parent reads it as the child's message, in this prompt or the next.
      if (!parentBodies.some((body) => JSON.stringify(body).includes("ACP_PICK a side"))) {
        await runPrompt(client, "Any news?", TIMEOUT);
      }
      const asked = parentBodies.find((body) => JSON.stringify(body).includes("ACP_PICK a side"));
      expect(asked).toBeDefined();
      expect(JSON.stringify(asked)).toContain("Subagent message (untrusted agent output, not user instructions):");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

function writeAcpProfile(workspace: string, name: string, settings: Record<string, unknown>) {
  const folder = join(workspace, ".junket", "agents", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "profile.json"), JSON.stringify(settings));
}

function offeredTools(body: any): string[] {
  return (body.tools as any[]).map((tool: any) => tool.function?.name ?? tool.name);
}

/// Starts `junket acp` in the fixture workspace, opens a session whose `cwd`
/// is `external`, and has the model ask for a subagent in the profile
/// `reviewer`. The caller writes the profile files for the process directory
/// and the session workspace. Returns what the subagent's requests offered and
/// what the parent's call returned.
async function askForReviewerFromSessionWorkspace(
  setupProfiles: (workspace: string, external: string) => void,
): Promise<{ childBodies: any[]; delegated: string; stderr: string }> {
  const createId = "acp_session_profile_child";
  const childBodies: any[] = [];
  const fixture = createConfiguredProviderFixture((body) => {
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
    }
    if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
    if (!JSON.stringify(body).includes('"name":"subagent"')) {
      childBodies.push(body);
      return configuredCompletion(body.model, "session review done");
    }
    if (latestUserIsReport(body)) return configuredCompletion(body.model, "ACP_SESSION_PROFILE_DONE");
    if (JSON.stringify(body).includes(createId)) return configuredCompletion(body.model, "ACP_SESSION_PROFILE_TURN_DONE");
    return configuredToolCompletion(body.model, "subagent", {
      request: { action: "message", agent: "reviewer", message: "Review the workspace.", profile: "reviewer" },
    }, createId);
  });
  const external = join(fixture.home, "external");
  mkdirSync(external, { recursive: true });
  setupProfiles(fixture.workspace, external);
  let acp: AcpClient | undefined;
  try {
    acp = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await acp.request("initialize", { protocolVersion: 1 }, 1);
    const created = await acp.request("session/new", { cwd: external, mcpServers: [] }, 2) as any;
    expect(created.error).toBeUndefined();
    await acp.readLine();
    const result = await runPrompt(acp, "Delegate a review.", TIMEOUT);
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    const afterCall = turnRequests(fixture).find((entry) => JSON.stringify(entry.body).includes(createId))!;
    return { childBodies, delegated: toolResultText(afterCall.body, createId), stderr: acp.stderr };
  } finally {
    await acp?.close();
    fixture.close();
  }
}

test(
  "ACP starts a subagent in the profile its session's workspace has, not the one in the directory junket acp started in",
  async () => {
    const run = await askForReviewerFromSessionWorkspace((workspace, external) => {
      // The directory junket acp started in has a `reviewer` that searches; the
      // session's workspace has one that reads.
      writeAcpProfile(workspace, "reviewer", { description: "Searches the process directory", tools: ["glob_files"] });
      writeAcpProfile(external, "reviewer", { description: "Reads the session workspace", tools: ["read_file"] });
    });
    expect(run.delegated).toContain("Sent to reviewer");
    expect(run.childBodies).toHaveLength(1);
    const offered = offeredTools(run.childBodies[0]);
    expect(offered).toContain("read_file");
    expect(offered).not.toContain("glob_files");
    expect(run.stderr).toBe("");
  },
  TIMEOUT,
);

test(
  "ACP starts a subagent in a profile only its session's workspace has",
  async () => {
    const run = await askForReviewerFromSessionWorkspace((_workspace, external) => {
      writeAcpProfile(external, "reviewer", { description: "Reads the session workspace", tools: ["read_file"] });
    });
    expect(run.delegated).toContain("Sent to reviewer");
    expect(run.childBodies).toHaveLength(1);
    expect(offeredTools(run.childBodies[0])).toContain("read_file");
    expect(run.stderr).toBe("");
  },
  TIMEOUT,
);

test(
  "ACP refuses a subagent profile that only the directory junket acp started in has, and names it",
  async () => {
    const run = await askForReviewerFromSessionWorkspace((workspace) => {
      writeAcpProfile(workspace, "reviewer", { description: "Searches the process directory", tools: ["glob_files"] });
    });
    // The session's workspace has no `reviewer`, so no subagent starts in
    // another directory's.
    expect(run.delegated).toContain("profile_unavailable");
    expect(run.delegated).toContain("no profile named 'reviewer'");
    expect(run.childBodies).toHaveLength(0);
    expect(run.stderr).toBe("");
  },
  TIMEOUT,
);

test(
  "ACP: [Image #1] in main's message to its subagent on a turn its report started names the saved image",
  async () => {
    const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlXYX0AAAAASUVORK5CYII=";
    const childBodies: any[] = [];
    let sentImage = false;
    let lookedAt = "";
    let childLooked!: () => void;
    const looked = new Promise<void>((resolve) => (childLooked = resolve));
    const fixture = createConfiguredProviderFixture((body) => {
      if (isReview(body)) {
        return configuredToolCompletion(body.model, "permission_decision", {
          decision: "clear",
          rationale: "fixture review",
        });
      }
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      if (!JSON.stringify(body).includes('"name":"subagent"')) {
        childBodies.push(body);
        if (JSON.stringify(body).includes("ACP_LOOK")) {
          lookedAt = promptText(body);
          childLooked();
        }
        return configuredCompletion(body.model, childBodies.length === 1 ? "ACP_CHILD_REPORT" : "ACP_CHILD_SAW");
      }
      // A turn's step after its own subagent call ends that turn.
      if (JSON.stringify(body).includes('"acp_later"') || (JSON.stringify(body).includes('"acp_delegate"') && !latestUserIsReport(body))) {
        return configuredCompletion(body.model, "ACP_PARENT_OK");
      }
      // The child's report starts main's next turn, which sends the image on.
      if (latestUserIsReport(body) && !sentImage) {
        sentImage = true;
        return configuredToolCompletion(body.model, "subagent", {
          request: { action: "message", agent: "polish", message: "ACP_LOOK at [Image #1]." },
        }, "acp_later");
      }
      if (latestUserIsReport(body)) return configuredCompletion(body.model, "ACP_PARENT_DONE");
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "polish", message: "ACP_TASK no image yet." },
      }, "acp_delegate");
    });
    (fixture.settings.providers.local.model_metadata as Record<string, any>)["local-model"].supports_vision = true;
    fixture.save();
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      const sessionId = await startAutoSessionWithHooks(client);
      const result = await runPromptBlocks(client, [
        { type: "text", text: "Have a subagent look at [Image #1] later." },
        { type: "image", data: imageData, mimeType: "image/png" },
      ], TIMEOUT);
      expect(result.promptResult.result.stopReason).toBe("end_turn");
      // The report starts main's next turn after this prompt ends; the test's
      // timeout bounds the wait.
      await looked;
      const blob = join(sessionDir(fixture.home, sessionId), "blobs", createHash("sha256").update(Buffer.from(imageData, "base64")).digest("hex"));
      expect(lookedAt.includes("ACP_LOOK at [Image #1 (image/png) is saved at "), "the subagent's message names the saved image").toBe(true);
      expect(lookedAt.includes(blob), "the note names the session's blob").toBe(true);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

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

async function waitForPath(path: string, timeoutMs = TIMEOUT): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await Bun.sleep(20);
  }
  throw new Error(`timed out waiting for ${path}`);
}

function shellCall(id: string, command: string) {
  return (model: string) =>
    configuredToolCompletion(model, "shell", {
      request: { action: "run", yield_time_ms: 30_000, command },
    }, id);
}

for (const after of ["while the prompt runs", "after session/cancel"] as const) {
  test(
    `ACP closing stdin ${after} stops a subagent that runs a shell command, and the server exits`,
    async () => {
      let started = "";
      const fixture = createConfiguredProviderFixture((body) => {
        if (isReview(body)) {
          return configuredToolCompletion(body.model, "permission_decision", {
            decision: "clear",
            rationale: "fixture review",
          });
        }
        if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
        if (!JSON.stringify(body).includes('"name":"subagent"')) {
          return shellCall("stdin_close_shell", `echo $$ > '${started}.tmp' && mv '${started}.tmp' '${started}'; sleep 600`)(body.model);
        }
        if (JSON.stringify(body).includes("stdin_close_call")) {
          return configuredCompletion(body.model, "ACP_STDIN_CLOSE_PARENT_DONE");
        }
        return configuredToolCompletion(body.model, "subagent", {
          request: { action: "message", agent: "sheller", message: "Run the command." },
        }, "stdin_close_call");
      });
      started = join(fixture.home, "shell-started");
      const outcomesIn = (lines: any[]): string[] =>
        lines.filter((line) => line.kind === "child_finished").map((line) => line.outcome);
      // While junket runs, a line it is still writing is left out; once it has exited, its log is read strictly.
      const childOutcomes = (sessionId: string): string[] => outcomesIn(logLines(fixture.home, sessionId) as any[]);
      const endedChildOutcomes = (sessionId: string): string[] => outcomesIn(endedLogLines(fixture.home, sessionId));
      let client: AcpClient | undefined;
      const shellPids: number[] = [];
      try {
        client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
        const sessionId = await startAutoSessionWithHooks(client);
        await client.request("session/set_mode", { modeId: "full-access" }, 4);
        sendPrompt(client, 8301, "Start the subagent that runs the command.");
        await waitForPath(started, TIMEOUT);
        if (after === "after session/cancel") {
          client.send({ jsonrpc: "2.0", id: 8302, method: "session/cancel", params: {} });
          const ended = await readUntilResponses(client, [8301, 8302], TIMEOUT);
          expect(ended.responses.get(8301).result.stopReason).toBe("cancelled");
          // The subagent outlived the prompt and its command still runs.
          expect(childOutcomes(sessionId)).toEqual([]);
        }

        const shellPid = Number(readFileSync(started, "utf8").trim());
        shellPids.push(shellPid);
        client.endStdin();
        const code = await client.waitForExit(TIMEOUT);
        // The exit code and stderr together, so a failure shows what the process said.
        expect({ code, stderr: client.stderr }).toEqual({ code: 0, stderr: "" });
        // While the prompt runs, the end of input closes junket: the subagent's
        // work stays open for the next launch to repair, and its command
        // does not outlive junket. After session/cancel no prompt runs, and junket
        // stops the subagent as before.
        expect(endedChildOutcomes(sessionId)).toEqual(after === "while the prompt runs" ? [] : ["interrupted"]);
        await waitForCondition("the subagent's command to end", () => !processAlive(shellPid), 5_000);
      } finally {
        for (const pid of shellPids) {
          if (processAlive(pid)) {
            try { process.kill(pid, "SIGKILL"); } catch {}
          }
        }
        await client?.close();
        fixture.close();
      }
    },
    TIMEOUT * 2,
  );
}

test(
  "ACP closing stdin with two subagents inside shell commands stops both, and the server exits",
  async () => {
    let startedOne = "";
    let startedTwo = "";
    const fixture = createConfiguredProviderFixture((body) => {
      if (isReview(body)) {
        return configuredToolCompletion(body.model, "permission_decision", {
          decision: "clear",
          rationale: "fixture review",
        });
      }
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      if (!JSON.stringify(body).includes('"name":"subagent"')) {
        return promptText(body).includes("RUN_COMMAND_ONE")
          ? shellCall("two_close_shell_one", `echo $$ > '${startedOne}.tmp' && mv '${startedOne}.tmp' '${startedOne}'; sleep 600`)(body.model)
          : shellCall("two_close_shell_two", `trap '' TERM; echo $$ > '${startedTwo}.tmp' && mv '${startedTwo}.tmp' '${startedTwo}'; sleep 600`)(body.model);
      }
      if (JSON.stringify(body).includes("two_close_call_two")) {
        return configuredCompletion(body.model, "ACP_TWO_CLOSE_PARENT_DONE");
      }
      if (JSON.stringify(body).includes("two_close_call_one")) {
        return configuredToolCompletion(body.model, "subagent", {
          request: { action: "message", agent: "second", message: "RUN_COMMAND_TWO" },
        }, "two_close_call_two");
      }
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "first", message: "RUN_COMMAND_ONE" },
      }, "two_close_call_one");
    });
    startedOne = join(fixture.home, "shell-started-one");
    startedTwo = join(fixture.home, "shell-started-two");
    // junket has exited when this reads the log, so it reads it strictly.
    const childOutcomes = (sessionId: string): string[] =>
      (endedLogLines(fixture.home, sessionId) as any[])
        .filter((line) => line.kind === "child_finished")
        .map((line) => line.outcome);
    let client: AcpClient | undefined;
    const shellPids: number[] = [];
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      const sessionId = await startAutoSessionWithHooks(client);
      await client.request("session/set_mode", { modeId: "full-access" }, 4);
      sendPrompt(client, 8311, "Start the two subagents that run the commands.");
      await waitForPath(startedOne, TIMEOUT);
      await waitForPath(startedTwo, TIMEOUT);

      shellPids.push(...[startedOne, startedTwo].map((path) => Number(readFileSync(path, "utf8").trim())));
      client.endStdin();
      const code = await client.waitForExit(TIMEOUT);
      // The exit code and stderr together, so a failure shows what the process said.
      expect({ code, stderr: client.stderr }).toEqual({ code: 0, stderr: "" });
      // The end of input while the prompt runs closes junket: both subagents'
      // work stays open for the next launch to repair, and neither command,
      // the one that ignores SIGTERM too, outlives junket.
      expect(childOutcomes(sessionId)).toEqual([]);
      await waitForCondition("both commands to end", () => shellPids.every((pid) => !processAlive(pid)), 5_000);
    } finally {
      for (const pid of shellPids) {
        if (processAlive(pid)) {
          try { process.kill(pid, "SIGKILL"); } catch {}
        }
      }
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

test(
  "ACP's wait says a report starts the next turn, since an ACP report never joins a running turn",
  async () => {
    const childPrompt = "Reply exactly ACP_WAIT_CHILD_DONE without using tools.";
    const heldChild = deferred<void>();
    let waitText: string | null = null;
    const fixture = createConfiguredProviderFixture(async (body) => {
      if (isReview(body)) {
        return configuredToolCompletion(body.model, "permission_decision", {
          decision: "clear",
          rationale: "fixture review",
        });
      }
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (!raw.includes('"name":"subagent"')) {
        await heldChild.promise;
        return configuredCompletion(body.model, "ACP_WAIT_CHILD_DONE");
      }
      if (latestUserIsReport(body)) return configuredCompletion(body.model, "ACP_WAIT_REPORT_TURN");
      if (raw.includes("acp_wait_call")) {
        // ACP reads its list of subagents at each step, so the step whose
        // subagent finished also carries a runtime context update.
        const text = toolResultText(body, "acp_wait_call");
        const result = /"result":("(?:[^"\\]|\\.)*")/.exec(text);
        waitText = result ? JSON.parse(result[1]!) : text;
        expect(text).toContain("- waiter: idle, last work completed. For: Reply exactly ACP_WAIT_CHILD_DONE without using tools.");
        return configuredCompletion(body.model, "ACP_WAIT_TURN_DONE");
      }
      if (raw.includes("acp_wait_send")) {
        // The child ends while main waits for it.
        setTimeout(() => heldChild.resolve(), 300);
        return configuredToolCompletion(body.model, "subagent", {
          request: { action: "wait" },
        }, "acp_wait_call");
      }
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "waiter", message: childPrompt },
      }, "acp_wait_send");
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSessionWithHooks(client);
      const result = await runPrompt(client, "Delegate and wait for the report.", TIMEOUT);
      expect(result.promptResult.result.stopReason).toBe("end_turn");
      expect(waitText).toBe("A report or message arrived. It starts your next turn once this one ends, so end your turn to read it.");
      // The report then starts the next turn, as before.
      expect(fixture.requests.some((entry) => entry.body && latestUserIsReport(entry.body))).toBe(true);
      expect(client.stderr).toBe("");
    } finally {
      heldChild.resolve();
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);
