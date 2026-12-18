// e2e-matrix
// A server writes a form's keys and enum values as JSON text and may spell a
// character with an escape. junket shows the form with the characters decoded,
// sends the answer back as JSON, and a server's check of the answer must not
// depend on how either side spelled them. `acp.test.ts` drove these on the
// retired gateway route; every claim is about junket's JSON form reader and
// writer, not about the model's route (D-20).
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
import { processAlive } from "./process-alive";

const TIMEOUT = 30_000;
const MCP_STDIO_FIXTURE = join(import.meta.dirname, "fixtures", "mcp-modern-stdio.mjs");
const MCP_LEGACY_FIXTURE = join(import.meta.dirname, "fixtures", "mcp-legacy-stdio.mjs");

const FORM_ESCAPES: Array<[name: string, written: string]> = [
  ["\\u00e9 (non-ASCII)", String.raw`"caf\u00e9"`],
  ["\\/ (escaped slash)", String.raw`"a\/b"`],
  ["\\u0041 (escaped ASCII letter)", String.raw`"\u0041"`],
  ["\\\" (escaped quote)", String.raw`"say \"hi\""`],
  ["\\\\ (escaped backslash)", String.raw`"a\\b"`],
  ["a surrogate pair", String.raw`"\ud83d\ude00"`],
  ["no escape", `"plain"`],
];
const FORM_PLACES: Record<string, (written: string) => { schema: string; content: Record<string, unknown> }> = {
  "a field key": (written) => ({
    schema: `{"type":"object","properties":{${written}:{"type":"boolean"}},"required":[${written}]}`,
    content: { [JSON.parse(written)]: true },
  }),
  "an enum value": (written) => ({
    schema: `{"type":"object","properties":{"choice":{"type":"string","enum":[${written},"other"]}},"required":["choice"]}`,
    content: { choice: JSON.parse(written) },
  }),
  "a oneOf const": (written) => ({
    schema: `{"type":"object","properties":{"choice":{"type":"string","oneOf":[{"const":${written},"title":"T"},{"const":"other","title":"O"}]}},"required":["choice"]}`,
    content: { choice: JSON.parse(written) },
  }),
  "a multi-select value": (written) => ({
    schema: `{"type":"object","properties":{"choice":{"type":"array","items":{"type":"string","enum":[${written},"other"]}}},"required":["choice"]}`,
    content: { choice: [JSON.parse(written)] },
  }),
};

/// What a user gives: yes to a boolean, the first option of a choice.
const answerToForm = (params: Record<string, any>) => {
  const content: Record<string, unknown> = {};
  for (const [key, field] of Object.entries<any>(params.requestedSchema.properties)) {
    if (field.type === "boolean") content[key] = true;
    else if (field.type === "array") content[key] = [(field.items.enum ?? field.items.anyOf.map((o: any) => o.const))[0]];
    else content[key] = (field.enum ?? field.oneOf.map((o: any) => o.const))[0];
  }
  return content;
};

type FormTransport = "a 2026 input round" | "a 2025 elicitation/create request";
const FORM_TRANSPORTS: FormTransport[] = ["a 2026 input round", "a 2025 elicitation/create request"];

type FormRun = {
  shown: Array<Record<string, any>>;
  answered: Array<Record<string, unknown>>;
  trace: string[];
  wire: Array<Record<string, any>>;
  ended: boolean;
};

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
    return configuredCompletion(body.model, "ACP form escape complete");
  };
}

/**
 * Runs one MCP form, with `schema` as the server's raw requestedSchema text,
 * through junket as an ACP agent. The client answers it as a user would, and the
 * server's wire log shows what junket sent back.
 */
async function driveForm(transport: FormTransport, schema: string): Promise<FormRun> {
  const fixture = createConfiguredProviderFixture(selectRunThenAnswer("select_form", "call_form", "acp-form-escape"));
  const mcpPid = join(fixture.home, "mcp-form-escape.pid");
  const wirePath = join(fixture.home, "mcp-form-escape.wire.jsonl");
  const tracePath = join(fixture.home, "trace.log");
  const shown: Array<Record<string, any>> = [];
  const answered: Array<Record<string, unknown>> = [];
  const acp = await AcpClient.create({
    cwd: fixture.workspace,
    env: { ...fixture.env, JUNKET_TRACE_LOG: tracePath, JUNKET_TRACE_SCOPES: "mcp" },
  });
  try {
    // The 2025-11-25 server asks only a client that takes forms and URLs.
    const elicitation = transport === "a 2026 input round" ? { form: {} } : { form: {}, url: {} };
    await acp.request("initialize", { protocolVersion: 1, clientCapabilities: { elicitation } }, 1);
    const server = transport === "a 2026 input round"
      ? acpStdioServer("unused", mcpPid, "mrtr_input_required", {
        JUNKET_MCP_WIRE_LOG: wirePath,
        JUNKET_MCP_EXPECT_ELICITATION: "form",
        JUNKET_MCP_RAW_FORM_SCHEMA: schema,
      })
      : {
        name: "fixture",
        command: process.execPath,
        args: [MCP_LEGACY_FIXTURE],
        env: Object.entries({
          JUNKET_MCP_RESULT_TEXT: "unused",
          JUNKET_MCP_PID_PATH: mcpPid,
          JUNKET_MCP_MODE: "direct_form",
          JUNKET_MCP_LEGACY_VERSION: "2025-11-25",
          JUNKET_MCP_LEGACY_DISCOVERY_METHOD_NOT_FOUND: "1",
          JUNKET_MCP_WIRE_LOG: wirePath,
          JUNKET_MCP_RAW_FORM_SCHEMA: schema,
        }).map(([name, value]) => ({ name, value })),
      };
    const created = await acp.request("session/new", { cwd: fixture.workspace, mcpServers: [server] }, 2) as any;
    expect(created.error).toBeUndefined();
    await acp.request("session/set_mode", { modeId: "auto" }, 3);
    acp.setElicitationHandler((params) => {
      shown.push(params);
      answered.push(answerToForm(params));
      return { action: "accept", content: answered[answered.length - 1] };
    });
    let ended = true;
    try {
      await runPrompt(acp, "Call the supplied MCP tool and use the form response.", 15_000);
    } catch {
      ended = false;
    }
    const trace = (existsSync(tracePath) ? readFileSync(tracePath, "utf8") : "").split("\n").filter(Boolean);
    const wire = (existsSync(wirePath) ? readFileSync(wirePath, "utf8") : "")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line).message as Record<string, any>);
    return { shown, answered, trace, wire, ended };
  } finally {
    await acp.close();
    if (existsSync(mcpPid)) await expectMcpProcessExited(mcpPid);
    fixture.close();
  }
}

for (const transport of FORM_TRANSPORTS) {
  for (const [place, build] of Object.entries(FORM_PLACES)) {
    for (const [escapeName, written] of FORM_ESCAPES) {
      test(
        `ACP answers a form whose ${place} the server wrote with ${escapeName}, asked in ${transport}`,
        async () => {
          const { schema, content } = build(written);
          const run = await driveForm(transport, schema);
          // The client saw the form with the characters decoded, and answered it.
          expect(run.shown).toHaveLength(1);
          expect(run.answered[0]).toEqual(content);
          // junket sent the answer to the server, and held nothing back.
          expect(run.trace.filter((line) => line.includes("answer not sent"))).toEqual([]);
          if (transport === "a 2026 input round") {
            const calls = run.wire.filter((message) => message.method === "tools/call");
            expect(calls).toHaveLength(2);
            expect(calls[1]?.params?.inputResponses).toEqual({ confirm: { action: "accept", content } });
          } else {
            const answer = run.wire.find((message) => message.id === "legacy-elicitation" && message.method === undefined);
            expect(answer?.result).toEqual({ action: "accept", content });
          }
          expect(run.ended).toBe(true);
        },
        TIMEOUT,
      );
    }
  }
}

// JSON gives "A" and "\u0041" one meaning, so a form that holds both has a name
// twice. junket reads it as it reads a name written twice alike: it cannot read
// the form, and shows it to no one. Before, "\u0041" was a second field.
for (const transport of FORM_TRANSPORTS) {
  test(
    `ACP reads a form whose two names are one name once decoded as a repeated name, asked in ${transport}`,
    async () => {
      const schemaWith = (second: string) => `{"type":"object","properties":{"A":{"type":"boolean"},${second}:{"type":"boolean"}}}`;
      const repeated = await driveForm(transport, schemaWith(`"A"`));
      const escaped = await driveForm(transport, schemaWith(String.raw`"\u0041"`));
      expect(repeated.shown).toHaveLength(0);
      expect(escaped.shown).toHaveLength(0);
      // The same words in the trace and the same on the wire as for a name
      // written twice alike.
      const words = (run: FormRun) => run.trace.map((line) => line.replace(/^\d+ /, "")).filter((line) => /elicit|input request|MCP/i.test(line));
      expect(words(escaped)).toEqual(words(repeated));
      const sent = (run: FormRun) => run.wire.filter((message) => message.method === undefined || message.params?.inputResponses !== undefined);
      expect(sent(escaped)).toEqual(sent(repeated));
      expect(escaped.ended).toBe(repeated.ended);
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
