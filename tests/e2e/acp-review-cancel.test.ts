// e2e-matrix
// A cancelled prompt aborts its held automatic review and leaves the ACP server
// usable, stdin EOF cancels a pending permission request without writing, and a
// cancel that stops two shell calls finishes the running one failed and the
// queued one failed with `Cancelled`. `acp.test.ts` drove these on the retired
// gateway route; the claims are about cancellation and shutdown, not the
// model's route (D-20).
import { expect, test } from "bun:test";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, AcpReadTimeoutError, runPrompt, waitForCondition } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

/// The conversation's requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

function reviewRequests(fixture: Fixture) {
  return fixture.requests.filter(entry => isReview(entry.body));
}

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
}

async function readResponse(
  client: Pick<AcpClient, "readLine">,
  id: number,
  timeoutMs = TIMEOUT,
): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const message = await client.readLine(
        Math.min(3_000, Math.max(100, deadline - Date.now())),
      ) as any;
      if (message.id === id) return message;
    } catch (err) {
      if (err instanceof AcpReadTimeoutError) continue;
      throw err;
    }
  }
  throw new Error(`timed out waiting for ACP response id=${id}`);
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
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

test("protocol request cancellation aborts held automatic review and keeps server usable", async () => {
  const heldReview = deferred<Response>();
  let reviewModel = "local-model";
  let marker = "";
  let turn = 0;
  const fixture = createConfiguredProviderFixture(body => {
    if (isReview(body)) {
      reviewModel = body.model;
      return heldReview.promise;
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    turn += 1;
    if (turn === 1) {
      return configuredToolCompletion(body.model, "shell", {
        request: {
          action: "run",
          command: `printf cancelled > ${JSON.stringify(marker)}`,
          yield_time_ms: 30_000,
          timeout_ms: 600_000,
        },
      }, "cancelled_review_command");
    }
    return configuredCompletion(body.model, "follow-up after ACP review cancellation");
  });
  marker = join(fixture.workspace, "cancelled-review-must-not-run.txt");
  const clearReview = () => configuredToolCompletion(reviewModel, "permission_decision", {
    decision: "clear",
    rationale: "fixture review",
  });
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startAutoSession(client);

    sendPrompt(client, 396, "Run the held automatic review fixture.");
    await waitForCondition(
      "the held automatic reviewer request",
      () => reviewRequests(fixture).length === 1,
      TIMEOUT,
    );
    client.send({
      jsonrpc: "2.0",
      method: "$/cancel_request",
      params: { requestId: 396 },
    });

    const promptResponse = await readResponse(client, 396);
    expect(promptResponse.result?.stopReason).toBe("cancelled");

    heldReview.resolve(clearReview());
    await Bun.sleep(100);
    expect(reviewRequests(fixture)).toHaveLength(1);
    expect(turnRequests(fixture)).toHaveLength(1);
    expect(existsSync(marker)).toBe(false);

    const followUp = await runPrompt(
      client,
      "Confirm the ACP server still accepts prompts.",
      TIMEOUT,
    );
    expect(followUp.promptResult.result.stopReason).toBe("end_turn");
    expect(JSON.stringify(followUp)).toContain(
      "follow-up after ACP review cancellation",
    );
    expect(turnRequests(fixture)).toHaveLength(2);
    expect(reviewRequests(fixture)).toHaveLength(1);
    expect(existsSync(marker)).toBe(false);
    expect(client.stderr).toBe("");
  } finally {
    heldReview.resolve(clearReview());
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("stdin shutdown cancels a pending permission request", async () => {
  let target = "";
  let turn = 0;
  const fixture = createConfiguredProviderFixture(body => {
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    turn += 1;
    if (turn === 1) {
      return configuredToolCompletion(body.model, "write_file", {
        path: target,
        content: "blocked\n",
      }, "shutdown_permission_1");
    }
    return configuredCompletion(body.model, "permission shutdown complete");
  });
  const external = join(fixture.home, "external");
  mkdirSync(external, { recursive: true });
  target = join(external, "never-written.txt");
  (fixture.settings as any).permission = { edit: { [`${external}/**`]: "ask" } };
  fixture.save();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startAutoSession(client);
    sendPrompt(client, 296, "Request permission and wait.");
    await waitForCondition(
      "the permission fixture request",
      () => client!.rawLines.some(line => line.includes("session/request_permission")),
      TIMEOUT,
    );
    await Bun.sleep(50);
    client.endStdin();
    expect(await client.waitForExit()).toBe(0);
    expect(existsSync(target)).toBe(false);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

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

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(contentText).join("");
  if (content && typeof content === "object") {
    const value = content as Record<string, unknown>;
    return [
      contentText(value.text),
      contentText(value.value),
      contentText(value.content),
    ].join("");
  }
  return "";
}

test("ACP finishes tool calls that a cancel stopped before they ran", async () => {
  const fixture = createConfiguredProviderFixture((body) => {
    if (isReview(body)) {
      return configuredToolCompletion(body.model, "permission_decision", {
        decision: "clear",
        rationale: "fixture review",
      });
    }
    if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
    return chatSse(body.model, [
      {
        delta: {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_slow",
              type: "function",
              function: {
                name: "shell",
                arguments: JSON.stringify({
                  request: { action: "run", yield_time_ms: 30_000, command: "sleep 5; echo slow" },
                }),
              },
            },
            {
              index: 1,
              id: "call_skipped",
              type: "function",
              function: {
                name: "shell",
                arguments: JSON.stringify({
                  request: { action: "run", command: "echo skipped" },
                }),
              },
            },
          ],
        },
        finish_reason: null,
      },
      { delta: {}, finish_reason: "tool_calls" },
    ]);
  });
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
    if (created.error) throw new Error(JSON.stringify(created));
    await client.request("session/set_mode", { modeId: "full-access" }, 3);
    sendPrompt(client, 4, "Run both commands.");
    await waitForCondition(
      "slow command running",
      () => client!.rawLines.some(line => line.includes("\"call_slow\"") && line.includes("\"in_progress\"")),
      10_000,
    );
    client.send({ jsonrpc: "2.0", method: "session/cancel", params: {} });
    const response = await readResponse(client, 4);
    expect(response.result.stopReason).toBe("cancelled");
    const updates = (id: string) => client!.rawLines
      .map(line => JSON.parse(line))
      .filter((message: any) => message.method === "session/update" && message.params?.update?.toolCallId === id)
      .map((message: any) => message.params.update);
    const slowFinals = updates("call_slow").filter((update: any) => update.status === "completed" || update.status === "failed");
    expect(slowFinals.map((update: any) => update.status)).toEqual(["failed"]);
    const skipped = updates("call_skipped");
    expect(skipped.map((update: any) => update.status)).toEqual(["pending", "failed"]);
    expect(contentText(skipped[1].content)).toBe("Cancelled");
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, 45000);
