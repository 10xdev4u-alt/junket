// e2e-matrix
// What a 2026 MCP `input_required` round gives back when its keys and state
// carry hostile bytes: junket must hand the server the same raw JSON tokens and
// the same opaque state it sent, whatever the editor answered, and a retry must
// reuse the original call. `acp.test.ts` drove this on the retired gateway
// route; every claim is about the MCP round, not about the model's route (D-20).
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import { MCP_TOOL_NAME } from "./fixtures/acp-mcp";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";
import { RAW_ANSWER, RAW_KEYS, RAW_STATE, expectRawRetry, rawLinesAt, rawRequests } from "./mcp-raw-rounds";
import { processAlive } from "./process-alive";

const TIMEOUT = 30_000;
const MCP_STDIO_FIXTURE = join(import.meta.dirname, "fixtures", "mcp-modern-stdio.mjs");

/// The model reaches the supplied server through Junket's toolbox: select it,
/// run it, then answer. Auto mode's review and the title request are answered
/// first, so they never take a scripted step.
function selectRunThenAnswer(selectId: string, callId: string, text: string) {
  const steps = [
    ["toolbox", { open: MCP_TOOL_NAME }],
    ["toolbox", { run: MCP_TOOL_NAME, arguments: { text } }],
  ] as const;
  let step = 0;
  return (body: any) => {
    if (body.tools?.some((tool: any) => tool.function?.name === "permission_decision")) {
      return configuredToolCompletion(body.model, "permission_decision", { decision: "clear", rationale: "fixture review" });
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    const next = steps[step];
    step += 1;
    if (next) return configuredToolCompletion(body.model, next[0], next[1], step === 1 ? selectId : callId);
    return configuredCompletion(body.model, "ACP raw round complete");
  };
}

// A 2026 round's keys and requestState go back as the server wrote them, whatever
// the editor answers (mcp-raw-rounds.ts has the bytes).
for (const [name, answers, steps] of [
  ["accepts every request", [RAW_ANSWER.accept("f1"), RAW_ANSWER.accept("f2"), RAW_ANSWER.accept("f3")], ["accept", "accept", "accept"]],
  ["declines the first and accepts the rest", [RAW_ANSWER.decline, RAW_ANSWER.accept("f2"), RAW_ANSWER.accept("f3")], ["decline", "accept", "accept"]],
  ["cancels the second, which cancels the rest", [RAW_ANSWER.accept("f1"), RAW_ANSWER.cancel, RAW_ANSWER.cancel], ["accept", "cancel"]],
] as const) {
  test(
    `ACP gives a round's keys and requestState back as the server wrote them when the client ${name}`,
    async () => {
      const fixture = createConfiguredProviderFixture(selectRunThenAnswer("select_raw", "call_raw", "acp-raw"));
      const mcpPid = join(fixture.home, "mcp-raw-round.pid");
      const rawLines = join(fixture.home, "mcp-raw-lines.txt");
      const asked: string[] = [];
      const acp = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      try {
        await acp.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } }, 1);
        const created = await acp.request("session/new", {
          cwd: fixture.workspace,
          mcpServers: [acpStdioServer("unused", mcpPid, "mrtr_raw", {
            JUNKET_MCP_EXPECT_ELICITATION: "form",
            JUNKET_MCP_MRTR_RAW: JSON.stringify([{ requests: rawRequests(RAW_KEYS), state: RAW_STATE }]),
            JUNKET_MCP_RAW_LINES: rawLines,
          })],
        }, 2) as any;
        expect(created.error).toBeUndefined();
        await acp.request("session/set_mode", { modeId: "auto" }, 3);
        acp.setElicitationHandler((params) => {
          const field = /Question (f\d)/.exec(String(params.message))?.[1] ?? "";
          asked.push(field);
          const step = steps[asked.length - 1] ?? "cancel";
          return step === "accept" ? { action: "accept", content: { [field]: true } } : { action: step };
        });

        const prompt = await runPrompt(acp, "Call the supplied raw round MCP tool.", TIMEOUT);
        expect(prompt.promptResult.result.stopReason).toBe("end_turn");
        expect(asked).toEqual(["f1", "f2", "f3"].slice(0, steps.length));
        const lines = rawLinesAt(rawLines);
        expect(lines).toHaveLength(2);
        expectRawRetry(lines[1], RAW_KEYS, [...answers], RAW_STATE);
        expect(acp.stderr).toBe("");
      } finally {
        await acp.close();
        if (existsSync(mcpPid)) await expectMcpProcessExited(mcpPid);
        fixture.close();
      }
    },
    TIMEOUT,
  );
}

function acpStdioServer(
  resultText: string,
  pidPath: string,
  mode = "normal",
  extraEnv: Record<string, string> = {},
) {
  return {
    name: "fixture",
    command: process.execPath,
    args: [MCP_STDIO_FIXTURE],
    env: [
      { name: "JUNKET_MCP_RESULT_TEXT", value: resultText },
      { name: "JUNKET_MCP_PID_PATH", value: pidPath },
      { name: "JUNKET_MCP_MODE", value: mode },
      ...Object.entries(extraEnv).map(([name, value]) => ({ name, value })),
    ],
  };
}

async function expectMcpProcessExited(pidPath: string): Promise<void> {
  const pid = Number(readFileSync(pidPath, "utf8").trim());
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return;
    await Bun.sleep(20);
  }
  throw new Error(`MCP process ${pid} did not exit`);
}
