import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE_GATEWAY_MODEL, startDynamicFakeGateway, startFakeGateway, type FakeGatewayModel } from "../tmux-helpers";

// Every end-to-end test that needs a model server drives it through a
// configured connection, so the fake servers also answer the
// OpenAIChatCompletions path.
export const startFxGateway = (...args: Parameters<typeof startFakeGateway>) =>
  startFakeGateway(args[0], { ...args[1], chatCompletions: true });
export const startFxDynamicGateway = (...args: Parameters<typeof startDynamicFakeGateway>) =>
  startDynamicFakeGateway(args[0], { ...args[1], chatCompletions: true });

export type FakeGatewayConnectionOptions = {
  replace?: boolean;
  authEnv?: string;
  visionModel?: string;
  titleModel?: string;
  /// The models to derive metadata from, when the server answers its
  /// catalog from a function: asking it here would consume a scripted
  /// reply before the run.
  catalog?: FakeGatewayModel[];
};

/**
 * A fake gateway speaks the gateway wire protocol, but the built-in gateway
 * route is host-only (D-20). When a test points a run at a fake gateway, give
 * the run's home a configured connection to that same server instead. A
 * settings file the test already wrote keeps its own providers.
 */
export async function configureFakeGatewayConnection(
  profile: string,
  baseUrl: string,
  model: string | undefined,
  options: FakeGatewayConnectionOptions = {},
): Promise<void> {
  if (options.catalog) return writeFakeGatewayConnection(profile, baseUrl, model, options);
  let served: FakeGatewayModel[] = [];
  try {
    const response = await fetch(`${baseUrl}/__junket-test-models`);
    if (response.ok) {
      const body = await response.json();
      if (Array.isArray(body)) served = body as FakeGatewayModel[];
    }
  } catch {}
  return writeFakeGatewayConnection(profile, baseUrl, model, { ...options, catalog: served });
}

/// The same connection, written before this returns, for a caller that builds a
/// pane's environment immediately before launch and already holds the catalog.
export function writeFakeGatewayConnection(
  profile: string,
  baseUrl: string,
  model: string | undefined,
  options: FakeGatewayConnectionOptions = {},
): void {
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const path = join(profile, "settings.json");
  let settings: Record<string, any> = {};
  if (existsSync(path)) {
    try {
      settings = JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
    } catch {
      return;
    }
  }
  // A profile the test wrote keeps its own providers, unless the test says the
  // connection is its own and the server changed under it.
  const existing = settings.providers?.local as Record<string, any> | undefined;
  const shimOwned =
    existing?.protocol === "openai-chat-completions" &&
    (existing?.auth?.type === "none" ||
      (options.authEnv !== undefined && existing?.auth?.type === "bearer" && existing?.auth?.env === options.authEnv));
  if (settings.providers && !(options.replace && shimOwned)) return;

  const effort = (name: string) => ({ reasoning_effort: name });
  const fallback = (id: string) => ({
    context_window: 4_000_000,
    max_output_tokens: 64_000,
    supports_tool_use: true,
    supports_vision: true,
    reasoning_efforts: {
      minimal: effort("minimal"),
      low: effort("low"),
      medium: effort("medium"),
      high: effort("high"),
      xhigh: effort("xhigh"),
    },
  });
  const metadata: Record<string, unknown> = {};
  const served: any[] = options.catalog ?? [];
  for (const entry of served) {
    if (typeof entry?.id !== "string") continue;
    const levels = (entry.reasoning_options ?? [])
      .filter((option: any) => option?.type === "effort" && Array.isArray(option.values))
      .flatMap((option: any) => option.values as string[]);
    metadata[entry.id] = {
      context_window: entry.context_window ?? 4_000_000,
      max_output_tokens: entry.max_tokens ?? 64_000,
      supports_tool_use: entry.tags ? entry.tags.includes("tool-use") : true,
      supports_vision: entry.tags ? entry.tags.includes("vision") : true,
      ...(levels.length
        ? { reasoning_efforts: Object.fromEntries(levels.map((name: string) => [name, effort(name)])) }
        : {}),
    };
  }
  const declared = model ?? (typeof settings.model === "string" ? settings.model : undefined) ?? served[0]?.id ?? FAKE_GATEWAY_MODEL;
  if (!metadata[declared]) metadata[declared] = fallback(declared);
  if (options.titleModel && !metadata[options.titleModel]) metadata[options.titleModel] = fallback(options.titleModel);

  settings.provider = "local";
  settings.providers = {
    ...(settings.providers ?? {}),
    local: {
      protocol: "openai-chat-completions",
      base_url: `${baseUrl}/v1`,
      auth: options.authEnv ? { type: "bearer", env: options.authEnv } : { type: "none" },
      // The gateway fixtures name a `toolChoice`; a connection sends the
      // same choice as `tool_choice` only in this mode
      // (src/gateway/chat_completions_protocol.zig:571-573).
      tool_choice_mode: "send",
      fetch_models: true,
      ...(options.visionModel ? { vision_model: options.visionModel } : {}),
      ...(options.titleModel ? { title_model: options.titleModel } : {}),
      model_metadata: metadata,
    },
  };
  settings.models = { ...(settings.models ?? {}), local: declared };
  writeFileSync(path, JSON.stringify(settings), { mode: 0o600 });
}
