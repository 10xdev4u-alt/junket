// e2e-matrix
// A managed shell tool call with `tty: true` runs on the terminal backend ACP
// owns itself, not on the shared host daemon: the tool result reports a
// completed tty command with exit 0, the ACP process writes no stderr, and no
// host state directory appears under the fixture home. `acp.test.ts` drove this
// on the retired gateway route; the claim is about the managed shell TTY path,
// not the model's route (D-20).
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";
import { terminalFixtureShell } from "./tmux-helpers";

const TIMEOUT = 30_000;
const TERMINAL_FIXTURE_SHELL = terminalFixtureShell();

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;
type Reply = (model: string) => Response;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// One scripted reply per turn; the title carries the prompt alone and is
/// answered without taking a step, and an auto-mode review is answered clear.
function scripted(replies: Reply[]) {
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

/// The conversation's requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

async function startAutoSession(client: AcpClient) {
  await client.request("initialize", { protocolVersion: 1 }, 1);
  const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
  await client.readLine(); // consume session/update notification
  await client.request("session/set_mode", { modeId: "auto" }, 3);
  const sessionId = created.result?.sessionId as string;
  expect(sessionId).toBeTruthy();
  return sessionId;
}

test(
  "ACP executes the shared managed shell TTY path",
  async () => {
    const toolCallId = "acp_shell_tty_1";
    const fixture = createConfiguredProviderFixture(scripted([
      (model) => configuredToolCompletion(model, "shell", {
        request: {
          action: "run",
          cwd: fixture.workspace,
          command: "printf ACP_PUBLIC_SHELL_TTY",
          shell: {
            kind: "executable",
            path: TERMINAL_FIXTURE_SHELL,
            clean_start: true,
          },
          tty: true,
          yield_time_ms: 30_000,
        },
      }, toolCallId),
      (model) => configuredCompletion(model, "ACP public shell complete"),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      client.setPermissionOption("allow_once");
      await startAutoSession(client);
      await client.request("session/set_mode", { modeId: "ask" }, 4);
      const result = await runPrompt(
        client,
        "Run the managed shell TTY fixture.",
        TIMEOUT,
      );

      expect(result.promptResult.result.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(2);
      const toolResult = toolResultText(
        turnRequests(fixture)[1]!.body,
        toolCallId,
      );
      expect(toolResult).toContain('"state":"completed"');
      expect(toolResult).toContain('"backend":"tty"');
      expect(toolResult).toContain('"exit_code":0');
      expect(toolResult).not.toContain("owner_authority");
      expect(toolResult).not.toContain("proof");
      expect(client.stderr).toBe("");
      await client.close();
      // The ACP process owned the terminal itself: no host daemon state.
      expect(existsSync(join(fixture.home, ".junket", "terminal-host-v7"))).toBe(false);
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);
