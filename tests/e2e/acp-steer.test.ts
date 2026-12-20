// e2e-matrix
// ACP steering on a configured connection: a steering prompt sent while a turn
// runs is absorbed into that turn and replayed to the client, a steering prompt
// with no running turn starts an ordinary turn, and a steering prompt still
// queued when the turn is cancelled is reported dropped without ever reaching
// the conversation. `acp.test.ts` drove both on the retired gateway route;
// every claim is about junket's steering runtime and ACP surface, not the
// model's route (D-20). On the configured route the session title is answered
// by `scripted`, turn assertions read `turnRequests`, and the prompt arrives as
// chat-completions messages instead of the gateway's `prompt` array, read with
// `promptText` (tests/e2e/fixtures/chat-completions.ts:167).
import { expect, test } from "bun:test";
import { AcpClient, AcpReadTimeoutError } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  promptText,
  toolCompletion as configuredToolCompletion,
} from "./fixtures/chat-completions";

const TIMEOUT = 30_000;

type Fixture = ReturnType<typeof createConfiguredProviderFixture>;

const isReview = (body: any) =>
  body.tools?.some((tool: any) => tool.function?.name === "permission_decision");

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

/// One scripted reply per conversation turn; the title carries the prompt
/// alone and is answered without taking a step, and an auto-mode review is
/// answered clear.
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

/// The conversation's requests: the prompt's and one after each tool call. A
/// title carries one message, and a review rides as a `permission_decision`
/// call, so neither is here.
function turnRequests(fixture: Fixture) {
  return fixture.requests.filter(entry =>
    (entry.body?.messages?.length ?? 0) > 1 && !isReview(entry.body));
}

function sendPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }] },
  });
}

function sendSteeringPrompt(client: AcpClient, id: number, text: string): void {
  client.send({
    jsonrpc: "2.0",
    id,
    method: "session/prompt",
    params: { prompt: [{ type: "text", text }], _meta: { fx: { steer: true } } },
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

test(
  "ACP folds a steering prompt into the running turn",
  async () => {
    const firstRequest = deferred<void>();
    const releaseFirst = deferred<void>();
    const fixture = createConfiguredProviderFixture(scripted([
      async (model) => {
        firstRequest.resolve();
        await releaseFirst.promise;
        return configuredCompletion(model, "Reading the first tab.");
      },
      (model) => configuredCompletion(model, "Summarized the other tab."),
      (model) => configuredCompletion(model, "Idle steering ran as its own turn."),
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      const init = await client.request("initialize", { protocolVersion: 1 }, 1) as any;
      expect(init.result.agentCapabilities._meta.fx.steering).toBe(true);
      const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
      expect(created.error).toBeUndefined();
      await client.readLine();

      sendPrompt(client, 100, "Summarize the first tab.");
      await firstRequest.promise;
      sendSteeringPrompt(client, 101, "No, the other tab.");
      sendPrompt(client, 102, "Unopted second prompt.");
      const rejected = await readResponse(client, 102);
      expect(rejected.error.code).toBe(-32600);
      expect(rejected.error.message).toBe("Prompt already in progress");
      releaseFirst.resolve();

      const { responses, messages } = await readUntilResponses(client, [100, 101]);
      expect(responses.get(100)!.result.stopReason).toBe("end_turn");
      const steered = responses.get(101)!;
      expect(steered.error).toBeUndefined();
      expect(steered.result.stopReason).toBe("end_turn");
      expect(steered.result._meta.fx.steering).toBe("absorbed");
      expect(steered.result.usage).toBeUndefined();

      const replay = messages.find((message) =>
        message.params?.update?.sessionUpdate === "user_message_chunk" &&
        message.params.update.content?.text === "No, the other tab."
      );
      expect(replay?.params.update._meta.fx.steering.requestId).toBe(101);
      const turns = turnRequests(fixture);
      expect(turns).toHaveLength(2);
      expect(promptText(turns[0]!.body)).not.toContain("No, the other tab.");
      expect(promptText(turns[1]!.body)).toContain("No, the other tab.");
      const agentText = messages
        .filter((message) => message.params?.update?.sessionUpdate === "agent_message_chunk")
        .map((message) => message.params.update.content.text)
        .join("");
      expect(agentText).toContain("Summarized the other tab.");

      // A steering prompt with no running turn starts an ordinary turn.
      sendSteeringPrompt(client, 103, "idle steer");
      const idle = (await readUntilResponses(client, [103])).responses.get(103)!;
      expect(idle.error).toBeUndefined();
      expect(idle.result.stopReason).toBe("end_turn");
      expect(idle.result._meta).toBeUndefined();
      const allTurns = turnRequests(fixture);
      expect(allTurns).toHaveLength(3);
      expect(promptText(allTurns[2]!.body)).toContain("idle steer");
      expect(client.stderr).toBe("");
    } finally {
      releaseFirst.resolve();
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP reports queued steering as cancelled when the turn is cancelled",
  async () => {
    const firstRequest = deferred<void>();
    const releaseFirst = deferred<void>();
    const fixture = createConfiguredProviderFixture(scripted([
      async (model) => {
        firstRequest.resolve();
        await releaseFirst.promise;
        return configuredCompletion(model, "too late");
      },
    ]));
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({
        cwd: fixture.workspace,
        env: fixture.env,
      });
      await client.request("initialize", { protocolVersion: 1 }, 1);
      const created = await client.request("session/new", { cwd: fixture.workspace, mcpServers: [] }, 2) as any;
      expect(created.error).toBeUndefined();
      await client.readLine();

      sendPrompt(client, 200, "Start a long task.");
      await firstRequest.promise;
      sendSteeringPrompt(client, 201, "Actually stop and do something else.");
      sendPrompt(client, 202, "Unopted prompt marks steering as queued.");
      expect((await readResponse(client, 202)).error.code).toBe(-32600);
      client.send({ jsonrpc: "2.0", method: "session/cancel", params: {} });

      const { responses, messages } = await readUntilResponses(client, [200, 201]);
      expect(responses.get(200)!.result.stopReason).toBe("cancelled");
      expect(responses.get(201)!.result.stopReason).toBe("cancelled");
      expect(responses.get(201)!.result._meta.fx.steering).toBe("dropped");
      expect(messages.some((message) =>
        message.params?.update?.sessionUpdate === "user_message_chunk"
      )).toBe(false);
      expect(client.stderr).toBe("");
    } finally {
      releaseFirst.resolve();
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);
