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
import { expect, test } from "bun:test";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import { completion, createConfiguredProviderFixture } from "./fixtures/chat-completions";
import { logLines, savedSessionIds } from "./saved-sessions";

const TIMEOUT = 30_000;
const TITLE_INSTRUCTION = "Generate a short title";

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
