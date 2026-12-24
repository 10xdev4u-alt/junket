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
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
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
