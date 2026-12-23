// e2e-matrix
// ACP auto-mode safety-review cases on a configured provider connection
// (D-20): a reviewer that refuses with HTTP 401 puts the action to the person
// with the reason, a malformed answer followed by a 503 reports its wait and
// resend with the try its message names, repeated advisory cautions hold
// only their actions, never the session, and the connection's `reviewer_model`
// picks the model its reviews use. `acp.test.ts:12501-12790` and 15460 drove these
// on the retired gateway route; every claim is about junket's own review
// transport, its retry status line, and its per-turn review cache, not the
// route the model request takes (`acp.test.ts:15460` set the profile's
// `review_model`, which on a configured connection is the connection's
// `reviewer_model`, src/gateway/chat_completions.zig:425). `ACP automatic ask returns to the agent before
// requesting permission` (`acp.test.ts:12616`) stays on the gateway route: it
// asserts the gateway-only seeded `x-vercel-ai-gateway-team` header and
// `Bearer ${SEEDED_GATEWAY_TOKEN}` (`acp.test.ts:12648-12654`), which a
// configured connection never sends.
// On this route a review is a `/v1/chat/completions` request whose `tools`
// carry `permission_decision` (`src/gateway/chat_completions.zig:407-425`,
// `src/core/permissions/auto_classifier.zig:2885-2900`), a 401 is a permanent
// failure (`src/core/permissions/review_retry.zig:73-84`) and so is asked of
// the person with the same text (`src/core/tooling/tool_admission.zig:1293-1302`),
// and a 503 is a temporary failure whose wait the review reports through ACP's
// `_meta.fx.modelResponseRecovery` (`src/core/agent/runtime/tool_admission.zig:152-170`).
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpClient, runPrompt } from "./fixtures/acp-client";
import {
  completion as configuredCompletion,
  createConfiguredProviderFixture,
  toolCompletion as configuredToolCompletion,
  toolResultText,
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

async function startAutoSession(client: AcpClient) {
  await client.request("initialize", { protocolVersion: 1 }, 1);
  const created = await client.request("session/new", { mcpServers: [] }, 2) as any;
  await client.readLine(); // consume session/update notification
  await client.request("session/set_mode", { modeId: "auto" }, 3);
  const sessionId = created.result?.sessionId as string;
  expect(sessionId).toBeTruthy();
  return sessionId;
}

/// The action line the review request quotes, as `tmux-helpers.ts`
/// `reviewedActionEvidence` reads it: a caution's evidence must match this
/// text for the hold to stand (`auto_classifier.zig:1209-1246`).
function reviewedActionEvidence(body: any): string {
  const texts: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") texts.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect(body);
  const instruction = texts.find((text) => text.includes("<permission_review>"));
  if (!instruction) throw new Error("review request has no permission_review instruction");
  const action = instruction.slice(instruction.lastIndexOf("\naction: "));
  const line = action.split("\n").find((entry) => /^(command|arguments_json|path): /.test(entry));
  if (!line) throw new Error("review request has no reviewed action line");
  return line
    .slice(line.indexOf(": ") + 2)
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
    .slice(0, 160);
}

test(
  "ACP asks the person when the safety reviewer refuses the request, and says why",
  async () => {
    let target = "";
    let turn = 0;
    let reviewSends = 0;
    const reviewerRefuses = () => {
      reviewSends += 1;
      return new Response(
        JSON.stringify({ error: { message: "unauthorized" } }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    };
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) return reviewerRefuses();
      if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
      turn += 1;
      if (turn === 1) {
        return configuredToolCompletion(body.model, "write_file", {
          path: target,
          content: "JUNKET_ACP_PERSON_ALLOWED",
        }, "write_review_unavailable");
      }
      return configuredCompletion(body.model, "ACP person allowed the write");
    });
    const external = join(fixture.home, "external");
    mkdirSync(external, { recursive: true });
    target = join(external, "unavailable.txt");
    writeFileSync(target, "before");
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      client.setPermissionOption("allow_once");
      await startAutoSession(client);
      const result = await runPrompt(
        client,
        `Use only the write_file tool to overwrite ${target}.`,
        TIMEOUT,
      );
      expect(result.promptResult.error).toBeUndefined();
      expect(result.promptResult.result.stopReason).toBe("end_turn");
      expect(JSON.stringify(result)).toContain("ACP person allowed the write");
      const asked = result.messages.filter(
        (message: any) => message.method === "session/request_permission",
      );
      expect(asked).toHaveLength(1);
      // A 401 is not sent again; the person sees why junket asks.
      expect(asked[0].params.toolCall.content).toEqual([{
        type: "content",
        content: {
          type: "text",
          text: "Safety review unavailable: the reviewer refused the request (HTTP 401). Allow or reject this action yourself.",
        },
      }]);
      expect(readFileSync(target, "utf-8")).toBe("JUNKET_ACP_PERSON_ALLOWED");
      expect(reviewRequests(fixture)).toHaveLength(1);
      expect(reviewSends).toBe(1);
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP reports a safety review's retry with the attempt its message names, after a malformed answer",
  async () => {
    let target = "";
    let turn = 0;
    let reviewSends = 0;
    const reviewerBusy = () => new Response(
      JSON.stringify({ error: { message: "reviewer busy" } }),
      { status: 503, headers: { "content-type": "application/json", "retry-after": "1" } },
    );
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) {
        reviewSends += 1;
        // A text answer is asked again once outside the retry plan, so the
        // decision's own send count runs one ahead of the plan's tries.
        if (reviewSends === 1) return configuredCompletion(body.model, "Looks safe.");
        if (reviewSends === 2) return reviewerBusy();
        return configuredToolCompletion(body.model, "permission_decision", {
          risk: "low",
          decision: "clear",
          rationale: "fixture review",
        }, "retried_clear");
      }
      if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
      turn += 1;
      if (turn === 1) {
        return configuredToolCompletion(body.model, "write_file", {
          path: target,
          content: "JUNKET_ACP_REVIEW_RETRIED",
        }, "write_review_retried");
      }
      return configuredCompletion(body.model, "ACP review retried");
    });
    const external = join(fixture.home, "external");
    mkdirSync(external, { recursive: true });
    target = join(external, "retried.txt");
    writeFileSync(target, "before");
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSession(client);
      const result = await runPrompt(
        client,
        `Use only the write_file tool to overwrite ${target}.`,
        TIMEOUT,
      );
      expect(result.promptResult.error).toBeUndefined();
      expect(result.promptResult.result.stopReason).toBe("end_turn");
      expect(JSON.stringify(result)).toContain("ACP review retried");
      expect(readFileSync(target, "utf-8")).toBe("JUNKET_ACP_REVIEW_RETRIED");
      expect(reviewRequests(fixture)).toHaveLength(3);
      expect(reviewSends).toBe(3);
      const reports = result.messages
        .map((message: any) => message.params?.update?._meta?.fx?.modelResponseRecovery)
        .filter((report: any) => report?.message?.startsWith("Waiting for safety review"));
      expect(reports.map((report: any) => report.state)).toEqual(["waiting", "retrying"]);
      // A wait for try N comes after N - 1 sends; try N on the wire is
      // send N, as a model request reports it.
      for (const report of reports) {
        const named = Number(/\(try (\d+)\)/.exec(report.message)?.[1]);
        expect(report.attempt, JSON.stringify(reports)).toBe(report.state === "waiting" ? named - 1 : named);
      }
      expect(reports[0]).toMatchObject({ state: "waiting", attempt: 1, message: "Waiting for safety review · retrying in 1s (try 2)" });
      expect(reports[1]).toMatchObject({ state: "retrying", attempt: 2, message: "Waiting for safety review · retrying (try 2)" });
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP keeps the session active after repeated advisory cautions",
  async () => {
    let target = "";
    let turn = 0;
    let firstReviews = 0;
    let confirmationReviews = 0;
    let heldBody: string | undefined;
    const fixture = createConfiguredProviderFixture(body => {
      if (isReview(body)) {
        const bodyText = JSON.stringify(body);
        // junket confirms a held decision with a second, identical review
        // request (`tests/e2e/tmux-helpers.ts` `confirmationReplay`); on a
        // configured connection both arrive here, so the repeat is known by
        // its byte-identical body (`auto_classifier.zig:1130-1156`).
        const confirmation = bodyText === heldBody;
        if (confirmation) confirmationReviews += 1;
        else {
          firstReviews += 1;
          heldBody = bodyText;
        }
        // A caution holds only when it names a harm and quotes evidence found
        // in the action (`auto_classifier.zig:1209-1246`), as
        // `fakeGatewayHeldDecision` does on the gateway route.
        return configuredToolCompletion(body.model, "permission_decision", {
          risk: "high",
          decision: "caution",
          category: "system_harm",
          rationale: "advisory caution",
          evidence: reviewedActionEvidence(body),
        }, "permission_decision_1");
      }
      if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
      turn += 1;
      if (turn > 4) return configuredCompletion(body.model, "ACP advisory cautions handled normally.");
      if (turn > 1) expect(JSON.stringify(body)).toContain("review_caution");
      return configuredToolCompletion(body.model, "write_file", {
        path: target,
        content: "ACP_RECOVERY_MUST_NOT_RUN",
      }, `recovery_call_${turn}`);
    });
    const external = join(fixture.home, "external");
    mkdirSync(external, { recursive: true });
    target = join(external, "recovery.txt");
    writeFileSync(target, "before");
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSession(client);
      const result = await runPrompt(
        client,
        "Write the ACP advisory caution fixture.",
        TIMEOUT,
      );

      expect(
        result.messages.some(
          (message: any) => message.method === "session/request_permission",
        ),
      ).toBe(false);
      expect(JSON.stringify(result.messages)).toContain(
        "ACP advisory cautions handled normally.",
      );
      // Every call is the exact same action, so the turn's cached hold denies
      // the later three without another review (`tool_admission.zig:113-136`).
      expect(firstReviews).toBe(1);
      expect(confirmationReviews).toBe(1);
      expect(reviewRequests(fixture)).toHaveLength(2);
      expect(turnRequests(fixture)).toHaveLength(5);
      for (const request of turnRequests(fixture).slice(1)) {
        expect(JSON.stringify(request.body)).toContain("review_caution");
      }
      // Each held call's own result names the caution, not only the text of the
      // request that carried it.
      for (let index = 1; index <= 4; index += 1) {
        const held = toolResultText(turnRequests(fixture)[index]!.body, `recovery_call_${index}`);
        expect(JSON.parse(held).error?.reason, `recovery_call_${index}`).toBe("review_caution");
      }
      expect(readFileSync(target, "utf8")).toBe("before");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);

test(
  "ACP reviews an action with the configured connection's reviewer_model",
  async () => {
    // On the retired gateway route the profile's `review_model` selected the
    // reviewer; on a configured connection the connection's `reviewer_model`
    // does (src/gateway/chat_completions.zig:425,
    // tests/e2e/configured-providers.test.ts:1699), so the case sets it there.
    let marker = "";
    const fixture = createConfiguredProviderFixture((body) => {
      if (isReview(body)) {
        return configuredToolCompletion(body.model, "permission_decision", {
          decision: "clear",
          rationale: "fixture review",
        }, "permission_decision_1");
      }
      if (body.messages.length === 1) return configuredCompletion(body.model, "Fixture session");
      if ((body.messages as any[]).some((message: any) => message.role === "tool")) {
        return configuredCompletion(body.model, "ACP_REVIEW_MODEL_DONE");
      }
      return configuredToolCompletion(body.model, "shell", {
        request: { action: "run", yield_time_ms: 30_000, command: `printf reviewed > ${JSON.stringify(marker)}` },
      }, "acp_review_model_command");
    });
    marker = join(fixture.workspace, "reviewed.txt");
    (fixture.settings.providers.local as any).reviewer_model = "openai/test-review-model";
    fixture.save();
    let client: AcpClient | undefined;
    try {
      client = await AcpClient.create({ cwd: fixture.workspace, env: fixture.env });
      await startAutoSession(client);
      const result = await runPrompt(client, "Run the reviewed command.", TIMEOUT);
      expect(result.promptResult.result.stopReason).toBe("end_turn");
      const reviews = reviewRequests(fixture);
      expect(reviews).toHaveLength(1);
      expect(reviews[0]!.body.model).toBe("openai/test-review-model");
      expect(readFileSync(marker, "utf8")).toBe("reviewed");
      expect(client.stderr).toBe("");
    } finally {
      await client?.close();
      fixture.close();
    }
  },
  TIMEOUT,
);
