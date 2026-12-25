// e2e-matrix
// ACP image prompts on a configured provider connection: an oversized image is
// withheld with recovery guidance and its original saved as a blob, an
// image-only prompt publishes and reloads the shared "Image session" title, an
// inline image above the encoded limit is withheld and ACP stays usable, a
// text-only selected model refuses images without a provider call or
// images-dir snapshot, and a MIME mismatch is refused before any provider
// request without an orphaned snapshot. An image prompt with literal image
// references reaches the provider and replays from saved history
// (`tests/e2e/acp.test.ts:12036`), and an image prompt's second prompt starts
// with the first request's messages (`tests/e2e/acp.test.ts:13597`). On the
// configured native vision route the image rides in the first request's
// `image_url` part rather than a gateway Vision tool call, and `promptExtends`
// checks the prefix. `acp.test.ts` drove these cases on the retired gateway
// route; every claim is about junket's image handling, not the model's route
// (D-20). On the configured route `supports_vision` in the
// connection's model_metadata decides the image route
// (`src/gateway/chat_completions.zig:226`) instead of a gateway catalog tag,
// inline images ride as OpenAI `image_url` parts
// (`src/gateway/chat_completions_protocol.zig:398`), prompt images are saved
// as session blobs (`src/core/session/session_adapter.zig:3110`), and
// `turnRequests` is the conversation-request equivalent of the gateway's
// request list.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runFx } from "../evals/eval-helpers";
import { AcpClient, AcpReadTimeoutError, runPrompt, runPromptBlocks } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  promptExtends,
  promptText,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";
import { paddedPng, solidPng } from "./fixtures/image-encoding";
import { savedText, sessionDir } from "./saved-sessions";

const TIMEOUT = 30_000;
const PNG_1X1_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlXYX0AAAAASUVORK5CYII=";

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

/// Makes the configured local model accept images, before the client starts.
function enableVision(fixture: Fixture): void {
  (fixture.settings.providers.local.model_metadata as Record<string, any>)["local-model"].supports_vision = true;
  fixture.save();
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

async function startAutoSession(client: AcpClient) {
  await client.request("initialize", { protocolVersion: 1 }, 1);
  const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
  await client.readLine(); // consume session/update notification
  await client.request("session/set_mode", { modeId: "auto" }, 3);
  const sessionId = created.result?.sessionId as string;
  expect(sessionId).toBeTruthy();
  return sessionId;
}

/// The configured route sends inline images as `image_url` parts with a data
/// URL (`src/gateway/chat_completions_protocol.zig:398`); a withheld image
/// leaves no image part and no data URL in the request messages.
function expectNoInlineImage(body: any): void {
  const imageParts = (body.messages as any[])
    .flatMap((message) => Array.isArray(message.content) ? message.content : [])
    .filter((part: any) => part?.type === "image_url" || part?.type === "image" || part?.type === "file");
  expect(imageParts).toHaveLength(0);
  expect(JSON.stringify(body.messages)).not.toContain("data:image/");
}

// A withheld image's original: the session's blob, which the notice names
// (D79) and its saved prompt names by hash, without the image's bytes (D89).
function expectSavedOriginal(home: string, sessionId: string, body: string, original: Buffer): void {
  const named = /The original is saved at (\S+)\. Use/.exec(body)?.[1];
  const hash = createHash("sha256").update(original).digest("hex");
  const blob = join(sessionDir(home, sessionId), "blobs", hash);
  expect(named).toBe(blob);
  expect(readFileSync(blob)).toEqual(original);
  const saved = savedText(home, sessionId);
  expect(saved).toContain(hash);
  expect(saved).not.toContain(original.toString("base64"));
}

/// A refused image prompt leaves no snapshot in the session's images dir (the
/// source's exact check, `tests/e2e/acp.test.ts:12421-12422`). The older
/// side-folder layout lived at `~/.junket/sessions/<id>/images`
/// (`src/core/session/session_adapter.zig:5514`); current v2 sessions have no
/// images dir and save prompt images as blobs instead
/// (`src/core/session/session_adapter.zig:3110`).
function expectNoImageSnapshots(fixture: Fixture, sessionId: string): void {
  for (const dir of [
    join(fixture.home, ".junket", "sessions", sessionId, "images"),
    join(sessionDir(fixture.home, sessionId), "images"),
  ]) {
    if (existsSync(dir)) expect(readdirSync(dir)).toEqual([]);
  }
}

/// The prompt image's blob is absent too: a MIME mismatch is refused during
/// prompt parsing, before the turn starts or saves its images (D89).
function expectNoSavedImageBlob(fixture: Fixture, sessionId: string, image: Buffer): void {
  const hash = createHash("sha256").update(image).digest("hex");
  expect(existsSync(join(sessionDir(fixture.home, sessionId), "blobs", hash))).toBe(false);
}

test("ACP retains an oversized image and gives the model recovery guidance", async () => {
  const image = paddedPng(solidPng(3420, 2224), 6_000_000);
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredCompletion(model, "oversized image prompt complete"),
  ]));
  enableVision(fixture);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const sessionId = await startAutoSession(client);
    const prompted = await runPromptBlocks(
      client,
      [{ type: "image", data: image.toString("base64"), mimeType: "image/png" }],
      TIMEOUT,
    );
    expect(prompted.promptResult.result.stopReason).toBe("end_turn");
    const turns = turnRequests(fixture);
    expect(turns).toHaveLength(1);
    const body = turns[0]!.body;
    expectNoInlineImage(body);
    const bodyText = promptText(body);
    expect(bodyText).toContain("3420x2224 pixels");
    expect(bodyText).toContain("5 MiB encoded per image");
    expect(bodyText).toContain("The original is saved at ");
    expectSavedOriginal(fixture.home, sessionId, bodyText, image);
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("image-only prompt publishes and reloads the shared image title", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredCompletion(model, "image-only prompt complete"),
  ]));
  enableVision(fixture);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const sessionId = await startAutoSession(client);
    const prompted = await runPromptBlocks(
      client,
      [{ type: "image", data: PNG_1X1_BASE64, mimeType: "image/png" }],
      TIMEOUT,
    );
    expect(prompted.promptResult.result.stopReason).toBe("end_turn");
    expect(prompted.messages.find((message) =>
      message.params?.update?.sessionUpdate === "session_info_update"
    )?.params.update.title).toBe("Image session");
    expect(turnRequests(fixture)).toHaveLength(1);
    await client.close();

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 97);
    client.send({
      jsonrpc: "2.0",
      id: 98,
      method: "session/load",
      params: { sessionId, cwd: fixture.workspace, mcpServers: [] },
    });
    const replay: any[] = [];
    let loadResponse: any = null;
    while (loadResponse === null) {
      const message = await client.readLine() as any;
      if (message.id === 98) loadResponse = message;
      else replay.push(message);
    }

    expect(loadResponse.error).toBeUndefined();
    expect(replay.find((message) =>
      message.params?.update?.sessionUpdate === "session_info_update"
    )?.params.update.title).toBe("Image session");
    const userChunks = replay.filter((message) =>
      message.params?.update?.sessionUpdate === "user_message_chunk"
    );
    expect(userChunks.map((message) => message.params.update.content.type)).toEqual([
      "text",
      "image",
    ]);
    expect(userChunks[0]?.params.update.content.text).toBe("[Image #1]");
    expect(new Set(userChunks.map((message) => message.params.update.messageId)).size).toBe(1);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("ACP's second prompt after an image prompt starts with the last request of the first", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredCompletion(model, "ACP_FIRST_IMAGE_ANSWER"),
    (model) => configuredCompletion(model, "ACP_SECOND_ANSWER"),
  ]));
  enableVision(fixture);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await startAutoSession(client);
    const first = await runPromptBlocks(
      client,
      [
        { type: "text", text: "Describe the image." },
        { type: "image", data: PNG_1X1_BASE64, mimeType: "image/png" },
      ],
      TIMEOUT,
    );
    expect(first.promptResult.error).toBeUndefined();
    expect(first.promptResult.result.stopReason).toBe("end_turn");
    // With native vision the first prompt is one conversation request: no
    // gateway Vision tool call. `supports_vision` selects the native route
    // (`src/gateway/chat_completions.zig:226`) and the image rides as an
    // OpenAI `image_url` part (`src/gateway/chat_completions_protocol.zig:398`).
    const turns = turnRequests(fixture);
    expect(turns).toHaveLength(1);
    const firstBody = JSON.stringify(turns[0]!.body);
    expect(firstBody).toContain("image_url");
    expect(firstBody).toContain(PNG_1X1_BASE64);

    const second = await runPrompt(client, "And once more.", TIMEOUT);
    expect(second.promptResult.result.stopReason).toBe("end_turn");
    expect(turnRequests(fixture)).toHaveLength(2);
    expect(promptExtends(turnRequests(fixture)[0]!.body, turnRequests(fixture)[1]!.body)).toBe(true);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("inline image above the encoded limit is withheld and ACP stays usable", async () => {
  const maxEncodedImageBytes = 5 * 1024 * 1024;
  const largestFittingRawImage = Math.floor(maxEncodedImageBytes / 4) * 3;
  const oversized = Buffer.alloc(largestFittingRawImage + 1);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(oversized);
  const imageData = oversized.toString("base64");
  expect(Buffer.byteLength(imageData)).toBe(maxEncodedImageBytes + 4);
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredCompletion(model, "ACP image deferred"),
    (model) => configuredCompletion(model, "ACP image size recovery complete"),
  ]));
  enableVision(fixture);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const sessionId = await startAutoSession(client);
    client.send({
      jsonrpc: "2.0",
      id: 99,
      method: "session/prompt",
      params: {
        prompt: [{
          type: "image",
          data: imageData,
          mimeType: "image/png",
        }],
      },
    });

    const prompted = await readResponse(client, 99, TIMEOUT);
    expect(prompted.result?.stopReason).toBe("end_turn");
    const firstTurns = turnRequests(fixture);
    expect(firstTurns).toHaveLength(1);
    const body = firstTurns[0]!.body;
    const bodyText = promptText(body);
    expect(bodyText).toContain("dimensions could not be verified");
    expect(bodyText).toContain("The original is saved at ");
    expectNoInlineImage(body);
    expectSavedOriginal(fixture.home, sessionId, bodyText, oversized);

    const recovered = await runPrompt(
      client,
      "Confirm the ACP connection remains usable after image deferral.",
      TIMEOUT,
    );
    expect(recovered.promptResult.result.stopReason).toBe("end_turn");
    expect(turnRequests(fixture)).toHaveLength(2);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, 60_000);

test("selected text-only model rejects images without leaking an internal error", async () => {
  const imageData = PNG_1X1_BASE64;
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredCompletion(model, "ACP image rejection recovery complete"),
  ]));
  // The selected local model declares it cannot see images
  // (`src/gateway/chat_completions.zig:226`).
  (fixture.settings.providers.local.model_metadata as Record<string, any>)["local-model"].supports_vision = false;
  fixture.save();
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const initialized = await client.request(
      "initialize",
      { protocolVersion: 1 },
      1,
    ) as any;
    expect(initialized.result.agentCapabilities.promptCapabilities.image).toBe(true);
    const created = await client.request(
      "session/new",
      { mcpServers: [] },
      2,
    ) as any;
    await client.readLine();
    const sessionId = created.result.sessionId as string;
    await client.request("session/set_mode", { modeId: "auto" }, 3);

    client.send({
      jsonrpc: "2.0",
      id: 100,
      method: "session/prompt",
      params: {
        prompt: [{ type: "image", data: imageData, mimeType: "image/png" }],
      },
    });
    const rejected = await readResponse(client, 100);
    expect(rejected.error).toEqual({
      code: -32602,
      message: "Image prompts are unavailable for the selected model",
    });
    expect(fixture.requests).toHaveLength(0);
    // The source's no-saved-image check (`tests/e2e/acp.test.ts:12421-12422`)
    // reads the session's images dir. In the v2 store prompt images are saved
    // as blobs before the first request is built
    // (`src/core/agent/runtime/orchestrator.zig:8753-8768`), so the failed turn
    // leaves no images-dir snapshot and no history entry.
    expectNoImageSnapshots(fixture, sessionId);

    const rejectedDetail = await runFx(["session", "--id", sessionId, "--json"], {
      cwd: fixture.workspace,
      env: { HOME: fixture.home },
      timeoutMs: TIMEOUT,
    });
    expect(rejectedDetail.code).toBe(0);
    expect(JSON.parse(rejectedDetail.stdout).history_len).toBe(0);

    const recovered = await runPrompt(
      client,
      "Confirm the ACP connection remains usable after image rejection.",
      TIMEOUT,
    );
    expect(recovered.promptResult.result.stopReason).toBe("end_turn");
    expect(turnRequests(fixture)).toHaveLength(1);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("image prompt MIME mismatch fails before the Gateway without an orphaned snapshot", async () => {
  const imageData = PNG_1X1_BASE64;
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredCompletion(model, "ACP image recovery complete"),
  ]));
  enableVision(fixture);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const sessionId = await startAutoSession(client);
    client.send({
      jsonrpc: "2.0",
      id: 95,
      method: "session/prompt",
      params: {
        prompt: [
          { type: "text", text: "Reject the mismatched image." },
          { type: "image", data: imageData, mimeType: "image/jpeg" },
        ],
      },
    });

    const rejected = await readResponse(client, 95);
    expect(rejected.error).toEqual({
      code: -32602,
      message: "Invalid image prompt block",
    });
    expect(fixture.requests).toHaveLength(0);
    expectNoImageSnapshots(fixture, sessionId);
    expectNoSavedImageBlob(fixture, sessionId, Buffer.from(imageData, "base64"));

    const recovered = await runPrompt(
      client,
      "Confirm the ACP connection remains usable.",
      TIMEOUT,
    );
    expect(recovered.promptResult.result.stopReason).toBe("end_turn");
    expect(turnRequests(fixture)).toHaveLength(1);
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);

test("image prompt reaches the configured connection and replays from saved history", async () => {
  const fixture = createConfiguredProviderFixture(scripted([
    (model) => configuredCompletion(model, "image prompt complete"),
  ]));
  enableVision(fixture);
  let client: AcpClient | undefined;
  try {
    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    const sessionId = await startAutoSession(client);
    client.send({
      jsonrpc: "2.0",
      id: 94,
      method: "session/prompt",
      params: {
        prompt: [
          { type: "text", text: "User literal [Image #1]." },
          { type: "image", data: PNG_1X1_BASE64, mimeType: "image/png" },
          { type: "text", text: "After image." },
        ],
      },
    });

    const completed = await readResponse(client, 94);
    expect(completed.error).toBeUndefined();
    expect(completed.result.stopReason).toBe("end_turn");
    const turns = turnRequests(fixture);
    expect(turns).toHaveLength(1);
    const bodyText = JSON.stringify(turns[0]!.body);
    expect(bodyText).toContain("image/png");
    expect(bodyText).toContain(PNG_1X1_BASE64);
    // The request names the session's blob of the image (D79).
    const imageBytes = Buffer.from(PNG_1X1_BASE64, "base64");
    const blob = join(sessionDir(fixture.home, sessionId), "blobs", createHash("sha256").update(imageBytes).digest("hex"));
    expect(bodyText).toContain("[Image #1 (image/png) is saved at ");
    expect(bodyText).toContain(blob);
    expect(readFileSync(blob)).toEqual(imageBytes);

    const detail = await runFx(["session", "--id", sessionId, "--json"], {
      cwd: fixture.workspace,
      env: { HOME: fixture.home },
      timeoutMs: TIMEOUT,
    });
    expect(detail.code, detail.stdout + detail.stderr).toBe(0);
    expect(JSON.parse(detail.stdout).history_len).toBe(1);
    await client.close();

    client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
    await client.request("initialize", { protocolVersion: 1 }, 95);
    client.send({
      jsonrpc: "2.0",
      id: 96,
      method: "session/load",
      params: { sessionId, cwd: fixture.workspace, mcpServers: [] },
    });
    const replay: any[] = [];
    while (true) {
      const message = await client.readLine() as any;
      if (message.id === 96) {
        expect(message.error).toBeUndefined();
        break;
      }
      replay.push(message);
    }
    const userChunks = replay.filter((message) =>
      message.params?.update?.sessionUpdate === "user_message_chunk"
    );
    const imageChunk = userChunks.find((message) =>
      message.params?.update?.sessionUpdate === "user_message_chunk" &&
      message.params?.update?.content?.type === "image"
    );
    expect(userChunks.map((message) => message.params.update.content.type)).toEqual([
      "text",
      "image",
    ]);
    expect(userChunks[0]?.params.update.content.text).toBe(
      "User literal [Image #1].\n[Image #1]\nAfter image.",
    );
    expect(new Set(userChunks.map((message) => message.params.update.messageId)).size).toBe(1);
    expect(imageChunk?.params.update.content).toMatchObject({
      type: "image",
      mimeType: "image/png",
      data: PNG_1X1_BASE64,
    });
    expect(client.stderr).toBe("");
  } finally {
    await client?.close();
    fixture.close();
  }
}, TIMEOUT);
