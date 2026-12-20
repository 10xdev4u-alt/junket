// e2e-matrix
// ACP skill delivery and diagnostics on a configured connection: an explicitly
// invoked skill delivers its full body and required reference content, the
// bounded skill catalog preserves every skill's identity when descriptions are
// shortened, an explicitly invoked skill deleted after session startup is
// refused without leaking its body, and a malformed neighbor is diagnosed
// without hiding valid skills or leaking its body. `acp.test.ts` drove these on
// the retired gateway route; every claim is about skill discovery, delivery,
// and diagnostics, not the model's route (D-20).
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  promptText,
  toolCompletion as configuredToolCompletion,
  toolResultText,
} from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// One scripted reply per conversation turn; the title carries the prompt
/// alone and is answered without taking a step, and an auto-mode review is
/// answered clear.
function scripted(replies: Array<(model: string, body: any) => Response>) {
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
    return reply ? reply(body.model, body) : configuredCompletion(body.model, "done");
  };
}

/// The conversation's requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

/// The first `<tag>...</tag>` block in the model-visible prompt text.
function taggedBlock(body: any, tag: string): string {
  const text = promptText(body);
  const start = text.indexOf(`<${tag}>`);
  const end = text.indexOf(`</${tag}>`, start);
  if (start < 0 || end < 0) throw new Error(`Missing <${tag}> block`);
  return text.slice(start, end + tag.length + 3);
}

// What the toolbox menu says to open a skill as: its name, or the location
// it gives a skill whose name another skill shares.
function acpSkillOpenKeys(body: any, name: string): string[] {
  return taggedBlock(body, "toolbox").split("\n")
    .filter((line) => line.startsWith(`- ${name}: `) || line.startsWith(`- ${name} (open as `) || line === `- ${name}`)
    .map((line) => /^- [^ ]+ \(open as ([^)]+)\)/.exec(line)?.[1] ?? name);
}

async function startAutoSession(client: AcpClient, workspace: string) {
  await client.request("initialize", { protocolVersion: 1 }, 1);
  const created = await client.request(
    "session/new",
    { cwd: workspace, mcpServers: [] },
    2,
  ) as any;
  expect(created.error).toBeUndefined();
  await client.readLine(); // consume session/update notification
  await client.request("session/set_mode", { modeId: "auto" }, 3);
  const sessionId = created.result?.sessionId as string;
  expect(sessionId).toBeTruthy();
  return sessionId;
}

test("ACP delivers complete explicit skill and required reference content", async () => {
  const referenceCallId = "acp_required_skill_reference";
  const skillBody = "ACP_EXPLICIT_SKILL_BODY\n" +
    "Required ACP instruction.\n".repeat(1200) + "ACP_EXPLICIT_SKILL_TAIL";
  const referenceBody = "ACP_REFERENCE_BODY\n" +
    "Required reference instruction.\n".repeat(1000) + "ACP_REFERENCE_TAIL";
  const fixture = createConfiguredProviderFixture(scripted([
    (model, body) => {
      const locations = acpSkillOpenKeys(body, "acp-explicit");
      expect(locations).toEqual(["acp-explicit"]);
      return configuredToolCompletion(model, "toolbox", {
        open: locations[0],
        resource: "references/required.md",
      }, referenceCallId);
    },
    (model) => configuredCompletion(model, "ACP explicit skill complete"),
  ]));
  const skillDirectory = join(fixture.workspace, "skills", "acp-explicit");
  mkdirSync(join(skillDirectory, "references"), { recursive: true });
  writeFileSync(
    join(skillDirectory, "SKILL.md"),
    `---\nname: acp-explicit\ndescription: explicit ACP fixture\n---\n\nRead references/required.md before substantive work.\n${skillBody}\n`,
  );
  writeFileSync(join(skillDirectory, "references", "required.md"), referenceBody);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startAutoSession(client, fixture.workspace);
    const result = await runPrompt(
      client,
      "Apply $acp-explicit and read its required reference.",
      TIMEOUT,
    );

    expect(result.promptResult.error).toBeUndefined();
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    const turns = turnRequests(fixture);
    expect(turns).toHaveLength(2);
    const prompt = promptText(turns[0]!.body);
    expect(prompt).toContain(
      "Explicitly invoked skill content for this query:",
    );
    expect(prompt).toContain(
      `<skill_content name="acp-explicit" location="${skillDirectory}" resource="SKILL.md" complete="true">`,
    );
    expect(prompt).toContain(skillBody);
    const reference = toolResultText(turns[1]!.body, referenceCallId);
    expect(reference).toContain('resource="references/required.md" complete="true"');
    expect(reference).toContain(referenceBody);
    expect(reference).not.toContain("<tool_result_preview");
    expect(JSON.stringify(result.messages)).toContain("ACP explicit skill complete");
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("ACP preserves skill identities by shortening descriptions independently of the request", async () => {
  const distractorDescription =
    "Synthetic unrelated metadata repeated to consume the bounded catalog while remaining harmless. ".repeat(4);
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredCompletion(model, "ACP catalog checked"),
    (model) => configuredCompletion(model, "ACP catalog checked again"),
  ]));
  for (const name of ["aaa-one", "aaa-two", "aaa-three"]) {
    const directory = join(fixture.workspace, "skills", name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      join(directory, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${distractorDescription}\n---\n\nDISTRACTOR_BODY\n`,
    );
  }
  const targetDirectory = join(fixture.workspace, "skills", "system-design-method");
  mkdirSync(targetDirectory, { recursive: true });
  writeFileSync(
    join(targetDirectory, "SKILL.md"),
    "---\nname: system-design-method\ndescription: Use when designing a system architecture with bounded retries and recovery\n---\n\nTARGET_BODY\n",
  );
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({
      cwd: fixture.workspace,
      args: ["--context-limit", "skill_catalog_bytes=1024", "acp"],
      env: fixture.env,
    });
    await startAutoSession(client, fixture.workspace);
    const prompts = [
      "Design a system architecture with bounded retries and recovery.",
      "Design a system architecture with bounded retries and recovery.\n" +
        "Additional project context.\n".repeat(200),
    ];
    const catalogs: string[] = [];
    for (const [index, prompt] of prompts.entries()) {
      const result = await runPrompt(client, prompt, TIMEOUT);

      expect(result.promptResult.error).toBeUndefined();
      expect(result.promptResult.result.stopReason).toBe("end_turn");
      const body = turnRequests(fixture)[index]!.body;
      const available = taggedBlock(body, "toolbox");
      expect(Buffer.byteLength(available)).toBeLessThanOrEqual(1024);
      for (const name of ["aaa-one", "aaa-two", "aaa-three", "system-design-method"]) {
        expect(acpSkillOpenKeys(body, name)).toEqual([name]);
      }
      expect(available).not.toContain(distractorDescription);
      expect(available).not.toContain("Omitted skills:");
      // The menu says once that it shortened to fit; the kept menu
      // doesn't say it again.
      expect(JSON.stringify(result.messages).includes("toolbox menu shortened to fit skill_catalog_bytes")).toBe(index === 0);
      catalogs.push(available.replace(/skill:[0-9a-f]{16}:/g, "skill:turn:"));
    }
    expect(turnRequests(fixture)).toHaveLength(2);
    expect(catalogs[1]).toBe(catalogs[0]);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("ACP rejects an explicitly invoked skill deleted after session startup", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredCompletion(model, "ACP stale skill handled"),
  ]));
  const skillDirectory = join(fixture.workspace, "skills", "acp-stale");
  const skillBody = "ACP_STALE_SKILL_BODY_MUST_NOT_LEAK";
  mkdirSync(skillDirectory, { recursive: true });
  writeFileSync(
    join(skillDirectory, "SKILL.md"),
    `---\nname: acp-stale\ndescription: stale ACP fixture\n---\n\n${skillBody}\n`,
  );
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startAutoSession(client, fixture.workspace);
    rmSync(join(skillDirectory, "SKILL.md"));

    const result = await runPrompt(
      client,
      "$acp-stale apply the selected skill.",
      TIMEOUT,
    );

    expect(result.promptResult.error).toBeUndefined();
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    const turns = turnRequests(fixture);
    expect(turns).toHaveLength(1);
    const prompt = promptText(turns[0]!.body);
    expect(prompt).toContain(
      'Skill "acp-stale" was not found at advertised location',
    );
    expect(prompt).not.toContain("<skill_content");
    expect(prompt).not.toContain(skillBody);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("ACP keeps valid skills when a malformed neighbor is diagnosed", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredCompletion(model, "ACP skill diagnostic probe complete"),
  ]));
  const tracePath = join(fixture.home, "trace.log");
  const validDirectory = join(fixture.workspace, "skills", "acp-valid-skill");
  const malformedDirectory = join(
    fixture.workspace,
    "skills",
    "acp-malformed-neighbor",
  );
  const validBody = "ACP_VALID_SKILL_BODY";
  const malformedBody = "ACP_MALFORMED_BODY_MUST_NOT_LEAK";
  mkdirSync(validDirectory, { recursive: true });
  mkdirSync(malformedDirectory, { recursive: true });
  writeFileSync(
    join(validDirectory, "SKILL.md"),
    `---\nname: acp-valid-skill\ndescription: valid ACP skill\n---\n\n${validBody}\n`,
  );
  writeFileSync(
    join(malformedDirectory, "SKILL.md"),
    `---\nname: acp-malformed-neighbor\nname: duplicate-acp-name\n---\n\n${malformedBody}\n`,
  );
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({
      cwd: fixture.workspace,
      env: {
        ...fixture.env,
        JUNKET_TRACE_LOG: tracePath,
        JUNKET_TRACE_SCOPES: "skill,skills,acp,config",
      },
    });
    await startAutoSession(client, fixture.workspace);
    const result = await runPrompt(
      client,
      "Run the ACP skill discovery diagnostic probe.",
      TIMEOUT,
    );

    expect(result.promptResult.error).toBeUndefined();
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    const turns = turnRequests(fixture);
    expect(turns).toHaveLength(1);
    const body = turns[0]!.body;
    const available = taggedBlock(body, "toolbox");
    const prompt = promptText(body);
    expect(prompt).toContain(
      '<skill_discovery_warning skipped_candidate_count="1" incomplete_root_count="0" missing_from_incomplete_roots="0" />',
    );
    expect(acpSkillOpenKeys(body, "acp-valid-skill")).toEqual(["acp-valid-skill"]);
    expect(available).not.toContain("acp-malformed-neighbor");
    expect(available).not.toContain(malformedBody);

    // A chat-completions request carries a tool as `{ type: "function",
    // function: { name, parameters } }` rather than the gateway route's
    // `{ name, inputSchema }` (`src/gateway/chat_completions.zig:96`,
    // `src/gateway/chat_completions_protocol.zig:553-566`): the same claims
    // read the function name and its parameter schema.
    const tools = body.tools as any[];
    expect(tools.find((tool) => tool.function?.name === "skill")).toBeUndefined();
    const toolboxSchema = tools.find((tool) => tool.function?.name === "toolbox");
    expect(toolboxSchema?.function?.parameters?.type).toBe("object");
    expect(toolboxSchema?.function?.parameters?.properties?.open?.type).toBe("string");
    expect(toolboxSchema?.function?.parameters?.properties?.resource?.type).toBe("string");

    const diagnosticNotices = result.messages.filter((message: any) =>
      message.method === "session/update" &&
      message.params?.update?.sessionUpdate === "agent_message_chunk" &&
      message.params.update.content?.text?.includes("skill discovery warning:")
    );
    expect(diagnosticNotices).toHaveLength(1);
    expect(diagnosticNotices[0].params.update.content.text).toContain(
      malformedDirectory,
    );
    expect(diagnosticNotices[0].params.update.content.text).toContain(
      "metadata is invalid (duplicate_recognized_key)",
    );
    expect(diagnosticNotices[0].params.update.content.text).not.toContain(
      malformedBody,
    );

    const trace = readFileSync(tracePath, "utf8");
    expect(trace).toContain(malformedDirectory);
    expect(trace).toContain("cause=duplicate_recognized_key");
    expect(trace).not.toContain(malformedBody);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);
