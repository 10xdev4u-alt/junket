// e2e-matrix
// The title a session adopts from its first prompt, on the connection a user
// configures. The case sat in `acp: model-independent` behind a gateway whose
// title replies the fake routed separately, which under D-20 is a host route
// no E2E may use; that describe is out of the matrix and never ran.
//
// A configured connection asks for a title only when its profile names one
// (`title_model`, `src/core/config/configured_provider.zig:164`), so this
// fixture names the same model for both requests and tells them apart by the
// instruction the title task sends (`src/core/session/session_title_generation.zig:33`).
// Two title-hang cases from `acp.test.ts:2711-2753` are ported too: a title
// request that never answers does not delay the first prompt's reply beyond
// its short grace, and a cancel ends the prompt without waiting for that title
// request's 15 s deadline.
import { expect, test } from "bun:test";
import { AcpClient, AcpReadTimeoutError, runPrompt } from "./fixtures/acp-client";
import { completion, createConfiguredProviderFixture, neverAnswers } from "./fixtures/chat-completions";
import { logLines, savedSessionIds } from "./saved-sessions";

const TIMEOUT = 30_000;
const TITLE_INSTRUCTION = "Generate a short title";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
}

async function readResponse(client: AcpClient, id: number, timeoutMs = TIMEOUT): Promise<any> {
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

test("ACP session adopts a generated title from the first prompt", async () => {
  const fixture = createConfiguredProviderFixture(body =>
    JSON.stringify(body).includes(TITLE_INSTRUCTION)
      ? completion(body.model, "ACP Generated Title")
      : completion(body.model, "ACP_MAIN_ANSWER_OK"));
  // The profile names the title model; without one the session keeps the title
  // it derives from the prompt and sends no title request.
  (fixture.settings.providers.local as any).title_model = "local-model";
  fixture.save();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request("session/new", { mcpServers: [] }, 2);
    await client.readLine();
    const result = await runPrompt(client, "Name this conversation for me.", TIMEOUT);

    expect(result.promptResult.result.stopReason).toBe("end_turn");
    expect(JSON.stringify(result.messages)).toContain("ACP_MAIN_ANSWER_OK");
    expect(JSON.stringify(result.messages)).toContain("ACP Generated Title");

    // Two requests: the answer, and the title task's own. The title task runs
    // alongside the turn, so either may arrive first; identify it by its text.
    expect(fixture.requests).toHaveLength(2);
    const titleRequests = fixture.requests.filter(request => JSON.stringify(request.body).includes(TITLE_INSTRUCTION));
    expect(titleRequests).toHaveLength(1);
    expect(titleRequests[0]!.body.model).toBe("local-model");

    // The generated title is saved with the session, not just announced.
    const titled = savedSessionIds(fixture.home).filter((id: string) => logLines(fixture.home, id)
      .some((line: any) => line.kind === "set" && line.key === "title" && JSON.stringify(line.value).includes("ACP Generated Title")));
    expect(titled).toHaveLength(1);
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP replies to the first prompt soon after its answer while the title request never answers", async () => {
  const fixture = createConfiguredProviderFixture(body =>
    JSON.stringify(body).includes(TITLE_INSTRUCTION)
      ? neverAnswers()
      : completion(body.model, "ACP_MAIN_ANSWER_OK"));
  (fixture.settings.providers.local as any).title_model = "local-model";
  fixture.save();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2);
    await client.readLine();
    const started = Date.now();
    const result = await runPrompt(client, "Name this conversation for me.", TIMEOUT);
    const elapsedMs = Date.now() - started;

    expect(result.promptResult.result.stopReason).toBe("end_turn");
    expect(JSON.stringify(result.messages)).toContain("ACP_MAIN_ANSWER_OK");
    const titleRequests = fixture.requests.filter(request => JSON.stringify(request.body).includes(TITLE_INSTRUCTION));
    expect(titleRequests).toHaveLength(1);
    // The title call's own deadline is 15 s; junket gives it a short grace
    // after the answer and then replies.
    expect(elapsedMs).toBeLessThan(8_000);

    // The session keeps the title derived from its first prompt.
    const titles = savedSessionIds(fixture.home).flatMap((id) => logLines(fixture.home, id)
      .filter((line: any) => line.kind === "set" && line.key === "title")
      .map((line: any) => JSON.stringify(line.value)));
    expect(titles).toHaveLength(1);
    expect(titles[0]).toContain("Name this conversation");
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);

test("ACP cancel on the first prompt does not wait for a title request that never answers", async () => {
  const chatRequest = deferred<void>();
  const titleRequest = deferred<void>();
  // Neither request ever gets response headers.
  const fixture = createConfiguredProviderFixture(body => {
    if (JSON.stringify(body).includes(TITLE_INSTRUCTION)) {
      titleRequest.resolve();
      return neverAnswers();
    }
    chatRequest.resolve();
    return neverAnswers();
  });
  (fixture.settings.providers.local as any).title_model = "local-model";
  fixture.save();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 1);
    await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2);
    await client.readLine();
    sendPrompt(client, 3, "Name this conversation for me.");
    await Promise.all([chatRequest.promise, titleRequest.promise]);
    const cancelledAt = Date.now();
    client.send({ jsonrpc: "2.0", method: "session/cancel", params: {} });
    // The title call's own deadline is 15 s, so a reply that waits for
    // it lands far past this bound.
    const reply = await readResponse(client, 3, 8_000);
    expect(Date.now() - cancelledAt).toBeLessThan(2_000);
    expect(reply.result.stopReason).toBe("cancelled");
    expect(client.stderr).toBe("");
  } finally { await client?.close(); fixture.close(); }
}, TIMEOUT);
