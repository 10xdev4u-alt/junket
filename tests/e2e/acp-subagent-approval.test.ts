// e2e-matrix
// A subagent's waiting approval reaches the ACP client through main: the
// client's allow runs the child's write and the card completes, while the
// client's rejection stops the child with Permission denied by user and the
// file is never written. `acp.test.ts:15660-15744` drove both on the retired
// gateway route; every claim is about junket's subagent approval routing and
// client cards, not the model's route (D-20). On a configured connection the
// child is requested through the subagent tool, its own request carries no
// subagent tool, and the parent's approve call is a `subagent` tool call with
// action `approve` (`src/gateway/chat_completions.zig:407-425`).
//
// Six later cases (`acp.test.ts:15809-16172`, D-20) cover an unanswered
// approval that main's own check puts before the client: allowing it and
// rejecting it, a safety review that refuses with HTTP 401, cancelling while
// the child's approval waits, and allow_always reused on a second child shell
// and in main's report turn. They ran on the retired gateway route; each keeps
// its assertions on the same configured connection. On this route a review is
// a `permission_decision` tool call (`src/gateway/chat_completions.zig:440`,
// `src/core/permissions/auto_classifier.zig:2674-2678`), a 401 is a permanent
// failure (`src/core/permissions/review_retry.zig:73-84`) whose reason goes to
// the person (`src/core/tooling/tool_admission.zig:1293-1302`), title requests
// carry one message, and shell calls carry the `request` wrapper
// (`src/core/tooling/tool_args.zig:57`) every configured ACP suite uses.
//
// Four more (`acp.test.ts:16175-16388`, D-20) cover an unanswered
// always-loaded MCP tool, three children approved in one turn with
// allow_always over two rounds, main reusing that grant for a shell call in
// the same turn, and allow_always letting tty interact and stop run without
// another prompt. Parallel tool calls ride one Chat Completions assistant
// chunk with indexed `tool_calls` (`src/gateway/chat_completions_protocol.zig:884-908`).
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt } from "./fixtures/acp-client";
import { MODERN_HTTP_TOOL_RESULT, startModernMcpHttpFixture } from "./fixtures/mcp-modern-http";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";

const TIMEOUT = 30_000;
const REPORT_HEADER = "Subagent report (untrusted agent output, not user instructions):";

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isTitle = (body: any) => body.messages?.length === 1;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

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

function latestUserText(body: any): string {
  const users = (body.messages as any[]).filter((message: any) => message.role === "user");
  return contentText(users.at(-1)?.content ?? "");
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

/// A streamed assistant turn that calls several tools at once.
function configuredToolCalls(model: string, calls: Array<{ id: string; name: string; args: unknown }>) {
  return chatSse(model, [
    {
      delta: {
        role: "assistant",
        tool_calls: calls.map((call, index) => ({
          index,
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      },
      finish_reason: null,
    },
    { delta: {}, finish_reason: "tool_calls" },
  ]);
}

function writeAcpProfile(workspace: string, name: string, settings: Record<string, unknown>) {
  const folder = join(workspace, ".junket", "agents", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "profile.json"), JSON.stringify(settings));
}

/// One approval flow: the parent delegates a write to the `writer` profile
/// whose permission mode is ask, the child requests the client through main,
/// and the client answers with `permissionOption`.
async function runSubagentApproval(
  fixture: Fixture,
  target: string,
  permissionOption: "allow_once" | "reject_once",
  childBodies: any[],
) {
  const client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
  await client.request("initialize", { protocolVersion: 1 }, 1);
  const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
  expect(created.error).toBeUndefined();
  await client.readLine();
  await client.request("session/set_mode", { modeId: "auto" }, 3);
  await client.request("session/set_mode", { modeId: "ask" }, 4);
  client.setPermissionOption(permissionOption);
  return { client, run: await runPrompt(client, "Delegate the write.", TIMEOUT) };
}

function approvalRespond(target: string, reject: boolean, childBodies: any[]) {
  return (body: any) => {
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
        return configuredToolCompletion(body.model, "write_file", {
          path: target,
          content: reject ? "ACP_PARENT_REJECTED\n" : "ACP_PARENT_APPROVED\n",
        }, "child_write");
      }
      if (reject) {
        return configuredCompletion(
          body.model,
          JSON.stringify(body).includes("Permission denied by user") ? "CHILD_SAW_DENY" : "CHILD_NO_DENY",
        );
      }
      return configuredCompletion(body.model, "CHILD_WROTE");
    }
    if (JSON.stringify(body).includes("I wait for your approval to run") && !JSON.stringify(body).includes("main_approve")) {
      return configuredToolCompletion(body.model, "subagent", { action: "approve", agent: "writer" }, "main_approve");
    }
    if (JSON.stringify(body).includes("main_approve") && !latestUserIsReport(body)) {
      return configuredCompletion(body.model, "MAIN_APPROVED");
    }
    if (latestUserIsReport(body)) return configuredCompletion(body.model, "PARENT_DONE");
    // Main ends the turn that delegated; the child's note wakes its next.
    if (JSON.stringify(body).includes("main_delegate")) return configuredCompletion(body.model, "MAIN_SENT");
    return configuredToolCompletion(body.model, "subagent", {
      request: { action: "message", agent: "writer", message: "Write the file." },
    }, "main_delegate");
  };
}

function clearReview(body: any) {
  return configuredToolCompletion(body.model, "permission_decision", {
    decision: "clear",
    rationale: "fixture review",
  });
}

/// A parent that delegates a write to `writer`, ends the turn reporting the
/// child's waiting approval without answering it, and finishes the prompt when
/// the child's report arrives. `childReply` answers the child after its write.
function unansweredApprovalRespond(
  target: string,
  writeContent: string,
  childBodies: any[],
  childReply: (body: any) => Response,
) {
  return (body: any) => {
    if (isReview(body)) return clearReview(body);
    if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
    const raw = JSON.stringify(body);
    if (!raw.includes('"name":"subagent"')) {
      childBodies.push(body);
      if (childBodies.length === 1) {
        return configuredToolCompletion(body.model, "write_file", {
          path: target,
          content: writeContent,
        }, "child_write");
      }
      return childReply(body);
    }
    if (latestUserIsReport(body)) return configuredCompletion(body.model, "PARENT_DONE");
    if (raw.includes("I wait for your approval to run")) {
      return configuredCompletion(body.model, "MAIN_LEFT_UNANSWERED");
    }
    if (raw.includes("main_delegate")) return configuredCompletion(body.model, "MAIN_SENT");
    return configuredToolCompletion(body.model, "subagent", {
      request: { action: "message", agent: "writer", message: "Write the file." },
    }, "main_delegate");
  };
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

/// Opens a session in `auto` mode, and in `ask` mode too when `askMode` is set.
async function startSession(client: AcpClient, fixture: Fixture, askMode: boolean) {
  await client.request("initialize", { protocolVersion: 1 }, 1);
  const created = await client.request("session/new", {
    cwd: fixture.workspace,
    mcpServers: [],
  }, 2) as any;
  expect(created.error).toBeUndefined();
  await client.readLine();
  await client.request("session/set_mode", { modeId: "auto" }, 3);
  if (askMode) await client.request("session/set_mode", { modeId: "ask" }, 4);
}

test(
  "ACP sends a subagent's approval to main, and main's approve asks the client",
  async () => {
    let target = "";
    const childBodies: any[] = [];
    const fixture = createConfiguredProviderFixture((body) => approvalRespond(target, false, childBodies)(body));
    target = join(fixture.workspace, "parent-approved.txt");
    writeAcpProfile(fixture.workspace, "writer", {
      description: "Writes one file",
      tools: ["write_file"],
      permission_mode: "ask",
    });
    let client: AcpClient | undefined;
    try {
      const started = await runSubagentApproval(fixture, target, "allow_once", childBodies);
      client = started.client;
      const run = started.run;

      expect(run.promptResult.result.stopReason).toBe("end_turn");
      // The client is asked about the child's waiting call, which main's own
      // check put in front of it (RULES.md R4.1, R4.3).
      const permissions = run.messages.filter(
        (message: any) => message.method === "session/request_permission",
      );
      expect(permissions).toHaveLength(1);
      // The card is the child's own, named for it, so it cannot reuse one of
      // main's cards.
      expect(permissions[0]!.params.toolCall.toolCallId).toBe("subagent:writer:child_write");
      expect(permissions[0]!.params.toolCall.name).toBe("write_file");
      expect(permissions[0]!.params.toolCall.rawInput).toEqual({
        path: target,
        content: "ACP_PARENT_APPROVED\n",
      });
      // The child's call is published as a pending tool call under that id
      // before the request, so the client can place the question on it.
      const pendingIndex = run.messages.findIndex(
        (message: any) =>
          message.params?.update?.toolCallId === "subagent:writer:child_write" &&
          message.params.update.status === "pending",
      );
      const permissionIndex = run.messages.indexOf(permissions[0]!);
      expect(pendingIndex).toBeGreaterThanOrEqual(0);
      expect(pendingIndex).toBeLessThan(permissionIndex);
      expect(String(run.messages[pendingIndex]?.params.update.title)).toContain("writer");
      // The check's answer finishes the card, so the turn's end does not
      // report it as a call whose completion went missing.
      expect(run.messages.some(
        (message: any) =>
          message.params?.update?.toolCallId === "subagent:writer:child_write" &&
          message.params.update.status === "completed",
      )).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("ACP_PARENT_APPROVED\n");
      expect(childBodies).toHaveLength(2);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP sends a subagent's approval to main, and the client's rejection stops the child",
  async () => {
    let target = "";
    const childBodies: any[] = [];
    const fixture = createConfiguredProviderFixture((body) => approvalRespond(target, true, childBodies)(body));
    target = join(fixture.workspace, "parent-rejected.txt");
    writeAcpProfile(fixture.workspace, "writer", {
      description: "Writes one file",
      tools: ["write_file"],
      permission_mode: "ask",
    });
    let client: AcpClient | undefined;
    try {
      const started = await runSubagentApproval(fixture, target, "reject_once", childBodies);
      client = started.client;
      const run = started.run;

      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const permissions = run.messages.filter(
        (message: any) => message.method === "session/request_permission",
      );
      expect(permissions).toHaveLength(1);
      expect(permissions[0]!.params.toolCall.toolCallId).toBe("subagent:writer:child_write");
      expect(existsSync(target)).toBe(false);
      // A refused check fails the card with its reason, not as a missing one.
      expect(run.messages.some(
        (message: any) =>
          message.params?.update?.toolCallId === "subagent:writer:child_write" &&
          message.params.update.status === "failed",
      )).toBe(true);
      expect(childBodies).toHaveLength(2);
      // The child reads the client's refusal as its action's result.
      expect(JSON.stringify(childBodies[1])).toContain("Permission denied by user");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP asks the client when the parent ends its turn without answering a subagent's approval",
  async () => {
    let target = "";
    const childBodies: any[] = [];
    const fixture = createConfiguredProviderFixture(body => unansweredApprovalRespond(
      target,
      "ACP_UNANSWERED_ALLOWED\n",
      childBodies,
      (childBody) => configuredCompletion(childBody.model, "CHILD_WROTE"),
    )(body));
    target = join(fixture.workspace, "unanswered-allowed.txt");
    writeAcpProfile(fixture.workspace, "writer", {
      description: "Writes one file",
      tools: ["write_file"],
      permission_mode: "ask",
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startSession(client, fixture, true);
      client.setPermissionOption("allow_once");

      const run = await runPrompt(client, "Delegate the write.", 5_000);

      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const permissions = run.messages.filter(
        (message: any) => message.method === "session/request_permission",
      );
      expect(permissions).toHaveLength(1);
      expect(permissions[0]!.params.toolCall.toolCallId).toBe("subagent:writer:child_write");
      expect(permissions[0]!.params.toolCall.name).toBe("write_file");
      expect(permissions[0]!.params.toolCall.rawInput).toEqual({
        path: target,
        content: "ACP_UNANSWERED_ALLOWED\n",
      });
      expect(readFileSync(target, "utf8")).toBe("ACP_UNANSWERED_ALLOWED\n");
      expect(childBodies).toHaveLength(2);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

// A subagent's safety review that gives no decision goes to main as an
// approval request, never a silent hold. Main's turn leaves it unanswered,
// so junket runs the call through main's own check, whose review gives no
// decision either, and the client sees one prompt
// (`tests/tla/auto_classifier/ReviewWait.tla` NoSilentHold).
test(
  "ACP asks the client once when a subagent's safety review gives no decision",
  async () => {
    let marker = "";
    const childBodies: any[] = [];
    const reviewerRefuses = () => new Response(
      JSON.stringify({ error: { message: "unauthorized" } }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return reviewerRefuses();
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (!raw.includes('"name":"subagent"')) {
        childBodies.push(body);
        if (childBodies.length === 1) {
          return configuredToolCompletion(body.model, "shell", {
            request: { action: "run", command: `printf ran > ${JSON.stringify(marker)}` },
          }, "child_command");
        }
        return configuredCompletion(body.model, "CHILD_DONE");
      }
      if (latestUserIsReport(body)) return configuredCompletion(body.model, "PARENT_DONE");
      if (raw.includes("I wait for your approval to run")) {
        return configuredCompletion(body.model, "MAIN_LEFT_UNANSWERED");
      }
      if (raw.includes("main_delegate")) return configuredCompletion(body.model, "MAIN_SENT");
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "worker", message: "Run the command." },
      }, "main_delegate");
    });
    marker = join(fixture.workspace, "child-review-unavailable.txt");
    writeAcpProfile(fixture.workspace, "worker", {
      description: "Runs one command",
      tools: ["shell"],
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startSession(client, fixture, false);
      client.setPermissionOption("allow_once");

      const run = await runPrompt(client, "Delegate the command.", TIMEOUT);

      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const permissions = run.messages.filter(
        (message: any) => message.method === "session/request_permission",
      );
      expect(permissions).toHaveLength(1);
      expect(permissions[0]!.params.toolCall.toolCallId).toBe("subagent:worker:child_command");
      expect(permissions[0]!.params.toolCall.content).toEqual([{
        type: "content",
        content: {
          type: "text",
          text: "Safety review unavailable: the reviewer refused the request (HTTP 401). Allow or reject this action yourself.",
        },
      }]);
      // The child's review and main's check each asked the reviewer once.
      expect(fixture.requests.filter((entry) => isReview(entry.body))).toHaveLength(2);
      expect(readFileSync(marker, "utf8")).toBe("ran");
      expect(childBodies).toHaveLength(2);
      expect(JSON.stringify(childBodies[1]!)).not.toContain("review_unavailable");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP denies an unanswered subagent approval when the client rejects the request",
  async () => {
    let target = "";
    const childBodies: any[] = [];
    const fixture = createConfiguredProviderFixture(body => unansweredApprovalRespond(
      target,
      "ACP_UNANSWERED_REJECTED\n",
      childBodies,
      (childBody) => configuredCompletion(
        childBody.model,
        JSON.stringify(childBody).includes("Permission denied by user")
          ? "CHILD_SAW_DENY"
          : "CHILD_NO_DENY",
      ),
    )(body));
    target = join(fixture.workspace, "unanswered-rejected.txt");
    writeAcpProfile(fixture.workspace, "writer", {
      description: "Writes one file",
      tools: ["write_file"],
      permission_mode: "ask",
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startSession(client, fixture, true);
      client.setPermissionOption("reject_once");

      const run = await runPrompt(client, "Delegate the write.", 5_000);

      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const permissions = run.messages.filter(
        (message: any) => message.method === "session/request_permission",
      );
      expect(permissions).toHaveLength(1);
      expect(permissions[0]!.params.toolCall.toolCallId).toBe("subagent:writer:child_write");
      expect(existsSync(target)).toBe(false);
      expect(childBodies).toHaveLength(2);
      expect(JSON.stringify(childBodies[1]!)).toContain("Permission denied by user");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP ends a prompt as cancelled when session/cancel arrives while an unanswered subagent approval waits",
  async () => {
    let target = "";
    const childBodies: any[] = [];
    const fixture = createConfiguredProviderFixture(body => unansweredApprovalRespond(
      target,
      "ACP_UNANSWERED_CANCELLED\n",
      childBodies,
      (childBody) => configuredCompletion(childBody.model, "CHILD_AFTER_CANCEL"),
    )(body));
    target = join(fixture.workspace, "unanswered-cancelled.txt");
    writeAcpProfile(fixture.workspace, "writer", {
      description: "Writes one file",
      tools: ["write_file"],
      permission_mode: "ask",
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startSession(client, fixture, true);
      client.setHoldPermissionRequests(true);

      sendPrompt(client, 9001, "Delegate the write.");
      let permissionReq: any = null;
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const remaining = Math.max(100, deadline - Date.now());
        const msg = await client.readLine(remaining).catch((err) => {
          if (err instanceof AcpReadTimeoutError) {
            throw new Error("Timed out waiting for session/request_permission on unanswered subagent approval");
          }
          throw err;
        }) as any;
        if (msg.method === "session/request_permission") {
          permissionReq = msg;
          break;
        }
      }
      expect(permissionReq).not.toBeNull();
      expect(permissionReq.params.toolCall.toolCallId).toBe("subagent:writer:child_write");

      client.send({ jsonrpc: "2.0", id: 9002, method: "session/cancel", params: {} });
      const ended = await readUntilResponses(client, [9001, 9002], 5_000);
      expect(ended.responses.get(9001).result.stopReason).toBe("cancelled");
      expect(ended.responses.get(9002).error).toBeUndefined();
      expect(existsSync(target)).toBe(false);
      client.endStdin();
      expect(await client.waitForExit(5_000)).toBe(0);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP reuses allow_always on a second unanswered subagent shell command",
  async () => {
    const childBodies: any[] = [];
    let childStep = 0;
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (!raw.includes('"name":"subagent"')) {
        childBodies.push(body);
        childStep++;
        if (childStep === 1) {
          return configuredToolCompletion(body.model, "shell", {
            request: { action: "run", command: "printf hello-always" },
          }, "sh1");
        }
        if (childStep === 2) {
          return configuredToolCompletion(body.model, "shell", {
            request: { action: "run", command: "printf hello-always" },
          }, "sh2");
        }
        return configuredCompletion(body.model, "CHILD_SHELL_DONE");
      }
      if (latestUserIsReport(body)) return configuredCompletion(body.model, "PARENT_DONE");
      if (raw.includes("I wait for your approval to run")) {
        return configuredCompletion(body.model, "LEFT_UNANSWERED");
      }
      if (raw.includes("m_sh")) return configuredCompletion(body.model, "SENT");
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "runner", message: "Run the shell command twice." },
      }, "m_sh");
    });
    writeAcpProfile(fixture.workspace, "runner", {
      description: "Runs shell commands",
      tools: ["shell"],
      permission_mode: "ask",
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startSession(client, fixture, true);
      client.setPermissionOption("allow_always");

      const run = await runPrompt(client, "Delegate two shell runs.", 8_000);

      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const permissions = run.messages.filter(
        (message: any) => message.method === "session/request_permission",
      );
      expect(permissions).toHaveLength(1);
      expect(permissions[0]!.params.toolCall.toolCallId).toBe("subagent:runner:sh1");
      expect(childStep).toBe(3);
      // The reused grant ran the second shell call, not just skipped its prompt.
      expect(childBodies).toHaveLength(3);
      const sh2 = toolResultText(childBodies[2]!, "sh2");
      expect(sh2).toContain('"state":"completed"');
      expect(sh2).toContain('"exit_code":0');
      expect(sh2).toContain('"output_delta":"hello-always"');
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP reuses unanswered subagent allow_always grant in main's report turn without stale pointer",
  async () => {
    let seedTarget = "";
    let childStep = 0;
    let mainReportShellCalled = false;
    let mainReportBody: any = null;
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (!raw.includes('"name":"subagent"')) {
        childStep++;
        if (childStep === 1) {
          return configuredToolCompletion(body.model, "shell", {
            request: { action: "run", command: "printf report-grant-test" },
          }, "sh_child");
        }
        return configuredCompletion(body.model, "CHILD_DONE");
      }
      if (raw.includes("SEED_GRANT") && !raw.includes("DELEGATE_SHELL")) {
        if (raw.includes("seed_write")) return configuredCompletion(body.model, "SEEDED");
        return configuredToolCompletion(body.model, "write_file", {
          path: seedTarget,
          content: "seed\n",
        }, "seed_write");
      }
      if (latestUserIsReport(body)) {
        if (!mainReportShellCalled) {
          mainReportShellCalled = true;
          return configuredToolCompletion(body.model, "shell", {
            request: { action: "run", command: "printf report-grant-test" },
          }, "sh_main_report");
        }
        mainReportBody = body;
        return configuredCompletion(body.model, "REPORT_SHELL_DONE");
      }
      if (raw.includes("I wait for your approval to run")) {
        return configuredCompletion(body.model, "LEFT_UNANSWERED");
      }
      if (raw.includes("m_sh")) return configuredCompletion(body.model, "SENT");
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "runner", message: "Run the shell command." },
      }, "m_sh");
    });
    seedTarget = join(fixture.workspace, "seed.txt");
    writeAcpProfile(fixture.workspace, "runner", {
      description: "Runs shell commands",
      tools: ["shell"],
      permission_mode: "ask",
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startSession(client, fixture, true);
      client.setPermissionOption("allow_always");

      const first = await runPrompt(client, "SEED_GRANT", 8_000);
      expect(first.promptResult.result.stopReason).toBe("end_turn");

      const second = await runPrompt(client, "DELEGATE_SHELL", 8_000);
      expect(second.promptResult.result.stopReason).toBe("end_turn");
      const permissions = second.messages.filter(
        (message: any) => message.method === "session/request_permission",
      );
      expect(permissions.map((message: any) => message.params.toolCall.toolCallId)).toEqual([
        "subagent:runner:sh_child",
      ]);
      expect(mainReportShellCalled).toBe(true);
      // Main's report shell ran under the reused grant, not a stale deny.
      expect(mainReportBody).not.toBeNull();
      const shMain = toolResultText(mainReportBody, "sh_main_report");
      expect(shMain).toContain('"state":"completed"');
      expect(shMain).toContain('"exit_code":0');
      expect(shMain).toContain('"output_delta":"report-grant-test"');
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP sends session/request_permission for an unanswered always-loaded MCP tool",
  async () => {
    const httpFixture = startModernMcpHttpFixture("json");
    const childBodies: any[] = [];
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (!raw.includes('"name":"subagent"')) {
        childBodies.push(body);
        if (childBodies.length === 1) {
          return configuredToolCompletion(body.model, "toolbox", {
            run: "mcp_fixture_echo",
            arguments: { text: "hello-mcp" },
          }, "child_mcp_1");
        }
        return configuredCompletion(body.model, "CHILD_MCP_DONE");
      }
      if (latestUserIsReport(body)) return configuredCompletion(body.model, "PARENT_DONE");
      if (raw.includes("I wait for your approval to run")) {
        return configuredCompletion(body.model, "LEFT_UNANSWERED");
      }
      if (raw.includes("m_mcp")) return configuredCompletion(body.model, "SENT");
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "caller", message: "Call mcp_fixture_echo." },
      }, "m_mcp");
    });
    writeAcpProfile(fixture.workspace, "caller", {
      description: "Calls MCP tools",
      permission_mode: "ask",
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await client.request("initialize", { protocolVersion: 1 }, 1);
      const created = await client.request("session/new", {
        cwd: fixture.workspace,
        mcpServers: [{
          type: "http",
          name: "fixture",
          url: httpFixture.url,
          headers: [{ name: "X-Workspace", value: "acp" }],
        }],
      }, 2) as any;
      expect(created.error).toBeUndefined();
      await client.readLine();
      await client.request("session/set_mode", { modeId: "ask" }, 3);
      client.setPermissionOption("allow_once");

      const run = await runPrompt(client, "Delegate MCP call.", 8_000);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const permissions = run.messages.filter(
        (message: any) => message.method === "session/request_permission",
      );
      expect(permissions).toHaveLength(1);
      expect(permissions[0]!.params.toolCall.toolCallId).toBe("subagent:caller:child_mcp_1");
      expect(childBodies).toHaveLength(2);
      expect(JSON.stringify(childBodies[1]!)).toContain(MODERN_HTTP_TOOL_RESULT);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
      httpFixture.stop();
    }
  },
  TIMEOUT,
);

test(
  "2019_T1: parallel subagent approve with allow_always completes cleanly without race or crash",
  async () => {
    let w2Path = "";
    let w3Path = "";
    let round = 0;
    const steps: Record<string, number> = { w1: 0, w2: 0, w3: 0 };
    let notesSeen = 0;
    let parallelApproved = false;
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (!raw.includes('"name":"subagent"')) {
        if (raw.includes("TASK_W1_")) {
          steps.w1++;
          const r = round;
          if (steps.w1 === r) {
            return configuredToolCompletion(body.model, "shell", {
              request: { action: "run", command: `printf uaf_${r}` },
            }, `w1_sh_${r}`);
          }
          return configuredCompletion(body.model, "W1_DONE");
        }
        if (raw.includes("TASK_W2_")) {
          steps.w2++;
          const r = round;
          if (steps.w2 === r) {
            return configuredToolCompletion(body.model, "write_file", {
              path: w2Path,
              content: `w2_${r}\n`,
            }, `w2_wr_${r}`);
          }
          return configuredCompletion(body.model, "W2_DONE");
        }
        steps.w3++;
        const r = round;
        if (steps.w3 === r) {
          return configuredToolCompletion(body.model, "write_file", {
            path: w3Path,
            content: `w3_${r}\n`,
          }, `w3_wr_${r}`);
        }
        return configuredCompletion(body.model, "W3_DONE");
      }
      if (raw.includes("SEED_SHELL") && !raw.includes("ROUND_")) {
        if (raw.includes("seed_sh")) return configuredCompletion(body.model, "SEEDED");
        return configuredToolCompletion(body.model, "shell", {
          request: { action: "run", command: "printf seed_grant" },
        }, "seed_sh");
      }
      if (latestUserIsReport(body)) return configuredCompletion(body.model, "REPORT_OK");
      if (latestUserText(body).includes("I wait for your approval")) {
        notesSeen++;
        if (notesSeen >= 3 && !parallelApproved) {
          parallelApproved = true;
          return configuredToolCalls(body.model, [
            { id: `app_w1_${round}`, name: "subagent", args: { request: { action: "approve", agent: "w1" } } },
            { id: `app_w2_${round}`, name: "subagent", args: { request: { action: "approve", agent: "w2" } } },
            { id: `app_w3_${round}`, name: "subagent", args: { request: { action: "approve", agent: "w3" } } },
          ]);
        }
        return configuredCompletion(body.model, "WAITING_FOR_ALL_THREE");
      }
      if (raw.includes(`spawn_${round}_w1`)) return configuredCompletion(body.model, "SPAWNED");
      return configuredToolCalls(body.model, [
        {
          id: `spawn_${round}_w1`,
          name: "subagent",
          args: { request: { action: "message", agent: "w1", message: `TASK_W1_${round}` } },
        },
        {
          id: `spawn_${round}_w2`,
          name: "subagent",
          args: { request: { action: "message", agent: "w2", message: `TASK_W2_${round}` } },
        },
        {
          id: `spawn_${round}_w3`,
          name: "subagent",
          args: { request: { action: "message", agent: "w3", message: `TASK_W3_${round}` } },
        },
      ]);
    });
    w2Path = join(fixture.workspace, "w2.txt");
    const external = join(fixture.home, "external");
    mkdirSync(external, { recursive: true });
    w3Path = join(external, "w3.txt");
    writeAcpProfile(fixture.workspace, "w1", { description: "Sheller", tools: ["shell"], permission_mode: "ask" });
    writeAcpProfile(fixture.workspace, "w2", { description: "Writer 2", tools: ["write_file"], permission_mode: "ask" });
    writeAcpProfile(fixture.workspace, "w3", { description: "Writer 3", tools: ["write_file"], permission_mode: "ask" });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startSession(client, fixture, true);
      client.setPermissionOption("allow_always");

      const seed = await runPrompt(client, "SEED_SHELL", 10_000);
      expect(seed.promptResult.result.stopReason).toBe("end_turn");

      for (let r = 1; r <= 2; r++) {
        round = r;
        notesSeen = 0;
        parallelApproved = false;
        const res = await runPrompt(client, `ROUND_${r}`, 15_000);
        expect(res.promptResult.result.stopReason).toBe("end_turn");
      }
      expect(client.stderr).not.toContain("ThreadSanitizer");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

test(
  "2019_T2: same-turn subagent approve allow_always satisfies main shell call without second prompt",
  async () => {
    let childStep = 0;
    let approvedChild = false;
    let mainCalledShell = false;
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (!raw.includes('"name":"subagent"')) {
        childStep++;
        if (childStep === 1) {
          return configuredToolCompletion(body.model, "shell", {
            request: { action: "run", command: "printf same-turn-grant" },
          }, "sh_child");
        }
        return configuredCompletion(body.model, "CHILD_DONE");
      }
      if (latestUserIsReport(body)) return configuredCompletion(body.model, "PARENT_REPORT_DONE");
      if (raw.includes("I wait for your approval to run")) {
        if (!approvedChild) {
          approvedChild = true;
          return configuredToolCompletion(body.model, "subagent", {
            request: { action: "approve", agent: "runner" },
          }, "app_1");
        }
        if (!mainCalledShell) {
          mainCalledShell = true;
          return configuredToolCompletion(body.model, "shell", {
            request: { action: "run", command: "printf same-turn-grant" },
          }, "sh_main_same_turn");
        }
        return configuredCompletion(body.model, "MAIN_SAME_TURN_DONE");
      }
      if (raw.includes("m_sh")) return configuredCompletion(body.model, "SENT");
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "runner", message: "Run shell." },
      }, "m_sh");
    });
    writeAcpProfile(fixture.workspace, "runner", {
      description: "Runs shell",
      tools: ["shell"],
      permission_mode: "ask",
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startSession(client, fixture, true);
      client.setPermissionOption("allow_always");

      const run = await runPrompt(client, "Delegate and run same shell in same turn.", 12_000);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const permissions = run.messages.filter(
        (message: any) => message.method === "session/request_permission",
      );
      expect(permissions.map((message: any) => message.params.toolCall.toolCallId)).toEqual([
        "subagent:runner:sh_child",
      ]);
      expect(mainCalledShell).toBe(true);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "2019_T3: allow_always on subagent shell interact lets next interact and stop run without prompt",
  async () => {
    let childStep = 0;
    let capturedSessionId = "";
    let client: AcpClient | undefined;
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return clearReview(body);
      if (isTitle(body)) return configuredCompletion(body.model, "Fixture session");
      const raw = JSON.stringify(body);
      if (!raw.includes('"name":"subagent"')) {
        childStep++;
        if (childStep === 1) {
          return configuredToolCompletion(body.model, "shell", {
            request: { action: "run", command: "cat", tty: true, yield_time_ms: 200 },
          }, "tty_run");
        }
        const m = raw.match(/session_id[^\w-]*([A-Za-z0-9_-]+)/);
        if (m && !capturedSessionId) capturedSessionId = m[1]!;
        const sid = capturedSessionId || "missing";
        if (childStep === 2) {
          client?.setPermissionOption("allow_always");
          return configuredToolCompletion(body.model, "shell", {
            request: { action: "interact", session_id: sid, chars: "hi1\n", yield_time_ms: 200 },
          }, "tty_int1");
        }
        if (childStep === 3) {
          return configuredToolCompletion(body.model, "shell", {
            request: { action: "interact", session_id: sid, chars: "hi2\n", yield_time_ms: 200 },
          }, "tty_int2");
        }
        if (childStep === 4) {
          return configuredToolCompletion(body.model, "shell", {
            request: { action: "stop", session_id: sid, force: true },
          }, "tty_stop");
        }
        return configuredCompletion(body.model, "CHILD_TTY_DONE");
      }
      if (latestUserIsReport(body)) return configuredCompletion(body.model, "PARENT_DONE");
      if (raw.includes("I wait for your approval")) {
        return configuredCompletion(body.model, "LEFT_UNANSWERED");
      }
      if (raw.includes("m_tty")) return configuredCompletion(body.model, "SENT");
      return configuredToolCompletion(body.model, "subagent", {
        request: { action: "message", agent: "term", message: "Start cat tty and interact twice." },
      }, "m_tty");
    });
    writeAcpProfile(fixture.workspace, "term", {
      description: "Uses tty shell",
      tools: ["shell"],
      permission_mode: "ask",
    });
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startSession(client, fixture, true);
      client.setPermissionOption("allow_once");

      const run = await runPrompt(client, "Delegate tty interact.", 15_000);
      expect(run.promptResult.result.stopReason).toBe("end_turn");
      const permissions = run.messages.filter(
        (message: any) => message.method === "session/request_permission",
      );
      expect(permissions.map((message: any) => message.params.toolCall.toolCallId)).toEqual([
        "subagent:term:tty_run",
        "subagent:term:tty_int1",
      ]);
      expect(childStep).toBe(5);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);
