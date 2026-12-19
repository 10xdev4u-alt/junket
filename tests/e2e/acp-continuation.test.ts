// e2e-matrix
// A whitespace-only reply after two silent tool steps makes junket ask the model
// to summarize what it just did, keeps that summary for the next prompt, and
// replays neither the summary prompt nor recovery markers on session/load.
// `acp.test.ts` drove this on the retired gateway route; every claim is about
// the continuation and replay, not the model's route (D-20).
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  conversationText,
  createConfiguredProviderFixture,
  promptExtends,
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

/// The conversation's requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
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
    let message: any;
    try {
      message = await client.readLine(Math.min(3_000, Math.max(100, deadline - Date.now())));
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
    if (ids.includes(message.id) && (message.result !== undefined || message.error !== undefined)) {
      responses.set(message.id, message);
    } else {
      messages.push(message);
    }
  }
  if (responses.size < ids.length) {
    throw new Error(`timed out waiting for ACP responses ${JSON.stringify(ids)}; got ${JSON.stringify([...responses.keys()])}`);
  }
  return { responses, messages };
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

test("ACP keeps the continuation for the next prompt and replays no prompt junket wrote", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredToolCompletion(model, "read_file", { path: "a.txt" }, "read_1"),
    (model) => configuredToolCompletion(model, "read_file", { path: "b.txt" }, "read_2"),
    (model) => configuredCompletion(model, " \n"),
    (model) => configuredCompletion(model, "ACP_CONTINUATION_SUMMARY"),
    (model) => configuredCompletion(model, "ACP_SECOND_ANSWER"),
  ]));
  writeFileSync(join(fixture.workspace, "a.txt"), "a\n");
  writeFileSync(join(fixture.workspace, "b.txt"), "b\n");
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const sessionId = await startAutoSession(client);
    const first = await runPrompt(client, "Read both fixture files.", TIMEOUT);
    expect(first.promptResult.result.stopReason).toBe("end_turn");
    expect(turnRequests(fixture)).toHaveLength(4);
    expect(conversationText(turnRequests(fixture)[3]!.body)).toContain("Summarize what you just did.");

    const second = await runPrompt(client, "And once more.", TIMEOUT);
    expect(second.promptResult.result.stopReason).toBe("end_turn");
    const turns = turnRequests(fixture);
    expect(turns).toHaveLength(5);
    expect(promptExtends(turns[3]!.body, turns[4]!.body)).toBe(true);
    await client.close();

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 10);
    client.send({
      jsonrpc: "2.0",
      id: 91,
      method: "session/load",
      params: { sessionId, cwd: fixture.workspace, mcpServers: [] },
    });
    const loaded = await readUntilResponses(client, [91]);
    expect(loaded.responses.get(91)!.error).toBeUndefined();
    const replayed = JSON.stringify(loaded.messages);
    expect(replayed).toContain("Read both fixture files.");
    expect(replayed).toContain("ACP_CONTINUATION_SUMMARY");
    expect(replayed).toContain("ACP_SECOND_ANSWER");
    expect(replayed).not.toContain("Summarize what you just did.");
    expect(replayed).not.toContain("fx_recovery_prompt");
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);
