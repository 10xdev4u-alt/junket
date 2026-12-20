// e2e-matrix
// ACP context-limit warnings and omission bounds on a configured provider
// connection: workspace settings shrink the instruction-file warning and
// notices dedupe for the live session, an oversized remote source is omitted
// in a bounded record independently of project content limits, project
// omissions reach ACP session updates and model context, and aggregate remote
// omissions stay bounded under tiny and zero instruction totals. `acp.test.ts`
// drove these on the retired gateway route; every claim is about the context
// notes and warnings junket builds, not the model's route (D-20). The session
// title request and auto-mode reviews are answered by the fixture and are not
// conversation turns.
import { expect, test } from "bun:test";
import { mkdirSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AcpClient, runPrompt, runPromptBlocks } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  instructionsText,
  promptText,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// One scripted reply per turn; the title carries the prompt alone and is
/// answered without taking a step, and an auto-mode review is answered clear.
function scripted(replies: Array<(model: string) => Response>) {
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

const finalReply = (text: string) => (model: string) => configuredCompletion(model, text);

/// The conversation's requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

function acpContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(acpContentText).join("");
  if (content && typeof content === "object") {
    const value = content as Record<string, unknown>;
    return [
      acpContentText(value.text),
      acpContentText(value.value),
      acpContentText(value.content),
    ].join("");
  }
  return "";
}

async function startAutoSession(client: AcpClient) {
  await client.request("initialize", { protocolVersion: 1 }, 1);
  const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
  expect(created.error).toBeUndefined();
  await client.readLine(); // the session/update that follows the new session
  await client.request("session/set_mode", { modeId: "auto" }, 3);
  const sessionId = created.result?.sessionId as string;
  expect(sessionId).toBeTruthy();
  return sessionId;
}

/// A root rule file over the emergency ceiling, thirty-three nested rule
/// scopes over the selection cap, and a target under the deepest scope.
function writeProjectOmissionFixture(workspace: string) {
  const rootRules = join(workspace, "AGENTS.md");
  writeFileSync(rootRules, "");
  truncateSync(rootRules, 64 * 1024 * 1024 + 1);

  let scope = workspace;
  for (let index = 0; index < 33; index += 1) {
    scope = join(scope, `level-${index}`);
    mkdirSync(scope, { recursive: true });
    writeFileSync(join(scope, "AGENTS.md"), `ACP_SCOPED_RULE_${index}\n`);
  }
  const target = join(scope, "target.txt");
  writeFileSync(target, "target\n");
  return { target };
}

test(
  "context limit warnings use ACP session updates and dedupe for the live session",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      finalReply("ACP_CONTEXT_LIMIT_FIRST"),
      finalReply("ACP_CONTEXT_LIMIT_SECOND"),
    ]));
    writeFileSync(
      join(fixture.workspace, "AGENTS.md"),
      "ACP_RULE_PREFIX\nACP_RULE_SECOND\nACP_RULE_TAIL_SENTINEL\n",
    );
    Object.assign(fixture.settings, {
      context_limits: { project_instruction_file_bytes: 96 },
      workspaces: {
        [fixture.workspace]: {
          context_limits: { project_instruction_file_bytes: 24 },
        },
      },
    });
    fixture.save();
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await startAutoSession(client);

      const first = await runPrompt(client, "check bounded project rules", TIMEOUT);
      const firstNotices = first.messages.filter((message: any) =>
        message.method === "session/update" &&
        message.params?.update?.sessionUpdate === "agent_message_chunk" &&
        message.params.update.content?.text?.includes("project instruction file")
      );
      expect(firstNotices).toHaveLength(1);
      expect(firstNotices[0].params.update.content.text).toContain(
        "effective=24 bytes",
      );
      expect(firstNotices[0].params.update.content.text).toContain(
        "source=workspace settings",
      );
      expect(JSON.stringify(first)).toContain("ACP_CONTEXT_LIMIT_FIRST");

      const second = await runPrompt(client, "check the same bounded rules again", TIMEOUT);
      const secondNotices = second.messages.filter((message: any) =>
        message.method === "session/update" &&
        message.params?.update?.sessionUpdate === "agent_message_chunk" &&
        message.params.update.content?.text?.includes("project instruction file")
      );
      expect(secondNotices).toHaveLength(0);
      expect(JSON.stringify(second)).toContain("ACP_CONTEXT_LIMIT_SECOND");

      const turns = turnRequests(fixture);
      expect(turns).toHaveLength(2);
      for (const request of turns) {
        const prompt = promptText(request.body);
        expect(prompt).toContain("ACP_RULE_PREFIX");
        expect(prompt).not.toContain("ACP_RULE_TAIL_SENTINEL");
        expect(prompt).toContain("project_instruction_file_bytes");
      }
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP bounds oversized omission sources independently of project content limits",
  async () => {
    const cases = [
      { label: "default", args: ["acp"] },
      {
        label: "tiny",
        args: ["--context-limit", "project_instructions_total_bytes=1", "acp"],
      },
      {
        label: "zero",
        args: ["--context-limit", "project_instructions_total_bytes=0", "acp"],
      },
    ];
    const remoteUri = `https://example.test/${"a".repeat(256 * 1024)}/REMOTE_URI_TAIL_SENTINEL`;

    for (const testCase of cases) {
      const fixture = createConfiguredProviderFixture(scripted([
        finalReply(`ACP_BOUNDED_OMISSION_${testCase.label}`),
      ]));
      let client: AcpClient | undefined;
      try {
        client = await AcpClient.create({
          cwd: fixture.workspace,
          args: testCase.args,
          env: fixture.env,
        });
        await startAutoSession(client);
        const result = await runPromptBlocks(client, [
          { type: "text", text: "Inspect the remote resource metadata." },
          { type: "resource", resource: { uri: remoteUri } },
        ], TIMEOUT);

        expect(result.promptResult.result.stopReason).toBe("end_turn");
        const turns = turnRequests(fixture);
        expect(turns).toHaveLength(1);
        const prompt = promptText(turns[0]!.body);
        const omission = [...prompt.matchAll(/<project-rules-omitted[^>]+\/>/g)]
          .map((match) => match[0])
          .find((value) => value.includes("source_bytes="));
        expect(omission).toBeDefined();
        expect(omission!.length).toBeLessThan(2048);
        expect(omission).toContain(`source_bytes="${remoteUri.length}"`);
        expect(omission).toMatch(/source_sha256="[0-9a-f]{24}"/);
        expect(omission).not.toContain("REMOTE_URI_TAIL_SENTINEL");

        const notices = result.messages
          .filter((message: any) => message.method === "session/update")
          .map((message: any) => acpContentText(message.params?.update?.content))
          .join("\n");
        expect(notices).toContain("action=omitted");
        expect(notices).toContain("reason=unsafe target");
        expect(notices).toContain(`source_bytes=${remoteUri.length}`);
        expect(notices).not.toContain("REMOTE_URI_TAIL_SENTINEL");
        expect(client.stderr).toBe("");
      } finally {
        await client?.close();
        fixture.close();
      }
    }
  },
  90_000,
);

test(
  "project omissions reach ACP session updates and model context",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      finalReply("ACP_PROJECT_OMISSIONS_COMPLETE"),
    ]));
    const { target } = writeProjectOmissionFixture(fixture.workspace);
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await startAutoSession(client);
      const result = await runPromptBlocks(client, [
        { type: "text", text: "Inspect the deeply scoped target." },
        { type: "resource", resource: { uri: pathToFileURL(target).href } },
      ], TIMEOUT);

      expect(result.promptResult.result.stopReason).toBe("end_turn");
      const turns = turnRequests(fixture);
      expect(turns).toHaveLength(1);
      const prompt = promptText(turns[0]!.body);
      expect(prompt).toContain('reason="oversized rule file"');
      expect(prompt).toContain('reason="selection cap"');
      const notices = result.messages
        .filter((message: any) => message.method === "session/update")
        .map((message: any) => acpContentText(message.params?.update?.content))
        .join("\n");
      expect(notices).toContain("reason=oversized rule file");
      expect(notices).toContain("reason=selection cap");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP bounds aggregate remote resource omissions across project content limits",
  async () => {
    const cases = [
      { label: "default", args: ["acp"] },
      {
        label: "tiny",
        args: ["--context-limit", "project_instructions_total_bytes=1", "acp"],
      },
      {
        label: "zero",
        args: ["--context-limit", "project_instructions_total_bytes=0", "acp"],
      },
    ];
    const resources = Array.from({ length: 128 }, (_, index) => ({
      type: "resource",
      resource: { uri: `https://example.test/resource/${index}` },
    }));

    for (const testCase of cases) {
      const fixture = createConfiguredProviderFixture(scripted([
        finalReply(`ACP_AGGREGATE_OMISSIONS_${testCase.label}`),
      ]));
      let client: AcpClient | undefined;
      try {
        client = await AcpClient.create({
          cwd: fixture.workspace,
          args: testCase.args,
          env: fixture.env,
        });
        await startAutoSession(client);
        const result = await runPromptBlocks(client, [
          { type: "text", text: "Inspect the remote resource metadata." },
          ...resources,
        ], TIMEOUT);

        expect(result.promptResult.result.stopReason).toBe("end_turn");
        const turns = turnRequests(fixture);
        expect(turns).toHaveLength(1);
        const body = turns[0]!.body;
        const prompt = promptText(body);
        expect(prompt.length).toBeLessThan(64 * 1024);
        // The configured fixture's workspace sits below home
        // (tests/e2e/fixtures/chat-completions.ts:65), so the gather adds no
        // "workspace is not below home" record (src/builtins/context.zig:384-388):
        // the resources' 32 retained records and the summary of the other 96
        // ride in the turn's note, and the instructions keep none.
        expect(prompt.match(/<project-rules-omitted from=/g)).toHaveLength(32);
        expect(prompt).toContain("https://example.test/resource/0");
        expect(prompt).not.toContain("https://example.test/resource/127");
        expect(prompt).toContain('<project-rules-omitted-summary omitted_count="96"');
        expect(prompt).toContain('reasons="unsafe target:96"');
        expect(instructionsText(body)).not.toContain("https://example.test/resource/0");
        expect(prompt).toMatch(/records_sha256="[0-9a-f]{24}"/);

        const notices = result.messages
          .filter((message: any) => message.method === "session/update")
          .map((message: any) => acpContentText(message.params?.update?.content))
          .join("\n");
        expect(notices.length).toBeLessThan(64 * 1024);
        expect(notices).toContain("96 additional records");
        expect(notices).toMatch(/records_sha256=[0-9a-f]{24}/);
        expect(notices).not.toContain("https://example.test/resource/127");
        expect(client.stderr).toBe("");
      } finally {
        await client?.close();
        fixture.close();
      }
    }
  },
  90_000,
);
