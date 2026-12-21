// e2e-matrix
// Attached resources and folder-scoped AGENTS.md rules in ACP sessions: a local
// target's nested rules, an attachment's folder note without moving the
// instructions, non-workspace sources omitted with notices, a failed attempt
// retried with the note once, an unreadable rule file reported in the note, and
// a hundred-folder attachment bounded by the selection cap, a changed rule file
// replaced once, and a kill mid-request followed by a single delivery.
// `acp.test.ts` drove these on the retired gateway route; every claim is about
// the context notes junket builds, not the model's route (D-20).
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ignoresFileModes } from "./file-modes";
import { AcpClient, runPrompt, runPromptBlocks, waitForCondition } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  conversationText,
  createConfiguredProviderFixture,
  instructionsText,
  promptExtends,
  promptText,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// One scripted reply per turn; the title carries the prompt alone and is
/// answered without taking a step, and an auto-mode review is answered clear.
function scripted(replies: Array<(model: string) => Response | Promise<Response>>) {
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

/// The text of a request's latest message, the counterpart of the source's
/// `acpLatestPromptText`. A context note joins the turn's own user message in
/// the conversation (`src/core/agent/stream_provider.zig:369`).
function latestPromptText(body: any): string {
  const last = (body.messages as any[]).at(-1);
  if (typeof last?.content === "string") return last.content;
  if (!Array.isArray(last?.content)) return "";
  return last.content.filter((part: any) => part?.type === "text").map((part: any) => part.text).join("");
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

function occurrenceCount(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

// What an attached file's folder brings: the folder's rules, as a block or
// as the reminder a later attachment from the same folder gets (D93).
function acpRulesBlock(folder: string, rules: string): string {
  return `<scoped-rules from="${folder}/AGENTS.md" scope="${folder}">\n${rules}\n</scoped-rules>`;
}

function acpRulesReminder(folder: string): string {
  return `<scoped-rules-reminder from="${folder}/AGENTS.md" scope="${folder}">The rules junket added earlier for this folder still apply.</scoped-rules-reminder>`;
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

test("session/prompt applies scoped instructions from a local resource target", async () => {
  const fixture = createConfiguredProviderFixture(scripted([finalReply("resource context complete")]));
  const nested = join(fixture.workspace, "nested scope");
  const sibling = join(fixture.workspace, "sibling");
  mkdirSync(nested, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  const localPath = join(nested, "target file.txt");
  writeFileSync(localPath, "LOCAL_RESOURCE_TEXT_SENTINEL\n");
  const rootRule = "ACP_RESOURCE_ROOT_RULE_SENTINEL";
  const nestedRule = "ACP_RESOURCE_NESTED_RULE_SENTINEL";
  const siblingRule = "ACP_RESOURCE_SIBLING_MUST_BE_ABSENT";
  const remoteText = "ACP_REMOTE_RESOURCE_TEXT_SENTINEL";
  writeFileSync(join(fixture.workspace, "AGENTS.md"), `${rootRule}\n`);
  writeFileSync(join(nested, "AGENTS.md"), `${nestedRule}\n`);
  writeFileSync(join(sibling, "AGENTS.md"), `${siblingRule}\n`);
  const localUri = pathToFileURL(localPath).href;
  const remoteUri = "https://example.test/sibling/reference.txt";
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startAutoSession(client);

    const result = await runPromptBlocks(client, [
      { type: "text", text: "Inspect the attached resources." },
      {
        type: "resource",
        resource: {
          uri: localUri,
          mimeType: "text/plain",
          text: "ACP_LOCAL_EMBEDDED_TEXT_SENTINEL",
        },
      },
      {
        type: "resource",
        resource: {
          uri: remoteUri,
          mimeType: "text/plain",
          text: remoteText,
        },
      },
    ], TIMEOUT);

    expect(result.promptResult.result.stopReason).toBe("end_turn");
    // One conversation request; the session title is not a conversation turn.
    const turns = turnRequests(fixture);
    expect(turns).toHaveLength(1);
    const body = promptText(turns[0]!.body);
    expect(body).toContain(rootRule);
    expect(body).toContain(nestedRule);
    expect(body).not.toContain(siblingRule);
    expect(body.indexOf(rootRule)).toBeLessThan(body.indexOf(nestedRule));
    expect(body).toContain("ACP_LOCAL_EMBEDDED_TEXT_SENTINEL");
    expect(body).toContain(remoteText);
    expect(body).toContain(localUri);
    expect(body).toContain(remoteUri);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test(
  "an attached file from a folder with its own rules reaches the model as a note and leaves the instructions alone",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      finalReply("ACP_ATTACH_ONE"),
      finalReply("ACP_ATTACH_TWO"),
      finalReply("ACP_ATTACH_THREE"),
      finalReply("ACP_ATTACH_FOUR"),
      finalReply("ACP_ATTACH_FIVE"),
    ]));
    const docs = join(fixture.workspace, "docs");
    const other = join(fixture.workspace, "other");
    mkdirSync(docs, { recursive: true });
    mkdirSync(other, { recursive: true });
    writeFileSync(join(fixture.workspace, "AGENTS.md"), "ACP_ATTACH_ROOT_RULE\n");
    writeFileSync(join(docs, "AGENTS.md"), "ACP_ATTACH_DOCS_RULE\n");
    writeFileSync(join(other, "AGENTS.md"), "ACP_ATTACH_OTHER_RULE\n");
    for (const name of ["a.md", "b.md", "c.md"]) writeFileSync(join(docs, name), `${name}\n`);
    writeFileSync(join(other, "x.md"), "x\n");
    const docsBlock = acpRulesBlock("docs", "ACP_ATTACH_DOCS_RULE");
    const otherBlock = acpRulesBlock("other", "ACP_ATTACH_OTHER_RULE");
    const attach = (folder: string, name: string) => ({
      type: "resource",
      resource: { uri: pathToFileURL(join(fixture.workspace, folder, name)).href, text: `ATTACHED_${name}` },
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      const sessionId = await startAutoSession(client);

      // Turn 1 attaches nothing, so no folder's rules are in play yet.
      await runPrompt(client, "Hello.", TIMEOUT);
      expect(turnRequests(fixture)).toHaveLength(1);
      const first = turnRequests(fixture)[0]!.body;
      expect(promptText(first)).toContain("ACP_ATTACH_ROOT_RULE");
      expect(promptText(first)).not.toContain("ACP_ATTACH_DOCS_RULE");

      // Turn 2 attaches a file from a folder the session has not seen. The
      // request opens with everything turn 1 sent, instructions included,
      // and the folder's rules end the turn's own message, once.
      const second = await runPromptBlocks(client, [
        { type: "text", text: "Look at this file." },
        attach("docs", "a.md"),
      ], TIMEOUT);
      expect(second.promptResult.result.stopReason).toBe("end_turn");
      expect(turnRequests(fixture)).toHaveLength(2);
      const secondBody = turnRequests(fixture)[1]!.body;
      expect(instructionsText(secondBody)).toBe(instructionsText(first));
      expect(promptExtends(first, secondBody)).toBe(true);
      expect(occurrenceCount(JSON.stringify(secondBody), "ACP_ATTACH_DOCS_RULE")).toBe(1);
      expect(latestPromptText(secondBody).trimEnd().endsWith(docsBlock)).toBe(true);
      expect(latestPromptText(secondBody)).toContain("ATTACHED_a.md");

      // Another file from the same folder: turn 2's message comes back as
      // it was, and this turn's message ends with the reminder line.
      await runPromptBlocks(client, [
        { type: "text", text: "And this one?" },
        attach("docs", "b.md"),
      ], TIMEOUT);
      const thirdBody = turnRequests(fixture)[2]!.body;
      expect(instructionsText(thirdBody)).toBe(instructionsText(first));
      expect(promptExtends(secondBody, thirdBody)).toBe(true);
      expect(occurrenceCount(JSON.stringify(thirdBody), "ACP_ATTACH_DOCS_RULE")).toBe(1);
      expect(occurrenceCount(promptText(thirdBody), acpRulesReminder("docs"))).toBe(1);
      expect(latestPromptText(thirdBody).trimEnd().endsWith(acpRulesReminder("docs"))).toBe(true);
      await client.close();

      // A new process loads the session. Its next request still opens with
      // everything the last one carried, and the saved note is not sent again.
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await client.request("initialize", { protocolVersion: 1 }, 10);
      client.send({
        jsonrpc: "2.0",
        id: 11,
        method: "session/load",
        params: { sessionId, cwd: fixture.workspace, mcpServers: [] },
      });
      while (((await client.readLine()) as any).id !== 11) { /* replayed history */ }
      await client.request("session/set_mode", { modeId: "auto" }, 12);
      await runPrompt(client, "Anything else?", TIMEOUT);
      const fourthBody = turnRequests(fixture)[3]!.body;
      expect(instructionsText(fourthBody)).toBe(instructionsText(first));
      expect(promptExtends(thirdBody, fourthBody)).toBe(true);
      expect(occurrenceCount(JSON.stringify(fourthBody), "ACP_ATTACH_DOCS_RULE")).toBe(1);

      // After the load, a file from the saved folder still gets only the
      // reminder, and a file from a new folder brings its own rules, both
      // at the end of the message.
      await runPromptBlocks(client, [
        { type: "text", text: "Compare these." },
        attach("docs", "c.md"),
        attach("other", "x.md"),
      ], TIMEOUT);
      const fifthBody = turnRequests(fixture)[4]!.body;
      expect(instructionsText(fifthBody)).toBe(instructionsText(first));
      expect(promptExtends(fourthBody, fifthBody)).toBe(true);
      expect(occurrenceCount(JSON.stringify(fifthBody), "ACP_ATTACH_DOCS_RULE")).toBe(1);
      expect(occurrenceCount(JSON.stringify(fifthBody), "ACP_ATTACH_OTHER_RULE")).toBe(1);
      const latest = latestPromptText(fifthBody);
      expect(latest).toContain(otherBlock);
      expect(latest).toContain(acpRulesReminder("docs"));
      expect(latest.indexOf("ATTACHED_c.md")).toBeLessThan(latest.indexOf(otherBlock));
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 3,
);

test("an attached remote resource and a file outside the workspace are not workspace files", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    finalReply("ACP_NOT_WS_ONE"),
    finalReply("ACP_NOT_WS_TWO"),
  ]));
  const docs = join(fixture.workspace, "docs");
  const external = join(fixture.home, "external");
  mkdirSync(docs, { recursive: true });
  mkdirSync(external, { recursive: true });
  writeFileSync(join(fixture.workspace, "AGENTS.md"), "ACP_NOT_WS_ROOT_RULE\n");
  writeFileSync(join(docs, "AGENTS.md"), "ACP_NOT_WS_DOCS_RULE\n");
  writeFileSync(join(docs, "a.md"), "a\n");
  writeFileSync(join(external, "AGENTS.md"), "ACP_NOT_WS_EXTERNAL_RULE\n");
  writeFileSync(join(external, "outside.md"), "outside\n");
  const remoteUri = "https://example.test/docs/reference.md";
  // A parent segment makes the URI no workspace file, though it names one.
  const dotDotUri = `${pathToFileURL(docs).href}/../docs/a.md`;
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startAutoSession(client);
    await runPrompt(client, "Hello.", TIMEOUT);
    const first = turnRequests(fixture)[0]!.body;

    const second = await runPromptBlocks(client, [
      { type: "text", text: "Read these." },
      { type: "resource", resource: { uri: remoteUri, text: "REMOTE_BODY" } },
      { type: "resource", resource: { uri: pathToFileURL(join(external, "outside.md")).href, text: "OUTSIDE_BODY" } },
      { type: "resource", resource: { uri: dotDotUri, text: "DOTDOT_BODY" } },
    ], TIMEOUT);
    expect(second.promptResult.result.stopReason).toBe("end_turn");
    const body = turnRequests(fixture)[1]!.body;
    // The instructions do not move, and nothing here brings a folder's rules.
    expect(instructionsText(body)).toBe(instructionsText(first));
    expect(promptExtends(first, body)).toBe(true);
    expect(promptText(body)).not.toContain("ACP_NOT_WS_DOCS_RULE");
    expect(promptText(body)).not.toContain("ACP_NOT_WS_EXTERNAL_RULE");
    expect(conversationText(body)).not.toContain("<scoped-rules");
    // The sources junket could not use still get their omission records, now
    // in the note at the end of the turn's message, and the user's notice.
    const latest = latestPromptText(body);
    expect(latest).toContain(`<project-rules-omitted from="${remoteUri}" reason="unsafe target" />`);
    expect(latest).toContain(`from="${dotDotUri}" reason="unsafe target" />`);
    expect(instructionsText(body)).not.toContain(remoteUri);
    expect(instructionsText(body)).not.toContain(dotDotUri);
    const notices = second.messages
      .filter((message: any) => message.method === "session/update")
      .map((message: any) => acpContentText(message.params?.update?.content))
      .join("\n");
    expect(notices).toContain("action=omitted");
    expect(notices).toContain("reason=unsafe target");
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("a model request that fails and is retried carries the attached folder's rules once", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    finalReply("ACP_RETRY_ONE"),
    // The source's `retryAfterUnavailable(0)` is a gateway helper; on the
    // configured route a 500 takes the same retry path as 503.
    () => new Response("provider temporarily unavailable", { status: 500 }),
    finalReply("ACP_RETRY_TWO"),
    finalReply("ACP_RETRY_THREE"),
  ]));
  const docs = join(fixture.workspace, "docs");
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, "AGENTS.md"), "ACP_RETRY_RULE\n");
  for (const name of ["a.md", "b.md"]) writeFileSync(join(docs, name), `${name}\n`);
  const attach = (name: string) => ({
    type: "resource",
    resource: { uri: pathToFileURL(join(docs, name)).href, text: `ATTACHED_${name}` },
  });
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startAutoSession(client);
    await runPrompt(client, "Hello.", TIMEOUT);
    const result = await runPromptBlocks(client, [{ type: "text", text: "Look." }, attach("a.md")], TIMEOUT);
    expect(result.promptResult.result.stopReason).toBe("end_turn");
    // The failed request and its retry are the same request.
    expect(turnRequests(fixture)).toHaveLength(3);
    const turns = turnRequests(fixture);
    expect(JSON.stringify(turns[2]!.body)).toBe(JSON.stringify(turns[1]!.body));
    expect(instructionsText(turns[2]!.body)).toBe(instructionsText(turns[0]!.body));
    expect(occurrenceCount(JSON.stringify(turns[2]!.body), "ACP_RETRY_RULE")).toBe(1);

    // The retried turn saved its note: the next attachment gets a reminder.
    await runPromptBlocks(client, [{ type: "text", text: "And this?" }, attach("b.md")], TIMEOUT);
    const last = turnRequests(fixture)[3]!.body;
    expect(promptExtends(turns[2]!.body, last)).toBe(true);
    expect(occurrenceCount(JSON.stringify(last), "ACP_RETRY_RULE")).toBe(1);
    expect(occurrenceCount(promptText(last), acpRulesReminder("docs"))).toBe(1);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test.skipIf(ignoresFileModes())(
  "an attached folder whose rule file cannot be read is reported in the note, not in the instructions",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      finalReply("ACP_UNREADABLE_ONE"),
      finalReply("ACP_UNREADABLE_TWO"),
    ]));
    const docs = join(fixture.workspace, "docs");
    mkdirSync(docs, { recursive: true });
    writeFileSync(join(docs, "AGENTS.md"), "ACP_UNREADABLE_RULE\n");
    chmodSync(join(docs, "AGENTS.md"), 0o000);
    writeFileSync(join(docs, "a.md"), "a\n");
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSession(client);
      await runPrompt(client, "Hello.", TIMEOUT);
      const result = await runPromptBlocks(client, [
        { type: "text", text: "Look." },
        { type: "resource", resource: { uri: pathToFileURL(join(docs, "a.md")).href, text: "ATTACHED_a.md" } },
      ], TIMEOUT);
      const turns = turnRequests(fixture);
      const body = turns[1]!.body;
      expect(instructionsText(body)).toBe(instructionsText(turns[0]!.body));
      expect(promptExtends(turns[0]!.body, body)).toBe(true);
      expect(promptText(body)).not.toContain("ACP_UNREADABLE_RULE");
      expect(latestPromptText(body)).toContain('reason="unreadable rule file"');
      const notices = result.messages
        .filter((message: any) => message.method === "session/update")
        .map((message: any) => acpContentText(message.params?.update?.content))
        .join("\n");
      expect(notices).toContain("reason=unreadable rule file");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "a prompt that attaches hundreds of files from a hundred folders keeps the instructions and bounds the note",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      finalReply("ACP_MANY_ONE"),
      finalReply("ACP_MANY_TWO"),
      finalReply("ACP_MANY_THREE"),
    ]));
    const folders = 100;
    const perFolder = 4;
    const resources: Array<Record<string, unknown>> = [];
    for (let index = 0; index < folders; index += 1) {
      const dir = join(fixture.workspace, `f${String(index).padStart(3, "0")}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "AGENTS.md"), `ACP_MANY_RULE_${index}\n`);
      for (let file = 0; file < perFolder; file += 1) {
        const path = join(dir, `file${file}.md`);
        writeFileSync(path, "x\n");
        resources.push({ type: "resource", resource: { uri: pathToFileURL(path).href, text: "S" } });
      }
    }
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSession(client);
      await runPrompt(client, "Hello.", TIMEOUT);
      const second = await runPromptBlocks(client, [{ type: "text", text: "Read all of these." }, ...resources], TIMEOUT);
      expect(second.promptResult.result.stopReason).toBe("end_turn");
      const turns = turnRequests(fixture);
      const first = turns[0]!.body;
      const body = turns[1]!.body;
      expect(instructionsText(body)).toBe(instructionsText(first));
      expect(promptExtends(first, body)).toBe(true);
      // The scoped-rules cap holds, and the folders it left out are named.
      const latest = latestPromptText(body);
      expect(occurrenceCount(latest, "<scoped-rules from=")).toBe(32);
      expect(latest).toContain('reason="selection cap"');
      expect(latest.length).toBeLessThan(128 * 1024);

      // The same attachments again: nothing grows without bound.
      await runPromptBlocks(client, [{ type: "text", text: "Again." }, ...resources], TIMEOUT);
      const again = turnRequests(fixture)[2]!.body;
      expect(instructionsText(again)).toBe(instructionsText(first));
      expect(promptExtends(body, again)).toBe(true);
      expect(occurrenceCount(latestPromptText(again), "<scoped-rules from=")).toBeLessThanOrEqual(32);
      expect(latestPromptText(again).length).toBeLessThan(128 * 1024);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);

test(
  "attached folder rules that changed between turns are sent again once, as replacing the earlier copy",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      finalReply("ACP_CHANGED_ONE"),
      finalReply("ACP_CHANGED_TWO"),
      finalReply("ACP_CHANGED_THREE"),
    ]));
    const docs = join(fixture.workspace, "docs");
    mkdirSync(docs, { recursive: true });
    writeFileSync(join(docs, "AGENTS.md"), "ACP_CHANGED_RULE_ONE\n");
    for (const name of ["a.md", "b.md"]) writeFileSync(join(docs, name), `${name}\n`);
    const attach = (name: string) => ({
      type: "resource",
      resource: { uri: pathToFileURL(join(docs, name)).href, text: `ATTACHED_${name}` },
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSession(client);
      await runPrompt(client, "Hello.", TIMEOUT);
      await runPromptBlocks(client, [{ type: "text", text: "First look." }, attach("a.md")], TIMEOUT);
      writeFileSync(join(docs, "AGENTS.md"), "ACP_CHANGED_RULE_TWO, now longer\n");
      await runPromptBlocks(client, [{ type: "text", text: "Second look." }, attach("b.md")], TIMEOUT);

      const turns = turnRequests(fixture);
      const [first, second, third] = turns.map((turn) => turn.body);
      expect(instructionsText(third!)).toBe(instructionsText(first!));
      expect(promptExtends(second!, third!)).toBe(true);
      expect(occurrenceCount(JSON.stringify(third), "ACP_CHANGED_RULE_ONE")).toBe(1);
      expect(occurrenceCount(JSON.stringify(third), "ACP_CHANGED_RULE_TWO")).toBe(1);
      expect(latestPromptText(third!).trimEnd().endsWith(
        "The rules below replace the earlier copy from the same file.\n\n" +
          acpRulesBlock("docs", "ACP_CHANGED_RULE_TWO, now longer"),
      )).toBe(true);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "after a kill during the request that carried the attached rules, the next attachment from the folder is delivered once",
  async () => {
    const fixture = createConfiguredProviderFixture(scripted([
      finalReply("ACP_KILL_ONE"),
      // The request that carries the note never gets an answer.
      () => new Promise<Response>(() => {}),
      finalReply("ACP_KILL_THREE"),
      finalReply("ACP_KILL_FOUR"),
    ]));
    const docs = join(fixture.workspace, "docs");
    mkdirSync(docs, { recursive: true });
    writeFileSync(join(docs, "AGENTS.md"), "ACP_KILL_RULE\n");
    for (const name of ["a.md", "b.md"]) writeFileSync(join(docs, name), `${name}\n`);
    const attach = (name: string) => ({
      type: "resource",
      resource: { uri: pathToFileURL(join(docs, name)).href, text: `ATTACHED_${name}` },
    });
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      const sessionId = await startAutoSession(client);
      await runPrompt(client, "Hello.", TIMEOUT);
      client.send({
        jsonrpc: "2.0",
        id: 40,
        method: "session/prompt",
        params: { prompt: [{ type: "text", text: "Look at this." }, attach("a.md")] },
      });
      await waitForCondition(
        "held request that carries the note",
        () => turnRequests(fixture).length === 2,
        TIMEOUT,
      );
      expect(occurrenceCount(JSON.stringify(turnRequests(fixture)[1]!.body), "ACP_KILL_RULE")).toBe(1);
      const exited = client.waitForExit();
      client.kill("SIGKILL");
      await exited;
      expect(client.signalCode).toBe("SIGKILL");
      client = undefined;

      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await client.request("initialize", { protocolVersion: 1 }, 10);
      const loaded = (await client.request(
        "session/load",
        { sessionId, cwd: fixture.workspace, mcpServers: [] },
        11,
      )) as any;
      expect(loaded.error).toBeUndefined();
      await client.request("session/set_mode", { modeId: "auto" }, 12);
      const retry = await runPromptBlocks(client, [{ type: "text", text: "Try again." }, attach("b.md")], TIMEOUT);
      expect(retry.promptResult.error).toBeUndefined();
      expect(retry.promptResult.result.stopReason).toBe("end_turn");
      const turns = turnRequests(fixture);
      // The initial prompt, the killed turn, and this retry: a request that
      // never reached the provider cannot stand in for the retry.
      expect(turns).toHaveLength(3);
      const last = turns.at(-1)!.body;
      expect(instructionsText(last)).toBe(instructionsText(turns[0]!.body));
      // The rules the killed turn never saved are not counted as delivered,
      // and they are not sent twice: the saved turn keeps the rule text once,
      // and the retry's own attachment to the same folder carries the reminder.
      expect(occurrenceCount(JSON.stringify(last), "ACP_KILL_RULE")).toBe(1);
      const fresh = latestPromptText(last);
      expect(fresh).toContain("ATTACHED_b.md");
      expect(fresh.trimEnd().endsWith(
        '<scoped-rules-reminder from="docs/AGENTS.md" scope="docs">The rules junket added earlier for this folder still apply.</scoped-rules-reminder>',
      )).toBe(true);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT * 2,
);
