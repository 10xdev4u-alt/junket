const std = @import("std");
const text_utils = @import("../core/shared/text_utils.zig");

const api_key_validator_contract = @import("../core/auth/api_key_validator.zig");
const agent_stream_provider_contract = @import("../core/agent/stream_provider.zig");
const credentials = @import("../core/auth/credentials.zig");
const oauth_transport = @import("../core/auth/oauth_transport.zig");
const secret = @import("../core/auth/secret.zig");
const collections = @import("../core/shared/collections.zig");
const debug_trace = @import("../core/shared/debug_trace.zig");
const http_pool = @import("../core/shared/http_pool.zig");
const gateway_client = @import("../gateway/client.zig");
const gateway_base_url = @import("../core/shared/gateway_base_url.zig");
const catalog_fetch_failure = @import("../gateway/catalog_fetch_failure.zig");
const raw_answer_testing = @import("../gateway/raw_answer_testing.zig");
const chat_completions_protocol = @import("../gateway/chat_completions_protocol.zig");
const vercel_failure_diagnostics = @import("../gateway/vercel_failure_diagnostics.zig");
const vercel_protocol = @import("../gateway/vercel_protocol.zig");
const io_mod = @import("../core/shared/io.zig");
const gateway_provider = @import("../core/gateway/gateway_provider.zig");
const provider_set = @import("../core/gateway/provider_set.zig");
const provider_catalog = @import("../core/auth/provider_catalog.zig");
const model_capabilities = @import("../core/config/model_capabilities.zig");
const model_provider = @import("../core/config/model_provider.zig");
const vercel_model_policy = @import("../gateway/vercel_model_policy.zig");
const model_catalog = @import("../core/gateway/model_catalog.zig");
const shared_types = @import("../core/shared/types.zig");
const model_tool_schema = @import("../core/tooling/model_tool_schema.zig");
const tool_dispatch = @import("../core/tooling/tool_dispatch.zig");
const sort_utils = @import("../core/shared/sort_utils.zig");

const Allocator = std.mem.Allocator;

pub const default_model = "google/gemini-4-neon";
pub const title_model = "openai/gpt-5.6-luna";
pub const default_chat_url = "https://ai-gateway.vercel.sh/v4/ai/language-model";
pub const models_path = "/coding-agent/v1/models";
pub const retry_count: usize = 3;
pub const chat_url_env = "FX_GATEWAY_CHAT_URL";
pub const default_model_catalog_base_url = "https://ai-gateway.vercel.sh";
const e2e_gateway_models_url_env = "FX_TEST_GATEWAY_MODELS_URL";
const oauth_request_timeout_ms = oauth_transport.default_request_timeout_ms;
const oauth_response_max_bytes: usize = 64 * 1024;

pub const chat_url_provider = gateway_provider.ChatUrlProvider{
    .resolve_fn = resolveChatUrlForProvider,
};

pub fn agentChatUrl() []const u8 {
    return resolveChatUrl(default_chat_url, io_mod.getenv(chat_url_env));
}

pub const cli_model_catalog_provider = gateway_provider.CliModelCatalogProvider{
    .fetch_fn = fetchCliModelCatalog,
};

pub const api_key_validator = api_key_validator_contract.Provider{
    .validate_fn = validateApiKey,
};

pub const oauth_transport_provider = oauth_transport.Provider{
    .execute_fn = executeOAuthRequest,
};

pub const agent_stream_provider = agent_stream_provider_contract.Provider{
    .stream_fn = streamAgentCompletion,
    .build_request_fn = buildAgentRequestForProvider,
    .project_replay_fn = vercel_protocol.selectReplayParts,
    .provider_compaction_fn = vercel_model_policy.providerCompaction,
    .binds_reasoning_fn = vercel_model_policy.bindsReasoningAnyForm,
    .from_openai_or_anthropic_fn = vercel_model_policy.fromOpenAIOrAnthropic,
    .holds_compaction_block_fn = vercel_protocol.holdsCompactionBlock,
    .effort_updates_fn = vercel_model_policy.effortUpdates,
};

pub const provider_bundle = provider_set.Bundle{
    .capabilities = .{ .gateway_prompt_caching = true, .vision_fallback = true, .authoritative_model_catalog = true },
    .presentation = provider_catalog.find(.gateway),
    .auth_strategy = .vercel,
    .title_model = title_model,
    .fallback_model_capabilities_fn = vercel_model_policy.capabilitiesForModel,
    .agent_stream = agent_stream_provider,
    .cli_model_catalog = cli_model_catalog_provider,
    .model_catalog = model_catalog_provider,
};

pub const provider = gateway_provider.Provider{
    .oauth_transport = oauth_transport_provider,
    .chat_url = chat_url_provider,
};

pub fn buildAgentRequest(
    alloc: Allocator,
    request: agent_stream_provider_contract.RequestData,
) anyerror![]u8 {
    try request.validatePrompt();
    const projected = try shared_types.projectProviderReplay(alloc, request.messages, .{ .provider = .gateway, .model = request.model });
    defer if (projected) |messages| alloc.free(messages);
    if (projected != null) debug_trace.logf("gateway", "provider_replay_omitted provider=gateway reason=source_mismatch", .{});
    const budget: ?vercel_protocol.BuildBudget = if (request.budget) |value|
        .{ .deadline = value.deadline, .cancel_flag = value.cancel_flag }
    else
        null;
    if (budget) |active| try active.check();

    const tools_json = try buildAgentToolsJson(alloc, request);
    defer alloc.free(tools_json);
    const prompt_len = try std.math.add(
        usize,
        request.instructions.len,
        request.messages.len,
    );
    const prompt = try alloc.alloc(shared_types.ChatMessage, prompt_len);
    defer alloc.free(prompt);
    @memcpy(prompt[0..request.instructions.len], request.instructions);
    @memcpy(prompt[request.instructions.len..], projected orelse request.messages);
    var provider_options = request.provider_options;
    provider_options.cache_markers = vercel_model_policy.cacheMarkers(request.model);
    provider_options.single_system_message = vercel_model_policy.singleSystemMessage(request.model);
    // An effort update is an OpenAI message: no other model gets one, even
    // when the caller left the anchor's options on (D106).
    if (!vercel_model_policy.effortUpdates(request.model)) provider_options.effort_updates = null;

    if (request.verified_images) |images| {
        const response_format = request.response_format orelse
            return error.MissingStructuredResponseFormat;
        const body = try vercel_protocol.buildGatewayRequestBodyWithVerifiedImagesAndBudget(
            alloc,
            tools_json,
            prompt,
            images,
            provider_options,
            request.tool_choice,
            .{
                .name = response_format.name,
                .description = response_format.description,
                .schema = response_format.schema,
            },
            budget orelse .{},
        );
        return finalizeAgentRequestBody(alloc, request.model, body);
    }
    if (request.response_format != null) return error.StructuredResponseRequiresVerifiedImages;

    if (request.vision_mode != .required) {
        const body = if (budget) |active|
            vercel_protocol.buildGatewayRequestBodyWithOptionsAndBudget(
                alloc,
                tools_json,
                prompt,
                provider_options,
                request.tool_choice,
                request.max_output_tokens,
                active,
            )
        else
            vercel_protocol.buildGatewayRequestBodyWithOptionsAndOutputLimit(
                alloc,
                tools_json,
                prompt,
                provider_options,
                request.tool_choice,
                request.max_output_tokens,
            );
        return finalizeAgentRequestBody(alloc, request.model, try body);
    }

    if (request.vision_mode == .required) {
        const body = if (budget) |active|
            vercel_protocol.buildGatewayRequiredToolRequestBodyWithOptionsAndBudget(
                alloc,
                tools_json,
                prompt,
                provider_options,
                request.max_output_tokens,
                active,
            )
        else
            vercel_protocol.buildGatewayRequiredToolRequestBodyWithOptionsAndOutputLimit(
                alloc,
                tools_json,
                prompt,
                provider_options,
                request.max_output_tokens,
            );
        return finalizeAgentRequestBody(alloc, request.model, try body);
    }

    unreachable;
}

fn buildAgentRequestForProvider(
    _: ?*anyopaque,
    alloc: Allocator,
    request: agent_stream_provider_contract.RequestData,
) anyerror![]u8 {
    return buildAgentRequest(alloc, request);
}

fn resolveGatewayProviderOptions(
    model: []const u8,
    effort: shared_types.ReasoningEffort,
    fast_mode: bool,
) model_capabilities.ResolvedProviderOptions {
    return model_capabilities.resolveProviderOptionsForCapabilities(
        vercel_model_policy.capabilitiesForModel(model),
        effort,
        fast_mode,
    );
}

fn buildAgentToolsJson(
    alloc: Allocator,
    request: agent_stream_provider_contract.RequestData,
) ![]u8 {
    var out: std.Io.Writer.Allocating = .init(alloc);
    errdefer out.deinit();
    try out.writer.writeByte('[');
    var first = true;

    if (request.vision_mode == .required) {
        const vision = request.tools.registry.lookup("vision") orelse
            return error.VisionToolNotRegistered;
        try model_tool_schema.writeBuiltinFunctionSchema(alloc, &out.writer, vision.model_schema);
        try out.writer.writeByte(']');
        return out.toOwnedSlice();
    }

    for (request.tools.advertised_names) |name| {
        if (request.tools.advertisedFunction(name)) |function| {
            if (!first) try out.writer.writeByte(',');
            first = false;
            try model_tool_schema.writeBuiltinFunctionSchema(alloc, &out.writer, function);
        } else {
            const tool = request.tools.registry.lookup(name) orelse return error.AdvertisedToolNotRegistered;
            // A provider-executed tool with no provider advertisement is not
            // sent, as a custom connection's request omits it
            // (`src/gateway/function_tools.zig` select_functions).
            const write_advertisement = tool.write_provider_advertisement_fn orelse {
                if (tool.provider_executed) continue;
                return error.AdvertisedToolSchemaMissing;
            };
            if (!first) try out.writer.writeByte(',');
            first = false;
            try write_advertisement(alloc, &out.writer);
        }
    }
    for (request.tools.additional_functions) |tool| {
        if (toolNameSelected(request.tools.advertised_names, tool.name)) continue;
        if (!first) try out.writer.writeByte(',');
        first = false;
        try model_tool_schema.writeBuiltinFunctionSchema(alloc, &out.writer, tool);
    }
    for (request.tools.selected_dynamic) |tool| {
        if (toolNameSelected(request.tools.advertised_names, tool.name)) continue;
        if (!first) try out.writer.writeByte(',');
        first = false;
        try writeDynamicFunctionTool(&out.writer, tool);
    }
    if (request.vision_mode == .optional and
        !toolNameSelected(request.tools.advertised_names, "vision"))
    {
        const vision = request.tools.registry.lookup("vision") orelse
            return error.VisionToolNotRegistered;
        if (!first) try out.writer.writeByte(',');
        try model_tool_schema.writeBuiltinFunctionSchema(alloc, &out.writer, vision.model_schema);
    }
    try out.writer.writeByte(']');
    return out.toOwnedSlice();
}

fn toolNameSelected(names: []const []const u8, expected: []const u8) bool {
    for (names) |name| if (std.mem.eql(u8, name, expected)) return true;
    return false;
}

fn writeDynamicFunctionTool(
    writer: *std.Io.Writer,
    tool: agent_stream_provider_contract.DynamicFunctionTool,
) !void {
    try writer.writeAll("{\"type\":\"function\",\"name\":");
    try text_utils.writeJsonCompact(tool.name, writer);
    try writer.writeAll(",\"description\":");
    try text_utils.writeJsonCompact(tool.description, writer);
    try writer.writeAll(",\"inputSchema\":");
    try text_utils.writeJsonCompact(tool.input_schema, writer);
    try writer.writeByte('}');
}

fn finalizeAgentRequestBody(
    alloc: Allocator,
    model: []const u8,
    body: []u8,
) ![]u8 {
    if (!std.mem.eql(u8, model, "zai/glm-5.2")) return body;

    errdefer alloc.free(body);
    const identified = try vercel_protocol.withRequestUserAgent(
        alloc,
        body,
        gateway_client.user_agent,
    );
    alloc.free(body);
    return identified;
}

test "the Gateway stream says which replies bind their reasoning in every form, as it says which compact for its own ids" {
    // `vercel_model_policy` "every Gateway id binds its reasoning exactly when
    // its provider compacts it" keeps the two answers equal for Gateway ids.
    try std.testing.expect(agent_stream_provider.binds_reasoning_fn == &vercel_model_policy.bindsReasoningAnyForm);
    for ([_][]const u8{ "anthropic/claude-opus-5.5", "openai/gpt-6.1-sol", "google/gemini-3-flash", "anthropic/claude-sonnet-4.5", "xai/grok-4" }) |model| {
        try std.testing.expectEqual(agent_stream_provider.providerCompaction(model) != null, agent_stream_provider.bindsReasoning(model));
    }
    try std.testing.expect(agent_stream_provider.bindsReasoning("anthropic/claude-opus-5.5"));
    try std.testing.expect(!agent_stream_provider.bindsReasoning("google/gemini-3-flash"));
    // A reply a custom connection or Codex wrote names its model its own way.
    for ([_][]const u8{ "claude-opus-4-6", "claude-opus-4-6@20260115", "gpt-6.1-sol" }) |model| {
        try std.testing.expect(agent_stream_provider.bindsReasoning(model));
        try std.testing.expect(agent_stream_provider.providerCompaction(model) == null);
    }
    for ([_][]const u8{ "claude-sonnet-4-5-20250929", "gemini-4-hydrogen", "grok-4.20", "local-model" }) |model| {
        try std.testing.expect(!agent_stream_provider.bindsReasoning(model));
    }
}

test "the Gateway stream names every OpenAI and Anthropic model as theirs, whatever its version" {
    try std.testing.expect(agent_stream_provider.from_openai_or_anthropic_fn == &vercel_model_policy.fromOpenAIOrAnthropic);
    try std.testing.expect(agent_stream_provider.fromOpenAIOrAnthropic("anthropic/claude-sonnet-4.5"));
    try std.testing.expect(agent_stream_provider.fromOpenAIOrAnthropic("openai/gpt-5.4-mini"));
    try std.testing.expect(!agent_stream_provider.fromOpenAIOrAnthropic("google/gemini-3-flash"));
}

test "configured credentials cannot authorize the Gateway transport" {
    var cancelled: std.atomic.Value(bool) = .init(false);
    var delivery: agent_stream_provider_contract.DeliveryCertainty = .{};
    var evidence: agent_stream_provider_contract.AttemptEvidence = .{};
    const Ignore = struct {
        fn event(_: *anyopaque, _: agent_stream_provider_contract.Event) void {}
    };
    try std.testing.expectError(error.ConfiguredCredentialCannotAuthorizeGateway, streamAgentCompletion(null, std.testing.allocator, .{
        .credential = .{ .direct = .{ .secret_bytes = "configured-token", .source = .configured } },
        .model = "local-model",
        .retry_count = 1,
        .messages = &.{},
        .tool_choice = .auto,
        .provider_options = .{},
        .trace_ctx = .{},
        .content_capture_limit = null,
        .delivery = &delivery,
        .attempt_evidence = &evidence,
        .events = .{ .context = &cancelled, .emit_fn = Ignore.event },
        .cancel_flag = &cancelled,
    }));
}

test "agent request builder keeps default reasoning silent and emits output limit" {
    const instructions = [_]shared_types.ChatMessage{.{ .role = .system, .content = "Be concise." }};
    const messages = [_]shared_types.ChatMessage{.{ .role = .user, .content = "question" }};
    const body = try buildAgentRequest(std.testing.allocator, .{
        .model = "anthropic/claude-opus-4.8",
        .instructions = &instructions,
        .messages = &messages,
        .tool_choice = .auto,
        .provider_options = resolveGatewayProviderOptions(
            "anthropic/claude-opus-4.8",
            .auto,
            false,
        ),
        .max_output_tokens = 32_000,
    });
    defer std.testing.allocator.free(body);

    try std.testing.expect(std.mem.find(u8, body, "\"maxOutputTokens\":32000") != null);
    try std.testing.expect(std.mem.find(u8, body, "\"role\":\"system\",\"content\":\"Be concise.\"") != null);
    try std.testing.expect(std.mem.find(u8, body, "\"role\":\"user\"") != null);
    try std.testing.expect(std.mem.find(u8, body, "\"reasoning\"") == null);
    var parsed = try std.json.parseFromSlice(std.json.Value, std.testing.allocator, body, .{});
    defer parsed.deinit();
    try std.testing.expect(parsed.value.object.get("providerOptions") == null);
}

test "agent request builder sends effort updates only to a model that takes them (D106)" {
    const alloc = std.testing.allocator;
    const effort = shared_types.ReasoningEffort.literal;
    const listed = [_]shared_types.ReasoningEffort{ effort("low"), effort("high") };
    const messages = [_]shared_types.ChatMessage{
        .{ .role = .user, .content = "earlier" },
        .{ .role = .assistant, .content = "answer" },
        .{ .role = .user, .content = "question", .effort_update = effort("low") },
    };
    for ([_]struct { model: []const u8, updates: usize }{
        .{ .model = "openai/gpt-6.1-sol", .updates = 1 },
        .{ .model = "anthropic/claude-fable-5.2", .updates = 0 },
        .{ .model = "openai/gpt-5.6-luna", .updates = 0 },
    }) |case| {
        var options = resolveGatewayProviderOptions(case.model, .auto, false);
        options.effort_updates = .{ .listed = .fromSlice(&listed) };
        const body = try buildAgentRequest(alloc, .{
            .model = case.model,
            .instructions = &.{},
            .messages = &messages,
            .tool_choice = .auto,
            .provider_options = options,
        });
        defer alloc.free(body);
        try std.testing.expectEqual(case.updates, std.mem.count(u8, body, "reasoningEffortUpdate"));
    }
}

test "agent request builder sends stable cache markers in each family's syntax" {
    const alloc = std.testing.allocator;
    const instructions = [_]shared_types.ChatMessage{
        .{ .role = .system, .content = "stable base", .cache_breakpoint = true },
        .{ .role = .system, .content = "turn context" },
    };
    const messages = [_]shared_types.ChatMessage{.{ .role = .user, .content = "question" }};
    for ([_]struct { model: []const u8, anthropic: usize, openai: usize, bedrock: usize = 0 }{
        .{ .model = "anthropic/claude-sonnet-5.5", .anthropic = 1, .openai = 0 },
        .{ .model = "openai/gpt-6.1-sol", .anthropic = 0, .openai = 1 },
        .{ .model = "openai/gpt-5.6-luna", .anthropic = 0, .openai = 1 },
        .{ .model = "amazon/nova-pro", .anthropic = 0, .openai = 0, .bedrock = 1 },
        .{ .model = "amazon/nova-2-lite", .anthropic = 0, .openai = 0, .bedrock = 1 },
        .{ .model = "openai/gpt-5", .anthropic = 0, .openai = 0 },
        .{ .model = "google/gemini-3-flash", .anthropic = 0, .openai = 0 },
    }) |case| {
        var options = resolveGatewayProviderOptions(case.model, .auto, false);
        options.prompt_caching = true;
        const body = try buildAgentRequest(alloc, .{
            .model = case.model,
            .instructions = &instructions,
            .messages = &messages,
            .tool_choice = .auto,
            .provider_options = options,
        });
        defer alloc.free(body);
        try std.testing.expectEqual(case.anthropic, std.mem.count(u8, body, "\"cacheControl\""));
        try std.testing.expectEqual(case.openai, std.mem.count(u8, body, "\"promptCacheBreakpoint\""));
        try std.testing.expectEqual(case.bedrock, std.mem.count(u8, body, "\"cachePoint\""));
        // The caller's instructions are not modified.
        try std.testing.expect(instructions[0].cache_breakpoint);
    }
}

test "agent requests carry delivered rules in the tool result for every family, without cache markers (D93)" {
    const alloc = std.testing.allocator;
    var arena_state = std.heap.ArenaAllocator.init(alloc);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const instructions = [_]shared_types.ChatMessage{.{ .role = .system, .content = "stable base", .cache_breakpoint = true }};
    const calls = [_]shared_types.ToolCall{.{ .id = "call_1", .name = "read_file", .arguments_json = "{\"path\":\"sub/notes.md\"}" }};
    const messages = [_]shared_types.ChatMessage{
        .{ .role = .user, .content = "question" },
        .{ .role = .assistant, .tool_calls = &calls },
        .{ .role = .tool, .content = "notes", .tool_call_id = "call_1", .tool_name = "read_file" },
        .{ .role = .system, .content = "<scoped-rules from=\"sub/AGENTS.md\" scope=\"sub\">tabs</scoped-rules>", .context_note = true },
    };
    const sent = try agent_stream_provider_contract.carryContextNotes(arena, &messages);
    const carried = "\"value\":\"notes\\n\\n<scoped-rules from=\\\"sub/AGENTS.md\\\" scope=\\\"sub\\\">tabs</scoped-rules>\"";
    for ([_][]const u8{
        "anthropic/claude-sonnet-5.5",
        "openai/gpt-6.1-sol",
        "openai/gpt-5",
        "spacexai/grok-4.7",
        "moonshotai/kimi-k3",
        "alibaba/qwen3.8-max",
        "meta/llama-4-maverick",
        "amazon/nova-pro",
    }) |model| {
        var options = resolveGatewayProviderOptions(model, .auto, false);
        options.prompt_caching = true;
        const body = try buildAgentRequest(arena, .{
            .model = model,
            .instructions = &instructions,
            .messages = sent,
            .tool_choice = .auto,
            .provider_options = options,
        });
        // The rules end the tool result's text, and the instructions are the
        // request's only system message.
        try std.testing.expect(std.mem.find(u8, body, carried) != null);
        try std.testing.expectEqual(@as(usize, 1), std.mem.count(u8, body, "\"role\":\"system\""));
        // Only the stable instructions carry a marker, for the families fx marks.
        const markers: usize = @intFromBool(vercel_model_policy.cacheMarkers(model) != .none);
        try std.testing.expectEqual(markers, std.mem.count(u8, body, "\"cacheControl\"") + std.mem.count(u8, body, "\"promptCacheBreakpoint\"") + std.mem.count(u8, body, "\"cachePoint\""));
    }
}

test "agent requests to Qwen send the instructions as one system message" {
    const alloc = std.testing.allocator;
    var arena_state = std.heap.ArenaAllocator.init(alloc);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const instructions = [_]shared_types.ChatMessage{
        .{ .role = .system, .content = "stable base" },
        .{ .role = .system, .content = "turn context" },
    };
    const messages = [_]shared_types.ChatMessage{.{ .role = .user, .content = "question" }};
    for ([_]struct { model: []const u8, systems: usize }{
        .{ .model = "alibaba/qwen3.8-max", .systems = 1 },
        .{ .model = "zai/glm-5.3", .systems = 2 },
    }) |case| {
        const body = try buildAgentRequest(arena, .{
            .model = case.model,
            .instructions = &instructions,
            .messages = &messages,
            .tool_choice = .auto,
            .provider_options = resolveGatewayProviderOptions(case.model, .auto, false),
        });
        try std.testing.expectEqual(case.systems, std.mem.count(u8, body, "{\"role\":\"system\""));
    }
}

test "agent request builder scopes the product user agent to GLM 5.2" {
    const alloc = std.testing.allocator;
    const messages = [_]shared_types.ChatMessage{.{ .role = .user, .content = "question" }};
    const cases = [_]struct {
        model: []const u8,
        include_user_agent: bool,
    }{
        .{ .model = "zai/glm-5.2", .include_user_agent = true },
        .{ .model = "poolside/laguna-s-2.1-free", .include_user_agent = false },
    };

    for (cases) |case| {
        const body = try buildAgentRequest(alloc, .{
            .model = case.model,
            .messages = &messages,
            .tool_choice = .auto,
            .provider_options = resolveGatewayProviderOptions(case.model, .auto, false),
        });
        defer alloc.free(body);

        var parsed = try std.json.parseFromSlice(std.json.Value, alloc, body, .{});
        defer parsed.deinit();

        const headers = parsed.value.object.get("headers");
        if (!case.include_user_agent) {
            try std.testing.expect(headers == null);
            continue;
        }
        const user_agent = headers.?.object.get("user-agent") orelse
            return error.TestExpectedGatewayUserAgent;
        try std.testing.expect(user_agent == .string);
        try std.testing.expectEqualStrings(gateway_client.user_agent, user_agent.string);
    }
}

test "agent request builder overlays selected dynamic schemas" {
    const messages = [_]shared_types.ChatMessage{.{ .role = .user, .content = "question" }};
    var selected_schema = try std.json.parseFromSlice(
        std.json.Value,
        std.testing.allocator,
        "{\"type\":\"object\",\"properties\":{}}",
        .{},
    );
    defer selected_schema.deinit();
    const body = try buildAgentRequest(std.testing.allocator, .{
        .model = "anthropic/claude",
        .messages = &messages,
        .tool_choice = .auto,
        .tools = .{ .selected_dynamic = &.{.{
            .name = "mcp_fs_read",
            .description = "Read",
            .input_schema = selected_schema.value,
        }} },
        .provider_options = resolveGatewayProviderOptions(
            "anthropic/claude",
            .auto,
            false,
        ),
        .max_output_tokens = 64_000,
    });
    defer std.testing.allocator.free(body);

    try std.testing.expect(std.mem.find(u8, body, "\"name\":\"mcp_fs_read\"") != null);
    try std.testing.expect(std.mem.find(u8, body, "\"maxOutputTokens\":64000") != null);
}

test "required vision request contains only the registered vision schema" {
    const Callbacks = struct {
        fn decode(_: tool_dispatch.DispatchContext, _: []const u8) tool_dispatch.DispatchError!tool_dispatch.DecodeResult {
            return error.InvalidToolArguments;
        }

        fn call(_: tool_dispatch.DispatchContext, _: tool_dispatch.ToolInput) tool_dispatch.DispatchError!tool_dispatch.ToolResult {
            return error.InvalidToolArguments;
        }

        fn readsOnly(_: tool_dispatch.ToolInput) bool {
            return true;
        }

        fn isIrreversible(_: tool_dispatch.ToolInput) bool {
            return false;
        }
    };
    const messages = [_]shared_types.ChatMessage{.{ .role = .user, .content = "inspect image 7" }};
    const vision_tool = tool_dispatch.Tool{
        .name = "vision",
        .description = "registry-owned vision schema sentinel",
        .model_schema = .{
            .name = "vision",
            .description = "registry-owned vision schema sentinel",
        },
        .executor_kind = .vision,
        .decode = Callbacks.decode,
        .call = Callbacks.call,
        .reads_only_fn = Callbacks.readsOnly,
        .irreversible_fn = Callbacks.isIrreversible,
    };
    const registered_tools = [_]tool_dispatch.Tool{vision_tool};
    const read_file_schema = model_tool_schema.FunctionSchema{
        .name = "read_file",
        .description = "Read",
        .input_schema = .{},
    };
    var dynamic_schema = try std.json.parseFromSlice(
        std.json.Value,
        std.testing.allocator,
        "{\"type\":\"object\",\"properties\":{}}",
        .{},
    );
    defer dynamic_schema.deinit();
    const body = try buildAgentRequest(std.testing.allocator, .{
        .model = "zai/glm-5.2",
        .tools = .{
            .registry = .{ .tools = registered_tools[0..] },
            .additional_functions = &.{read_file_schema},
            .selected_dynamic = &.{.{
                .name = "mcp_fs_read",
                .description = "Read",
                .input_schema = dynamic_schema.value,
            }},
        },
        .messages = &messages,
        .tool_choice = .none,
        .vision_mode = .required,
        .provider_options = resolveGatewayProviderOptions(
            "zai/glm-5.2",
            .auto,
            false,
        ),
        .max_output_tokens = 128_000,
    });
    defer std.testing.allocator.free(body);

    try std.testing.expect(std.mem.find(u8, body, "\"toolChoice\":{\"type\":\"required\"}") != null);
    try std.testing.expect(std.mem.find(u8, body, "\"name\":\"vision\"") != null);
    try std.testing.expect(std.mem.find(u8, body, "registry-owned vision schema sentinel") != null);
    try std.testing.expect(std.mem.find(u8, body, "\"name\":\"read_file\"") == null);
    try std.testing.expect(std.mem.find(u8, body, "\"name\":\"mcp_fs_read\"") == null);
    try std.testing.expect(std.mem.find(u8, body, "\"maxOutputTokens\":128000") != null);
}

fn streamAgentCompletion(
    context: ?*anyopaque,
    alloc: Allocator,
    request: agent_stream_provider_contract.ModelRequest,
) anyerror!agent_stream_provider_contract.Result {
    // The provider runtime installs a process-long gateway connection pool as
    // the provider context; nothing else uses this context today.
    const shared_pool: ?*http_pool.HttpPool = if (context) |ctx| @ptrCast(@alignCast(ctx)) else null;
    const credential_source = request.credential.credentialSource();
    if (credential_source == .configured) return agent_stream_provider_contract.failResult(error.ConfiguredCredentialCannotAuthorizeGateway);
    if (credential_source == .chatgpt_subscription or
        credential_source == .grok_subscription or
        credential_source == .google_subscription or
        credential_source == .gemini_api_key)
    {
        return agent_stream_provider_contract.failResult(
            error.SubscriptionCredentialCannotAuthorizeGateway,
        );
    }
    const payload = request.prepared_request_body orelse
        try buildAgentRequest(alloc, request.data());
    defer if (request.prepared_request_body == null) alloc.free(payload);
    var events = request.events;
    const stream_request = gateway_client.StreamRequest{
        .api_key = request.credential.secret(),
        .team = request.credential.tenant(),
        .session_id = request.session_id,
        .agent_trace = request.agent_trace,
        .model = request.model,
        .retry_count = request.retry_count,
        .chat_url = agentChatUrl(),
        .payload = payload,
        .trace_ctx = request.trace_ctx,
        .content_capture_limit = request.content_capture_limit,
        .delivery = request.delivery,
        .admission = request.admission,
        .on_reasoning_chunk = agent_stream_provider_contract.EventSink.onReasoningChunk,
        .on_tool_input_chunk = agent_stream_provider_contract.EventSink.onToolInputChunk,
        .on_tool_input_progress = agent_stream_provider_contract.EventSink.onToolInputProgress,
        .provider_attempt_owner = switch (request.provider_attempt_owner) {
            .transport => .transport,
            .agent => .agent,
        },
        .conversation = .{ .messages = request.messages, .current_turn_messages = request.current_turn_messages },
        .shared_pool = shared_pool,
    };
    const result = (if (request.deadline) |deadline|
        gateway_client.streamGatewayCompletionBounded(
            alloc,
            stream_request,
            &events,
            agent_stream_provider_contract.EventSink.onContentChunk,
            agent_stream_provider_contract.EventSink.onToolStart,
            deadline,
            request.cancel_flag,
        )
    else
        gateway_client.streamGatewayCompletion(
            alloc,
            stream_request,
            &events,
            agent_stream_provider_contract.EventSink.onContentChunk,
            agent_stream_provider_contract.EventSink.onToolStart,
            request.cancel_flag,
        )) catch |err| {
        request.attempt_evidence.network_failure = gateway_client.networkFailureEvidence(
            err,
            request.delivery.load(),
        );
        return err;
    };
    const diagnostics = if (result.status == .ok)
        vercel_failure_diagnostics.FailureDiagnostics{}
    else
        vercel_failure_diagnostics.collect(alloc, payload, result.err_body);
    if (result.status != .ok) return .{
        .failed = .{
            .kind = gatewayFailureKind(alloc, result.status, result.err_body),
            .http_status = result.status,
            // The body can echo the credential it refused, and it reaches the
            // screen and the trace.
            .detail = if (result.err_body) |body| try chat_completions_protocol.redactOwnedErrorBody(alloc, body, request.credential.secret() orelse "") else null,
            .diagnostics = .{
                .schema = diagnostics.schema,
                .request_shape = diagnostics.request_shape,
            },
            .retry_after_seconds = result.retry_after_seconds,
            .ownership = .owned,
        },
    };
    return .{ .completed = .{
        .completion = result.completion,
        .ownership = .owned,
    } };
}

/// Gateway reports the last provider it tried, so a provider's size rejection
/// can arrive as a 400 from a later fallback. Classify it as too large. A 429
/// whose body names a used-up quota is not a rate limit a wait outlives.
fn gatewayFailureKind(alloc: Allocator, status: std.http.Status, err_body: ?[]const u8) agent_stream_provider_contract.FailureKind {
    const kind = gateway_client.httpFailureKind(alloc, agent_stream_provider_contract.FailureKind.fromHttpStatus(status), err_body);
    if (kind != .invalid_request) return kind;
    const body = err_body orelse return kind;
    return if (vercel_failure_diagnostics.providerRejectedRequestSize(alloc, body)) .request_too_large else kind;
}

test "Gateway 400 with a provider 413 attempt is a size failure" {
    const alloc = std.testing.allocator;
    const fallback_body = "{\"providerMetadata\":{\"gateway\":{\"routing\":{\"modelAttempts\":[{\"providerAttempts\":[{\"statusCode\":413},{\"statusCode\":400}]}]}}}}";
    try std.testing.expectEqual(agent_stream_provider_contract.FailureKind.request_too_large, gatewayFailureKind(alloc, .bad_request, fallback_body));
    try std.testing.expectEqual(agent_stream_provider_contract.FailureKind.invalid_request, gatewayFailureKind(alloc, .bad_request, "AI_APICallError: Bad Request"));
    try std.testing.expectEqual(agent_stream_provider_contract.FailureKind.invalid_request, gatewayFailureKind(alloc, .bad_request, null));
    try std.testing.expectEqual(agent_stream_provider_contract.FailureKind.request_too_large, gatewayFailureKind(alloc, .payload_too_large, null));
    try std.testing.expectEqual(agent_stream_provider_contract.FailureKind.rate_limited, gatewayFailureKind(alloc, .too_many_requests, fallback_body));
}

test "Gateway 429 naming a used-up quota is not a rate limit" {
    const alloc = std.testing.allocator;
    const quota_body = "{\"error\":{\"message\":\"You exceeded your current quota\",\"type\":\"insufficient_quota\",\"code\":\"insufficient_quota\"}}";
    try std.testing.expectEqual(agent_stream_provider_contract.FailureKind.quota_exhausted, gatewayFailureKind(alloc, .too_many_requests, quota_body));
    try std.testing.expectEqual(agent_stream_provider_contract.FailureKind.rate_limited, gatewayFailureKind(alloc, .too_many_requests, "{\"error\":{\"code\":\"rate_limit_exceeded\"}}"));
    try std.testing.expectEqual(agent_stream_provider_contract.FailureKind.rate_limited, gatewayFailureKind(alloc, .too_many_requests, null));
    // Only a 429 changes kind.
    try std.testing.expectEqual(agent_stream_provider_contract.FailureKind.forbidden, gatewayFailureKind(alloc, .forbidden, quota_body));
}

fn executeOAuthRequest(
    _: ?*anyopaque,
    alloc: Allocator,
    request: oauth_transport.Request,
) !oauth_transport.Response {
    var local_cancel = std.atomic.Value(bool).init(false);
    const cancel_flag = request.cancel_flag orelse &local_cancel;
    const deadline = request.deadline orelse std.Io.Clock.Timestamp.fromNow(io_mod.getIo(), .{
        .clock = .awake,
        .raw = .fromMilliseconds(oauth_request_timeout_ms),
    });
    var operation = OAuthHttpOperation{
        .alloc = alloc,
        .request = request,
    };
    if (request.send_gate) |gate| return gateway_client.runBoundedSendGatedOperation(
        oauth_transport.Response,
        alloc,
        gate,
        deadline,
        &operation,
    );
    return gateway_client.runBoundedHttpOperation(
        oauth_transport.Response,
        alloc,
        cancel_flag,
        deadline,
        &operation,
    );
}

const OAuthHttpOperation = struct {
    alloc: Allocator,
    request: oauth_transport.Request,

    pub fn run(self: *@This()) !oauth_transport.Response {
        const max_bytes = self.request.max_response_bytes orelse oauth_response_max_bytes;
        const response_buffer = try self.alloc.alloc(u8, max_bytes + 1);
        defer secret.zeroAndFree(self.alloc, response_buffer);
        var response_writer = std.Io.Writer.fixed(response_buffer);

        var extra_headers_buf: [1]std.http.Header = undefined;
        const extra_headers: []const std.http.Header = if (self.request.dpop) |proof| blk: {
            extra_headers_buf[0] = .{ .name = "DPoP", .value = proof };
            break :blk extra_headers_buf[0..1];
        } else &.{};

        var result = gateway_client.fetchOnOpenJobWithResponseHeaders(self.alloc, self.request.send_gate, .{
            .location = .{ .url = self.request.url },
            .method = switch (self.request.method) {
                .get => .GET,
                .post_form, .post_json => .POST,
            },
            .payload = self.request.payload,
            .headers = .{
                .content_type = switch (self.request.method) {
                    .get => .default,
                    .post_form => .{ .override = "application/x-www-form-urlencoded" },
                    .post_json => .{ .override = "application/json" },
                },
                .user_agent = .{ .override = gateway_client.user_agent },
                .accept_encoding = .omit,
                .authorization = if (self.request.authorization) |value|
                    .{ .override = value }
                else
                    .default,
            },
            .extra_headers = extra_headers,
            .redirect_behavior = .unhandled,
            .response_writer = &response_writer,
        }) catch |err| switch (err) {
            error.WriteFailed => return error.OAuthResponseTooLarge,
            else => return err,
        };
        errdefer result.deinit(self.alloc);
        const body = response_writer.buffered();
        if (body.len > max_bytes) return error.OAuthResponseTooLarge;

        const body_copy = try self.alloc.dupe(u8, body);
        const dpop_nonce = result.dpop_nonce;
        result.dpop_nonce = null;
        const date_header = result.date_header;
        result.date_header = null;

        return .{
            .disposition = if (result.status == .ok) .accepted else .rejected,
            .body = body_copy,
            .status = @backingInt(result.status),
            .dpop_nonce = dpop_nonce,
            .date_header = date_header,
        };
    }
};

test "oauth transport user agent uses the product version" {
    try std.testing.expect(std.mem.startsWith(u8, gateway_client.user_agent, "fx/"));
    try std.testing.expect(gateway_client.user_agent.len > "fx/".len);
    try std.testing.expect(std.mem.find(u8, gateway_client.user_agent, "zig") == null);
    try std.testing.expect(std.mem.find(u8, gateway_client.user_agent, "std.http") == null);
}

fn validateApiKey(
    _: ?*anyopaque,
    alloc: Allocator,
    api_key: []const u8,
) api_key_validator_contract.Result {
    var result = gateway_client.fetchGatewayGetResult(alloc, api_key, models_path) catch |err| {
        debug_trace.logf("auth", "api key validation failed err={s}", .{@errorName(err)});
        return .unavailable;
    };
    defer result.deinit(alloc);
    return apiKeyValidationForStatus(result.status);
}

fn apiKeyValidationForStatus(status: std.http.Status) api_key_validator_contract.Result {
    return switch (status) {
        .ok => .accepted,
        .unauthorized, .forbidden => .refused,
        else => .unavailable,
    };
}

test "API key validator preserves Gateway status mapping" {
    try std.testing.expectEqual(api_key_validator_contract.Result.accepted, apiKeyValidationForStatus(.ok));
    try std.testing.expectEqual(api_key_validator_contract.Result.refused, apiKeyValidationForStatus(.unauthorized));
    try std.testing.expectEqual(api_key_validator_contract.Result.refused, apiKeyValidationForStatus(.forbidden));
    try std.testing.expectEqual(api_key_validator_contract.Result.unavailable, apiKeyValidationForStatus(.internal_server_error));
}

pub fn chatUrl(fallback: []const u8) []const u8 {
    return resolveChatUrl(fallback, io_mod.getenv(chat_url_env));
}

pub fn defaultChatUrl() []const u8 {
    return chatUrl(default_chat_url);
}

fn resolveChatUrlForProvider(_: ?*anyopaque, fallback: []const u8) []const u8 {
    return chatUrl(fallback);
}

fn fetchCliModelCatalog(
    _: ?*anyopaque,
    alloc: Allocator,
    input: gateway_provider.CliModelCatalogInput,
) gateway_provider.CliModelCatalogResult {
    const result = model_catalog.fetchWithPublicFallback(model_catalog_provider, alloc, .{
        .access = input.access,
        .endpoint = input.endpoint,
        .cancel_flag = input.cancel_flag,
        .view = .full,
    });
    return switch (result) {
        .loaded => |loaded| project: {
            var catalog = loaded.catalog;
            const ids = model_catalog.projectModelIds(alloc, catalog.items) catch {
                freeModelCatalog(alloc, &catalog);
                break :project .{ .failure = .{
                    .access = loaded.provenance.access,
                    .anonymous_fallback_used = loaded.provenance.anonymous_fallback_used,
                    .failure = .{ .category = .resource_exhausted },
                } };
            };
            break :project .{ .loaded = .{
                .ids = ids,
                .entries = catalog,
                .provenance = loaded.provenance,
            } };
        },
        .failed => |failed| .{ .failure = failed },
    };
}

pub fn resolveChatUrl(fallback: []const u8, override: ?[]const u8) []const u8 {
    const candidate = override orelse return fallback;
    // The chat URL carries the bearer token and full request payload; only a
    // loopback HTTP override is trusted for local testing.
    if (!gateway_client.isLoopbackHttpUrl(candidate)) return fallback;
    return candidate;
}

test "built-in gateway defaults preserve active provider policy" {
    try std.testing.expectEqualStrings("google/gemini-4-neon", default_model);
    try std.testing.expectEqualStrings("https://ai-gateway.vercel.sh/v4/ai/language-model", default_chat_url);
    try std.testing.expectEqualStrings("/coding-agent/v1/models", models_path);
    try std.testing.expectEqual(@as(usize, 3), retry_count);
    try std.testing.expectEqualStrings("FX_GATEWAY_CHAT_URL", chat_url_env);
}

test "built-in model catalog owns default and loopback target resolution" {
    const default_url = try modelCatalogUrl(std.testing.allocator, models_path, null);
    defer std.testing.allocator.free(default_url);
    try std.testing.expectEqualStrings("https://ai-gateway.vercel.sh/coding-agent/v1/models", default_url);

    const loopback_url = try modelCatalogUrl(std.testing.allocator, models_path, "http://127.0.0.1:43123");
    defer std.testing.allocator.free(loopback_url);
    try std.testing.expectEqualStrings("http://127.0.0.1:43123/coding-agent/v1/models", loopback_url);

    const rejected_url = try modelCatalogUrl(std.testing.allocator, models_path, "https://gateway.example");
    defer std.testing.allocator.free(rejected_url);
    try std.testing.expectEqualStrings("https://ai-gateway.vercel.sh/coding-agent/v1/models", rejected_url);
}

test "built-in gateway chat url honors loopback override before fallback" {
    try std.testing.expectEqualStrings(
        "http://127.0.0.1:43123/chat",
        resolveChatUrl("https://fallback.test/chat", "http://127.0.0.1:43123/chat"),
    );
    try std.testing.expectEqualStrings(
        "https://fallback.test/chat",
        resolveChatUrl("https://fallback.test/chat", null),
    );
}

test "built-in gateway chat url ignores untrusted overrides and falls back" {
    const fallback = "https://ai-gateway.vercel.sh/v4/ai/language-model";
    for ([_][]const u8{
        "https://evil.example/chat",
        "http://evil.example/chat",
        "http://127.0.0.1:8080@evil.example/chat",
        "ftp://evil.example/chat",
        "not a url",
        "",
    }) |bad| {
        try std.testing.expectEqualStrings(fallback, resolveChatUrl(fallback, bad));
    }
}

test "built-in CLI catalog provider preserves cancellation detail" {
    var cancel_flag = std.atomic.Value(bool).init(true);
    const result = cli_model_catalog_provider.fetch(std.testing.allocator, .{
        .endpoint = models_path,
        .cancel_flag = &cancel_flag,
    });
    switch (result) {
        .failure => |failure| try std.testing.expectEqual(
            model_catalog.FailureCategory.cancellation,
            failure.failure.category,
        ),
        .loaded => |loaded| {
            var ids = loaded.ids;
            collections.freeStringList(std.testing.allocator, &ids);
            return error.TestExpectedEqual;
        },
    }
}

pub fn fetchModelIds(alloc: std.mem.Allocator, access: credentials.CatalogAccess, path: []const u8) !std.ArrayList([]u8) {
    return fetchModelIdsForView(alloc, access, path, null, .full);
}

pub fn fetchModelIdsCancellable(
    alloc: std.mem.Allocator,
    access: credentials.CatalogAccess,
    path: []const u8,
    cancel_flag: *std.atomic.Value(bool),
) !std.ArrayList([]u8) {
    return fetchModelIdsForView(alloc, access, path, cancel_flag, .full);
}

pub const model_catalog_provider = model_catalog.Provider{
    .fetch_fn = fetchCatalogForProvider,
    // An active session refetches a stale catalog so newly released models
    // appear without a restart. Only user activity starts the refetch.
    .refresh_interval_ms = 5 * std.time.ms_per_min,
    .reports_connection = true,
};

pub const ModelCatalogEntry = model_catalog.ModelCatalogEntry;
pub const freeModelCatalog = model_catalog.freeModelCatalog;

fn parseSortedModelIds(alloc: std.mem.Allocator, json_text: []const u8) !std.ArrayList([]u8) {
    return parseModelIdsForView(alloc, json_text, .full);
}

const ModelCatalogView = model_catalog.View;

fn fetchCatalogForProvider(
    _: ?*anyopaque,
    alloc: std.mem.Allocator,
    input: model_catalog.FetchInput,
) std.mem.Allocator.Error!model_catalog.ProviderResult {
    const response = fetchModelCatalogResponse(
        alloc,
        input.access,
        input.endpoint,
        input.cancel_flag,
        input.connected,
    ) catch |err| {
        if (err == error.OutOfMemory) return error.OutOfMemory;
        return .{ .failure = catalogRequestFailure(err) };
    };
    const json_text = switch (response) {
        .success => |body| body,
        .http_status => |status| return .{
            .failure = model_catalog.failureForHttpStatus(status),
        },
    };
    defer alloc.free(json_text);

    const catalog = parseModelCatalogForView(alloc, json_text, input.view) catch |err| {
        if (err == error.OutOfMemory) return error.OutOfMemory;
        return .{ .failure = .{ .category = .malformed_response, .http_status = .ok } };
    };
    return .{ .catalog = catalog };
}

fn fetchModelIdsForView(
    alloc: std.mem.Allocator,
    access: credentials.CatalogAccess,
    path: []const u8,
    cancel_flag: ?*std.atomic.Value(bool),
    view: ModelCatalogView,
) !std.ArrayList([]u8) {
    var catalog = try fetchModelCatalogForView(alloc, access, path, cancel_flag, view);
    defer freeModelCatalog(alloc, &catalog);

    return model_catalog.projectModelIds(alloc, catalog.items);
}

fn fetchModelCatalogForView(
    alloc: std.mem.Allocator,
    access: credentials.CatalogAccess,
    path: []const u8,
    cancel_flag: ?*std.atomic.Value(bool),
    view: ModelCatalogView,
) !std.ArrayList(ModelCatalogEntry) {
    const response = try fetchModelCatalogResponse(alloc, access, path, cancel_flag, null);
    const json_text = switch (response) {
        .success => |body| body,
        .http_status => |status| return model_catalog.failureForHttpStatus(status).asError(),
    };
    defer alloc.free(json_text);

    return parseModelCatalogForView(alloc, json_text, view);
}

fn fetchModelCatalogResponse(
    alloc: std.mem.Allocator,
    access: credentials.CatalogAccess,
    path: []const u8,
    cancel_flag: ?*std.atomic.Value(bool),
    connected: ?*std.atomic.Value(bool),
) !gateway_client.GatewayJsonResult {
    if (cancel_flag) |flag| {
        if (flag.load(.seq_cst)) return error.Cancelled;
    }
    if (access == .authenticated and
        !model_provider.authorizesCredential(.gateway, access.credentialSource()))
    {
        return .{ .http_status = .unauthorized };
    }

    const team_path = try modelCatalogTeamPath(alloc, path, access);
    defer if (team_path) |owned| alloc.free(owned);

    const model_catalog_url = try modelCatalogUrl(
        alloc,
        team_path orelse path,
        io_mod.getenv(gateway_base_url.env_name),
    );
    defer alloc.free(model_catalog_url);

    const api_key = access.authorizationCredential();
    const gateway_team = modelCatalogHeaderTeam(access);
    // One-shot fetches pass no flag but still get the size cap and deadline.
    var never_cancelled = std.atomic.Value(bool).init(false);
    return gateway_client.fetchGatewayJsonCancellable(
        alloc,
        api_key,
        gateway_team,
        model_catalog_url,
        cancel_flag orelse &never_cancelled,
        connected,
    );
}

/// The catalog follows the same team contract as `/v1/credits`: it rejects an
/// fx login unless the request names the team in a `teamId` query value, and
/// the `x-vercel-ai-gateway-team` header does not satisfy it. Other
/// credentials carry their team in that header. Every catalog transport builds
/// its request from this function and `modelCatalogHeaderTeam` so they agree.
/// Returns a caller-owned path, or null when `path` is used unchanged.
pub fn modelCatalogTeamPath(
    alloc: Allocator,
    path: []const u8,
    access: credentials.CatalogAccess,
) Allocator.Error!?[]u8 {
    if (access.credentialSource() != .fx_login) return null;
    const team = access.teamContext() orelse return null;
    if (!shared_types.validGatewayTeam(team)) return null;
    return try alloc.print("{s}?teamId={s}", .{ path, team });
}

/// Returns the `x-vercel-ai-gateway-team` value for a catalog request, borrowed
/// from `access`, or null for an fx login, whose team travels in the query.
pub fn modelCatalogHeaderTeam(access: credentials.CatalogAccess) ?[]const u8 {
    if (access.credentialSource() == .fx_login) return null;
    return access.teamContext();
}

test "model catalog names an fx login team in the query and other teams in the header" {
    const alloc = std.testing.allocator;
    const cases = [_]struct {
        access: credentials.CatalogAccess,
        path: ?[]const u8,
        header: ?[]const u8,
    }{
        .{ .access = credentials.catalogAccessForCredential(.fx_login, "login-token", "team_123"), .path = models_path ++ "?teamId=team_123", .header = null },
        .{ .access = credentials.catalogAccessForCredential(.fx_login, "login-token", "team a/../b"), .path = null, .header = null },
        .{ .access = credentials.catalogAccessForCredential(.fx_login, "login-token", null), .path = null, .header = null },
        .{ .access = credentials.catalogAccessForCredential(.ai_gateway_api_key, "api-key", "team_123"), .path = null, .header = "team_123" },
        .{ .access = credentials.catalogAccessForCredential(.ai_gateway_api_key, "api-key", null), .path = null, .header = null },
    };
    for (cases) |case| {
        const path = try modelCatalogTeamPath(alloc, models_path, case.access);
        defer if (path) |owned| alloc.free(owned);
        if (case.path) |want| {
            try std.testing.expectEqualStrings(want, path orelse return error.TestExpectedTeamPath);
        } else {
            try std.testing.expect(path == null);
        }
        if (case.header) |want| {
            try std.testing.expectEqualStrings(want, modelCatalogHeaderTeam(case.access) orelse return error.TestExpectedHeaderTeam);
        } else {
            try std.testing.expect(modelCatalogHeaderTeam(case.access) == null);
        }
    }
}

fn catalogRequestFailure(err: anyerror) model_catalog.Failure {
    if (err == error.OutOfMemory) return .{ .category = .resource_exhausted };
    // The size cap is the gateway's own limit, so catalog_fetch_failure.classify does not sort it.
    if (err == error.GatewayJsonResponseTooLarge) return .{ .category = .malformed_response };
    const sorted = catalog_fetch_failure.classify(err);
    // The gateway keeps its own transport policy below, so a refused connection stays not retryable.
    if (sorted.category != .transport) return sorted;
    return .{
        .category = .transport,
        // A request that hit the fetch deadline is worth retrying.
        .retryable = err == error.Timeout or gateway_client.isRetryableGatewayError(err),
    };
}

test "catalog request failures preserve transport and cancellation facts" {
    const network = catalogRequestFailure(error.ConnectionResetByPeer);
    try std.testing.expectEqual(model_catalog.FailureCategory.transport, network.category);
    try std.testing.expect(network.http_status == null);
    try std.testing.expect(network.retryable);

    const timed_out = catalogRequestFailure(error.Timeout);
    try std.testing.expectEqual(model_catalog.FailureCategory.transport, timed_out.category);
    try std.testing.expect(timed_out.retryable);

    const cancelled = catalogRequestFailure(error.Cancelled);
    try std.testing.expectEqual(model_catalog.FailureCategory.cancellation, cancelled.category);
    try std.testing.expect(!cancelled.retryable);

    const malformed = catalogRequestFailure(error.HttpHeadersInvalid);
    try std.testing.expectEqual(model_catalog.FailureCategory.malformed_response, malformed.category);

    const oversized = catalogRequestFailure(error.GatewayJsonResponseTooLarge);
    try std.testing.expectEqual(model_catalog.FailureCategory.malformed_response, oversized.category);
}

const loaded_catalog_json = "{\"data\":[{\"id\":\"fx/test-model\",\"type\":\"language\"}]}";

/// Serves `answer` once, then fetches the AI Gateway catalog through the provider the product uses.
fn fetchCatalogFromLoopbackAnswer(alloc: std.mem.Allocator, answer: []const u8) !model_catalog.ProviderResult {
    var server = try raw_answer_testing.AnswerServer.start(alloc, answer);
    const models_url = try server.url(alloc, models_path);
    defer alloc.free(models_url);
    const env = try raw_answer_testing.Env.install(alloc, &.{.{ e2e_gateway_models_url_env, models_url }});
    defer env.deinit();
    const result = try model_catalog_provider.fetch(alloc, .{
        .access = .{ .public_only = .no_credential },
        .endpoint = models_path,
    });
    try server.finish();
    return result;
}

fn expectCatalogFailure(result: model_catalog.ProviderResult, category: model_catalog.FailureCategory, retryable: bool) !void {
    switch (result) {
        .failure => |failure| {
            try std.testing.expectEqual(category, failure.category);
            try std.testing.expectEqual(retryable, failure.retryable);
        },
        .catalog => return error.TestExpectedCatalogFailure,
    }
}

fn gzipForTest(alloc: std.mem.Allocator, plain: []const u8) ![]u8 {
    var compressed = try std.Io.Writer.Allocating.initCapacity(alloc, 64);
    defer compressed.deinit();
    var flate_scratch: [std.compress.flate.max_window_len]u8 = undefined;
    var compressor = try std.compress.flate.Compress.init(&compressed.writer, &flate_scratch, .gzip, .fastest);
    try compressor.writer.writeAll(plain);
    try compressor.finish();
    return alloc.dupe(u8, compressed.written());
}

fn closedLoopbackPort() !u16 {
    const zio = io_mod.getIo();
    const address: std.Io.net.IpAddress = .{ .ip4 = std.Io.net.Ip4Address.loopback(0) };
    var server = try std.Io.net.IpAddress.listen(&address, zio, .{ .reuse_address = true });
    defer server.deinit(zio);
    return server.socket.address.getPort();
}

test "AI Gateway catalog marks a 200 body cut inside its Content-Length malformed and retryable" {
    const alloc = std.testing.allocator;
    var result = try fetchCatalogFromLoopbackAnswer(alloc, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 4096\r\nConnection: close\r\n\r\n{\"data\":[]}");
    defer if (result == .catalog) freeModelCatalog(alloc, &result.catalog);
    try expectCatalogFailure(result, .malformed_response, true);
}

test "AI Gateway catalog marks a chunked body cut inside a chunk malformed and retryable" {
    const alloc = std.testing.allocator;
    var result = try fetchCatalogFromLoopbackAnswer(alloc, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nb\r\n{\"data\":[");
    defer if (result == .catalog) freeModelCatalog(alloc, &result.catalog);
    try expectCatalogFailure(result, .malformed_response, true);
}

test "AI Gateway catalog marks an answer cut inside its head malformed and retryable" {
    const alloc = std.testing.allocator;
    var result = try fetchCatalogFromLoopbackAnswer(alloc, "HTTP/1.1 200 OK\r\nContent-Ty");
    defer if (result == .catalog) freeModelCatalog(alloc, &result.catalog);
    try expectCatalogFailure(result, .malformed_response, true);
}

test "AI Gateway catalog marks a body marked gzip that is not gzip malformed and not retryable" {
    const alloc = std.testing.allocator;
    var result = try fetchCatalogFromLoopbackAnswer(alloc, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"data\":[]}");
    defer if (result == .catalog) freeModelCatalog(alloc, &result.catalog);
    try expectCatalogFailure(result, .malformed_response, false);
}

test "AI Gateway catalog marks a gzip body cut early malformed and retryable" {
    const alloc = std.testing.allocator;
    const gzip_body = try gzipForTest(alloc, loaded_catalog_json);
    defer alloc.free(gzip_body);
    const cut_body = gzip_body[0 .. gzip_body.len / 2];
    const answer = try alloc.print(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: {d}\r\nConnection: close\r\n\r\n{s}",
        .{ cut_body.len, cut_body },
    );
    defer alloc.free(answer);
    var result = try fetchCatalogFromLoopbackAnswer(alloc, answer);
    defer if (result == .catalog) freeModelCatalog(alloc, &result.catalog);
    try expectCatalogFailure(result, .malformed_response, true);
}

test "AI Gateway catalog loads a complete chunked answer whose Content-Length is wrong" {
    const alloc = std.testing.allocator;
    const answer = try alloc.print(
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nContent-Length: 4096\r\nConnection: close\r\n\r\n{x}\r\n{s}\r\n0\r\n\r\n",
        .{ loaded_catalog_json.len, loaded_catalog_json },
    );
    defer alloc.free(answer);
    var result = try fetchCatalogFromLoopbackAnswer(alloc, answer);
    defer if (result == .catalog) freeModelCatalog(alloc, &result.catalog);
    switch (result) {
        .catalog => |catalog| try std.testing.expectEqual(@as(usize, 1), catalog.items.len),
        .failure => return error.TestExpectedCatalog,
    }
}

test "AI Gateway catalog keeps a refused connection transport and not retryable" {
    const alloc = std.testing.allocator;
    const port = try closedLoopbackPort();
    const models_url = try alloc.print("http://127.0.0.1:{d}{s}", .{ port, models_path });
    defer alloc.free(models_url);
    const env = try raw_answer_testing.Env.install(alloc, &.{.{ e2e_gateway_models_url_env, models_url }});
    defer env.deinit();
    var result = try model_catalog_provider.fetch(alloc, .{
        .access = .{ .public_only = .no_credential },
        .endpoint = models_path,
    });
    defer if (result == .catalog) freeModelCatalog(alloc, &result.catalog);
    try expectCatalogFailure(result, .transport, false);
}

fn modelCatalogUrl(alloc: Allocator, path: []const u8, base_url_override: ?[]const u8) ![]u8 {
    const base_url = switch (gateway_base_url.decide(base_url_override)) {
        .accepted => |url| url,
        .unset => default_model_catalog_base_url,
        .refused => |refusal| blk: {
            debug_trace.logf("gateway", "ignoring {s}: {s}", .{ gateway_base_url.env_name, @tagName(refusal) });
            break :blk default_model_catalog_base_url;
        },
    };

    return alloc.print("{s}{s}", .{ base_url, path });
}

fn installLoopbackModelsEnv(alloc: std.mem.Allocator, port: u16) !*raw_answer_testing.Env {
    const models_url = try alloc.print(
        "http://127.0.0.1:{d}/v1/models",
        .{port},
    );
    defer alloc.free(models_url);
    return raw_answer_testing.Env.install(alloc, &.{.{ e2e_gateway_models_url_env, models_url }});
}

test "Gateway catalog provider rejects subscription credentials before HTTP" {
    const alloc = std.testing.allocator;
    for ([_]credentials.Source{ .chatgpt_subscription, .grok_subscription }) |source| {
        var fixture = try gateway_client.TestModelCatalogFixture.init();
        defer fixture.deinit();
        try fixture.start();
        try std.testing.expect(fixture.waitForAcceptStart(5000));
        const env = try installLoopbackModelsEnv(alloc, fixture.port());
        defer env.deinit();

        var result = try model_catalog_provider.fetch(alloc, .{
            .access = credentials.catalogAccessForCredentialAndAccount(source, "subscription-token", null, "account"),
            .endpoint = models_path,
        });
        defer if (result == .catalog) freeModelCatalog(alloc, &result.catalog);
        try std.testing.expect(fixture.capturedHeaderValue("authorization") == null);
        switch (result) {
            .failure => |failure| {
                try std.testing.expectEqual(model_catalog.FailureCategory.authentication, failure.category);
                try std.testing.expectEqual(std.http.Status.unauthorized, failure.http_status.?);
            },
            .catalog => return error.TestUnexpectedResult,
        }
    }
}

test "Gateway catalog ID wrappers reject subscription credentials before HTTP" {
    const alloc = std.testing.allocator;
    for ([_]credentials.Source{ .chatgpt_subscription, .grok_subscription }) |source| {
        var fixture = try gateway_client.TestModelCatalogFixture.init();
        defer fixture.deinit();
        try fixture.start();
        try std.testing.expect(fixture.waitForAcceptStart(5000));
        const env = try installLoopbackModelsEnv(alloc, fixture.port());
        defer env.deinit();

        var cancel_flag = std.atomic.Value(bool).init(false);
        var ids = fetchModelIdsCancellable(
            alloc,
            credentials.catalogAccessForCredentialAndAccount(source, "subscription-token", null, "account"),
            models_path,
            &cancel_flag,
        ) catch |err| {
            try std.testing.expectEqual(error.AuthenticationRejected, err);
            try std.testing.expect(fixture.capturedHeaderValue("authorization") == null);
            continue;
        };
        defer collections.freeStringList(alloc, &ids);
        try std.testing.expect(fixture.capturedHeaderValue("authorization") == null);
        return error.TestUnexpectedResult;
    }
}

test "Gateway catalog permits public-only and host-managed access without authentication headers" {
    const alloc = std.testing.allocator;
    for ([_]credentials.CatalogAccess{
        .{ .public_only = .no_credential },
        .{ .public_only = .chatgpt_subscription },
        .{ .public_only = .grok_subscription },
        .host_managed,
    }) |access| {
        var fixture = try gateway_client.TestModelCatalogFixture.init();
        defer fixture.deinit();
        try fixture.start();
        try std.testing.expect(fixture.waitForAcceptStart(5000));
        const env = try installLoopbackModelsEnv(alloc, fixture.port());
        defer env.deinit();

        var ids = try fetchModelIds(alloc, access, models_path);
        defer collections.freeStringList(alloc, &ids);
        try std.testing.expect(ids.items.len > 0);
        try std.testing.expect(fixture.capturedHeaderValue("authorization") == null);
        if (fixture.failure()) |err| return err;
    }
}

test "model catalog GET includes selected team header" {
    var fixture = try gateway_client.TestModelCatalogFixture.init();
    defer fixture.deinit();
    try fixture.start();
    try std.testing.expect(fixture.waitForAcceptStart(5000));

    const env = try installLoopbackModelsEnv(std.testing.allocator, fixture.port());
    defer env.deinit();

    var ids = try fetchModelIds(std.testing.allocator, credentials.catalogAccessForCredential(.ai_gateway_api_key, "test-key", "team_123"), models_path);
    defer collections.freeStringList(std.testing.allocator, &ids);

    try std.testing.expectEqualStrings("Bearer test-key", fixture.capturedHeaderValue("authorization").?);
    try std.testing.expectEqualStrings("team_123", fixture.capturedHeaderValue(gateway_client.vercel_ai_gateway_team_header).?);
    if (fixture.failure()) |err| return err;
}

test "cancellable model catalog GET includes selected team header" {
    var fixture = try gateway_client.TestModelCatalogFixture.init();
    defer fixture.deinit();
    try fixture.start();
    try std.testing.expect(fixture.waitForAcceptStart(5000));

    const env = try installLoopbackModelsEnv(std.testing.allocator, fixture.port());
    defer env.deinit();

    var cancel_flag = std.atomic.Value(bool).init(false);
    var ids = try fetchModelIdsCancellable(
        std.testing.allocator,
        credentials.catalogAccessForCredential(.ai_gateway_api_key, "test-key", "team_123"),
        models_path,
        &cancel_flag,
    );
    defer collections.freeStringList(std.testing.allocator, &ids);

    try std.testing.expectEqualStrings("Bearer test-key", fixture.capturedHeaderValue("authorization").?);
    try std.testing.expectEqualStrings("team_123", fixture.capturedHeaderValue(gateway_client.vercel_ai_gateway_team_header).?);
    if (fixture.failure()) |err| return err;
}

fn expectModelCatalogTeamHeaderOmitted(gateway_team: ?[]const u8) !void {
    var fixture = try gateway_client.TestModelCatalogFixture.init();
    defer fixture.deinit();
    try fixture.start();
    try std.testing.expect(fixture.waitForAcceptStart(5000));

    const env = try installLoopbackModelsEnv(std.testing.allocator, fixture.port());
    defer env.deinit();

    var ids = try fetchModelIds(std.testing.allocator, credentials.catalogAccessForCredential(.ai_gateway_api_key, "test-key", gateway_team), models_path);
    defer collections.freeStringList(std.testing.allocator, &ids);

    try std.testing.expectEqualStrings("Bearer test-key", fixture.capturedHeaderValue("authorization").?);
    try std.testing.expect(fixture.capturedHeaderValue(gateway_client.vercel_ai_gateway_team_header) == null);
    if (fixture.failure()) |err| return err;
}

test "model catalog GET omits team header for null and empty team" {
    try expectModelCatalogTeamHeaderOmitted(null);
    try expectModelCatalogTeamHeaderOmitted("");
}

test "model catalog GET sends fx user agent without attribution headers" {
    var fixture = try gateway_client.TestModelCatalogFixture.init();
    defer fixture.deinit();
    try fixture.start();
    try std.testing.expect(fixture.waitForAcceptStart(5000));

    const env = try installLoopbackModelsEnv(std.testing.allocator, fixture.port());
    defer env.deinit();

    var ids = try fetchModelIds(std.testing.allocator, credentials.catalogAccessForCredential(.ai_gateway_api_key, "test-key", null), models_path);
    defer collections.freeStringList(std.testing.allocator, &ids);

    try std.testing.expectEqualStrings(gateway_client.user_agent, fixture.capturedHeaderValue("user-agent").?);
    try std.testing.expect(std.mem.find(u8, fixture.capturedHeaderValue("user-agent").?, "zig") == null);
    // Attribution headers stay on model generation requests only.
    try std.testing.expect(fixture.capturedHeaderValue("http-referer") == null);
    try std.testing.expect(fixture.capturedHeaderValue("x-title") == null);
    if (fixture.failure()) |err| return err;
}

fn parseModelIdsForView(
    alloc: std.mem.Allocator,
    json_text: []const u8,
    view: ModelCatalogView,
) !std.ArrayList([]u8) {
    var catalog = try parseModelCatalogForView(alloc, json_text, view);
    defer freeModelCatalog(alloc, &catalog);

    return model_catalog.projectModelIds(alloc, catalog.items);
}

pub fn parseModelCatalogForView(
    alloc: std.mem.Allocator,
    json_text: []const u8,
    view: ModelCatalogView,
) !std.ArrayList(ModelCatalogEntry) {
    var catalog = try parseSortedModelCatalog(alloc, json_text);
    switch (view) {
        .full => return catalog,
        .picker => {
            defer freeModelCatalog(alloc, &catalog);
            return model_catalog.projectPickerModelCatalog(alloc, catalog.items);
        },
    }
}

fn parseSortedModelCatalog(alloc: std.mem.Allocator, json_text: []const u8) !std.ArrayList(ModelCatalogEntry) {
    var candidates: std.ArrayList(ModelCatalogEntry) = .empty;
    errdefer freeModelCatalog(alloc, &candidates);

    var parsed = try std.json.parseFromSlice(std.json.Value, alloc, json_text, .{});
    defer parsed.deinit();

    if (parsed.value != .object) return error.MalformedResponse;
    const data_value = parsed.value.object.get("data") orelse return error.MalformedResponse;
    if (data_value != .array) return error.MalformedResponse;

    for (data_value.array.items) |entry| {
        const candidate = (try parseModelCatalogEntry(alloc, entry)) orelse continue;
        candidates.append(alloc, candidate) catch |err| {
            model_catalog.freeModelCatalogEntry(alloc, candidate);
            return err;
        };
    }

    sort_utils.sort(ModelCatalogEntry, candidates.items, {}, model_catalog.compareModelCatalogEntries);

    return candidates;
}

fn parsePickerModelIds(alloc: std.mem.Allocator, json_text: []const u8) !std.ArrayList([]u8) {
    return parseModelIdsForView(alloc, json_text, .picker);
}

fn parseModelCatalogEntry(alloc: std.mem.Allocator, entry: std.json.Value) !?ModelCatalogEntry {
    if (entry != .object) return null;

    const model_type = if (entry.object.get("type")) |type_value| blk: {
        if (type_value == .string and !std.ascii.eqlIgnoreCase(type_value.string, "language")) {
            return null;
        }
        break :blk if (type_value == .string) type_value.string else "";
    } else "";

    const id_value = entry.object.get("id") orelse return null;
    if (id_value != .string) return null;

    const released = if (entry.object.get("released")) |value|
        switch (value) {
            .integer => value.integer,
            else => 0,
        }
    else
        0;

    const tags_value = entry.object.get("tags");
    const has_tool_use = optionalTagListContains(tags_value, "tool-use");
    var reasoning_efforts = try parseReasoningEfforts(alloc, entry.object.get("reasoning_options"));
    errdefer reasoning_efforts.deinit(alloc);
    const has_reasoning = optionalTagListContains(tags_value, "reasoning") or reasoning_efforts.items.len > 0;
    const supports_fast_mode = supportsFastMode(entry.object);
    const has_vision = optionalTagListContains(tags_value, "vision");
    const has_file_input = optionalTagListContains(tags_value, "file-input");
    const has_web_search = optionalTagListContains(tags_value, "web-search");
    const has_explicit_caching = optionalTagListContains(tags_value, "explicit-caching");
    const has_implicit_caching = optionalTagListContains(tags_value, "implicit-caching");

    const context_window = optionalUnsignedU32(entry.object.get("context_window"));
    const max_tokens = catalogOutputTokens(id_value.string, context_window, optionalUnsignedU32(entry.object.get("max_tokens")));
    const web_search_price = try parseWebSearchPrice(alloc, entry.object.get("pricing"));
    errdefer if (web_search_price) |value| alloc.free(value);

    const id = try alloc.dupe(u8, id_value.string);
    errdefer alloc.free(id);
    const owned_model_type = try alloc.dupe(u8, model_type);
    errdefer alloc.free(owned_model_type);
    const name = try parseModelName(alloc, entry.object.get("name"));
    errdefer if (name) |value| alloc.free(value);
    const fast_variant_of = try parseFastVariantOf(alloc, entry.object.get("fast_variant_of"), id);

    return .{
        .id = id,
        .name = name,
        .model_type = owned_model_type,
        .released = released,
        .has_tool_use = has_tool_use,
        .has_reasoning = has_reasoning,
        .reasoning_efforts = reasoning_efforts,
        .supports_fast_mode = supports_fast_mode,
        .supports_ultrafast_mode = supportsUltrafastMode(entry.object),
        .has_vision = has_vision,
        .has_file_input = has_file_input,
        .has_web_search = has_web_search,
        .has_explicit_caching = has_explicit_caching,
        .has_implicit_caching = has_implicit_caching,
        .context_window = context_window,
        .max_tokens = max_tokens,
        .web_search_price = web_search_price,
        .fast_variant_of = fast_variant_of,
    };
}

// TEMPORARY FIX until AI Gateway fixes its model list; remove with FXC-3195.
// The list gives gemini-4-neon an output limit equal to its context window
// (1,000,000), which fx reads as unknown and bounds at 32,768 tokens. Neon's
// real limit is 65,536 in its real 1,000,000-token window; any other listing
// keeps the catalog's value.
const temporary_neon_model_id = "google/gemini-4-neon";
const temporary_neon_output_tokens: u32 = 65_536;
const temporary_neon_context_tokens: u32 = 1_000_000;

fn catalogOutputTokens(id: []const u8, context_window: u32, max_tokens: u32) u32 {
    const fills_window = context_window > 0 and max_tokens >= context_window;
    const real_window = context_window >= temporary_neon_context_tokens;
    if (fills_window and real_window and std.mem.eql(u8, id, temporary_neon_model_id)) return temporary_neon_output_tokens;
    return max_tokens;
}

/// The model whose Fast mode runs the model `id`; null when the catalog names
/// none, or names something other than another model's id.
fn parseFastVariantOf(alloc: std.mem.Allocator, value: ?std.json.Value, id: []const u8) !?[]u8 {
    const raw = value orelse return null;
    if (raw != .string or raw.string.len == 0 or std.mem.eql(u8, raw.string, id)) return null;
    return try alloc.dupe(u8, raw.string);
}

/// The catalog's display name without surrounding whitespace; null when it is missing, not a string, or blank.
fn parseModelName(alloc: std.mem.Allocator, value: ?std.json.Value) !?[]u8 {
    const raw = value orelse return null;
    if (raw != .string) return null;
    const trimmed = std.mem.trim(u8, raw.string, &std.ascii.whitespace);
    if (trimmed.len == 0) return null;
    return try alloc.dupe(u8, trimmed);
}

fn parseReasoningEfforts(alloc: std.mem.Allocator, options: ?std.json.Value) !std.ArrayList(shared_types.ReasoningEffort) {
    var efforts: std.ArrayList(shared_types.ReasoningEffort) = .empty;
    errdefer efforts.deinit(alloc);

    const value = options orelse return efforts;
    if (value != .array) return efforts;
    for (value.array.items) |option| {
        if (option != .object) continue;
        const option_type = option.object.get("type") orelse continue;
        if (option_type != .string or !std.mem.eql(u8, option_type.string, "effort")) continue;
        const values = option.object.get("values") orelse continue;
        if (values != .array) continue;
        for (values.array.items) |raw| {
            if (efforts.items.len >= shared_types.ReasoningEffort.max_options) break;
            if (raw != .string) continue;
            const effort = shared_types.ReasoningEffort.parse(raw.string) orelse continue;
            if (effort.isDefault()) continue;
            try efforts.append(alloc, effort);
        }
        break;
    }
    return efforts;
}

fn hasToggleOption(options: ?std.json.Value) bool {
    const value = options orelse return false;
    if (value != .array) return false;
    for (value.array.items) |option| {
        if (option != .object) continue;
        const option_type = option.object.get("type") orelse continue;
        if (option_type == .string and std.mem.eql(u8, option_type.string, "toggle")) return true;
    }
    return false;
}

fn supportsFastMode(entry: std.json.ObjectMap) bool {
    if (hasToggleOption(entry.get("fast_options"))) return true;

    const pricing = entry.get("pricing");
    if (hasObjectField(pricing, "fast")) return true;

    const owned_by = entry.get("owned_by") orelse return false;
    if (owned_by != .string or !std.ascii.eqlIgnoreCase(owned_by.string, "openai")) return false;
    return hasObjectField(objectField(pricing, "service_tiers"), "priority");
}

fn supportsUltrafastMode(entry: std.json.ObjectMap) bool {
    const owner = entry.get("owned_by") orelse return false;
    if (owner != .string or !std.ascii.eqlIgnoreCase(owner.string, "openai")) return false;
    const pricing = entry.get("pricing");
    const tier = objectField(objectField(pricing, "service_tiers"), "ultrafast") orelse return false;
    if (!positivePrice(objectField(tier, "input")) or !positivePrice(objectField(tier, "output"))) return false;
    if (objectField(pricing, "input_cache_read") != null and !positivePrice(objectField(tier, "input_cache_read"))) return false;
    return true;
}

fn positivePrice(value: ?std.json.Value) bool {
    const actual = value orelse return false;
    const price: f64 = switch (actual) {
        .string => std.fmt.parseFloat(f64, actual.string) catch return false,
        .float => actual.float,
        .integer => @floatFromInt(actual.integer),
        else => return false,
    };
    return std.math.isFinite(price) and price > 0;
}

test "Ultrafast catalog support requires OpenAI priced metadata rather than model names or tags" {
    const json =
        \\{"data":[
        \\{"id":"openai/gpt-6-astra","type":"language","owned_by":"openai","pricing":{"input_cache_read":"0.000001","service_tiers":{"ultrafast":{"input":"0.00006","output":"0.0003","input_cache_read":"0.000006"}}}},
        \\{"id":"openai/gpt-5.6-sol","type":"language","owned_by":"openai","tags":["ultrafast"],"pricing":{"service_tiers":{"priority":{"input":"0.1","output":"0.2"}}}},
        \\{"id":"openai/incomplete","type":"language","owned_by":"openai","pricing":{"service_tiers":{"ultrafast":{"input":"0.1"}}}},
        \\{"id":"provider/model","type":"language","owned_by":"provider","pricing":{"service_tiers":{"ultrafast":{"input":"0.1","output":"0.2"}}}}
        \\]}
    ;
    var catalog = try parseSortedModelCatalog(std.testing.allocator, json);
    defer freeModelCatalog(std.testing.allocator, &catalog);
    try std.testing.expectEqual(@as(usize, 4), catalog.items.len);
    for (catalog.items) |entry| {
        try std.testing.expectEqual(std.mem.eql(u8, entry.id, "openai/gpt-6-astra"), entry.supports_ultrafast_mode);
    }
}

test "Gateway catalog entries keep the trimmed display name" {
    const json =
        \\{"data":[
        \\{"id":"openai/gpt-6-astra","name":"GPT-6 Astra ","type":"language"},
        \\{"id":"provider/blank","name":"  ","type":"language"},
        \\{"id":"provider/unnamed","type":"language"},
        \\{"id":"provider/numeric","name":7,"type":"language"}
        \\]}
    ;
    var catalog = try parseSortedModelCatalog(std.testing.allocator, json);
    defer freeModelCatalog(std.testing.allocator, &catalog);
    try std.testing.expectEqual(@as(usize, 4), catalog.items.len);
    for (catalog.items) |entry| {
        if (std.mem.eql(u8, entry.id, "openai/gpt-6-astra")) {
            try std.testing.expectEqualStrings("GPT-6 Astra", entry.name.?);
        } else {
            try std.testing.expectEqual(@as(?[]u8, null), entry.name);
        }
    }
}

fn objectField(value: ?std.json.Value, key: []const u8) ?std.json.Value {
    const actual = value orelse return null;
    if (actual != .object) return null;
    return actual.object.get(key);
}

fn hasObjectField(value: ?std.json.Value, key: []const u8) bool {
    const field = objectField(value, key) orelse return false;
    return field == .object;
}

fn optionalUnsignedU32(value: ?std.json.Value) u32 {
    const actual = value orelse return 0;
    if (actual != .integer or actual.integer <= 0) return 0;
    return std.math.cast(u32, actual.integer) orelse 0;
}

fn parseWebSearchPrice(alloc: std.mem.Allocator, pricing: ?std.json.Value) !?[]u8 {
    const pricing_value = pricing orelse return null;
    if (pricing_value != .object) return null;
    const price = pricing_value.object.get("web_search") orelse return null;
    return switch (price) {
        .string => |value| try alloc.dupe(u8, value),
        .integer, .float => blk: {
            var out: std.Io.Writer.Allocating = .init(alloc);
            defer out.deinit();
            try text_utils.writeJsonCompact(price, &out.writer);
            break :blk try out.toOwnedSlice();
        },
        else => null,
    };
}

fn optionalTagListContains(value: ?std.json.Value, needle: []const u8) bool {
    return if (value) |actual| tagListContains(actual, needle) else false;
}

fn tagListContains(value: std.json.Value, needle: []const u8) bool {
    if (value != .array) return false;
    for (value.array.items) |item| {
        if (item == .string and std.ascii.eqlIgnoreCase(item.string, needle)) return true;
    }
    return false;
}

test "parseSortedModelIds filters non-language entries and surfaces popular models first" {
    const json_text =
        \\{"object":"list","data":[
        \\  {"id":"google/gemini-2.5-flash-image","type":"image-generation","released":30,"tags":["image-generation"]},
        \\  {"id":"anthropic/claude-haiku-4.5","type":"language","released":20,"tags":["tool-use"]},
        \\  {"id":"openai/gpt-5","type":"language","released":40,"tags":["tool-use"]},
        \\  {"id":"anthropic/claude-opus-4.6","type":"language","released":50,"tags":["tool-use"]}
        \\]}
    ;

    var ids = try parseSortedModelIds(std.testing.allocator, json_text);
    defer collections.freeStringList(std.testing.allocator, &ids);

    try std.testing.expectEqual(@as(usize, 3), ids.items.len);
    try std.testing.expectEqualStrings("anthropic/claude-opus-4.6", ids.items[0]);
    try std.testing.expectEqualStrings("openai/gpt-5", ids.items[1]);
    try std.testing.expectEqualStrings("anthropic/claude-haiku-4.5", ids.items[2]);
}

test "parseSortedModelIds prefers tool-use models over unsupported ones" {
    const json_text =
        \\{"object":"list","data":[
        \\  {"id":"openai/gpt-5","type":"language","released":10,"tags":[]},
        \\  {"id":"openai/gpt-5-mini","type":"language","released":9,"tags":["tool-use"]}
        \\]}
    ;

    var ids = try parseSortedModelIds(std.testing.allocator, json_text);
    defer collections.freeStringList(std.testing.allocator, &ids);

    try std.testing.expectEqualStrings("openai/gpt-5-mini", ids.items[0]);
    try std.testing.expectEqualStrings("openai/gpt-5", ids.items[1]);
}

fn idsContain(ids: []const []const u8, needle: []const u8) bool {
    for (ids) |id| {
        if (std.mem.eql(u8, id, needle)) return true;
    }
    return false;
}

test "parsePickerModelIds keeps highlights on top and exposes the full catalog" {
    const json_text =
        \\{"object":"list","data":[
        \\  {"id":"anthropic/claude-opus-4.8","type":"language","released":50,"tags":["tool-use"]},
        \\  {"id":"anthropic/claude-opus-4.7","type":"language","released":40,"tags":["tool-use"]},
        \\  {"id":"anthropic/claude-opus-4.6","type":"language","released":30,"tags":["tool-use"]},
        \\  {"id":"anthropic/claude-opus-4.5","type":"language","released":20,"tags":["tool-use"]},
        \\  {"id":"anthropic/claude-sonnet-4.6","type":"language","released":60,"tags":["tool-use"]},
        \\  {"id":"alibaba/qwen3.7-max","type":"language","released":130,"tags":["tool-use"]},
        \\  {"id":"alibaba/qwen3.7-plus","type":"language","released":120,"tags":["tool-use"]},
        \\  {"id":"openai/gpt-5.5","type":"language","released":90,"tags":["tool-use"]},
        \\  {"id":"openai/gpt-5.5-pro","type":"language","released":90,"tags":["tool-use"]},
        \\  {"id":"openai/gpt-5.4","type":"language","released":85,"tags":["tool-use"]},
        \\  {"id":"openai/gpt-5.4-mini","type":"language","released":85,"tags":["tool-use"]},
        \\  {"id":"openai/gpt-5.3-codex","type":"language","released":80,"tags":["tool-use"]},
        \\  {"id":"openai/gpt-5.2-codex","type":"language","released":70,"tags":["tool-use"]},
        \\  {"id":"openai/gpt-5.2","type":"language","released":70,"tags":["tool-use"]},
        \\  {"id":"openai/o3","type":"language","released":110,"tags":["tool-use"]},
        \\  {"id":"openai/gpt-oss-120b","type":"language","released":100,"tags":["tool-use"]},
        \\  {"id":"xai/grok-build-0.1","type":"language","released":95,"tags":["tool-use"]},
        \\  {"id":"google/gemini-3.1-pro-preview","type":"language","released":120,"tags":["tool-use"]},
        \\  {"id":"zai/glm-5.2","type":"language","released":100,"tags":["tool-use"]},
        \\  {"id":"zai/glm-5.2-fast","type":"language","released":100,"tags":["tool-use"]},
        \\  {"id":"zai/glm-5.1","type":"language","released":90,"tags":["tool-use"]},
        \\  {"id":"zai/glm-5","type":"language","released":80,"tags":["tool-use"]},
        \\  {"id":"deepseek/deepseek-v4-test","type":"language","released":110,"tags":["tool-use"]},
        \\  {"id":"deepseek/deepseek-v4-flash","type":"language","released":110,"tags":["tool-use"]},
        \\  {"id":"deepseek/deepseek-v4-pro","type":"language","released":110,"tags":["tool-use"]},
        \\  {"id":"minimax/minimax-m3","type":"language","released":140,"tags":["tool-use"]},
        \\  {"id":"minimax/minimax-m2.7","type":"language","released":130,"tags":["tool-use"]}
        \\]}
    ;

    var ids = try parsePickerModelIds(std.testing.allocator, json_text);
    defer collections.freeStringList(std.testing.allocator, &ids);

    const expected_featured = [_][]const u8{
        "openai/gpt-5.5",
        "xai/grok-build-0.1",
        "anthropic/claude-opus-4.8",
        "zai/glm-5.2",
        "deepseek/deepseek-v4-pro",
        "minimax/minimax-m3",
    };
    for (expected_featured, 0..) |model, index| {
        try std.testing.expectEqualStrings(model, ids.items[index]);
    }
    try std.testing.expectEqualStrings("alibaba/qwen3.7-max", ids.items[expected_featured.len]);
    try std.testing.expectEqualStrings("alibaba/qwen3.7-plus", ids.items[expected_featured.len + 1]);
    try std.testing.expectEqualStrings("anthropic/claude-opus-4.7", ids.items[expected_featured.len + 2]);
    try std.testing.expectEqualStrings("anthropic/claude-opus-4.6", ids.items[expected_featured.len + 3]);

    const all_models = [_][]const u8{
        "anthropic/claude-opus-4.8",
        "anthropic/claude-opus-4.7",
        "anthropic/claude-opus-4.6",
        "anthropic/claude-opus-4.5",
        "anthropic/claude-sonnet-4.6",
        "alibaba/qwen3.7-max",
        "alibaba/qwen3.7-plus",
        "openai/gpt-5.5",
        "openai/gpt-5.5-pro",
        "openai/gpt-5.4",
        "openai/gpt-5.4-mini",
        "openai/gpt-5.3-codex",
        "openai/gpt-5.2-codex",
        "openai/gpt-5.2",
        "openai/o3",
        "openai/gpt-oss-120b",
        "xai/grok-build-0.1",
        "google/gemini-3.1-pro-preview",
        "zai/glm-5.2",
        "zai/glm-5.2-fast",
        "zai/glm-5.1",
        "zai/glm-5",
        "deepseek/deepseek-v4-test",
        "deepseek/deepseek-v4-flash",
        "deepseek/deepseek-v4-pro",
        "minimax/minimax-m3",
        "minimax/minimax-m2.7",
    };
    for (all_models) |model| {
        try std.testing.expect(idsContain(ids.items, model));
    }
    try std.testing.expectEqual(all_models.len, ids.items.len);
}

test "parsePickerModelIds features Fable as the top highlight" {
    const json_text =
        \\{"object":"list","data":[
        \\  {"id":"anthropic/claude-opus-4.8","type":"language","released":50,"tags":["tool-use"]},
        \\  {"id":"anthropic/claude-fable-5","type":"language","released":55,"tags":["tool-use"]},
        \\  {"id":"anthropic/claude-sonnet-4.6","type":"language","released":60,"tags":["tool-use"]}
        \\]}
    ;

    var ids = try parsePickerModelIds(std.testing.allocator, json_text);
    defer collections.freeStringList(std.testing.allocator, &ids);

    try std.testing.expectEqualStrings("anthropic/claude-fable-5", ids.items[0]);
    try std.testing.expect(idsContain(ids.items, "anthropic/claude-opus-4.8"));
    try std.testing.expect(idsContain(ids.items, "anthropic/claude-sonnet-4.6"));
    try std.testing.expectEqual(@as(usize, 3), ids.items.len);
}

test "gateway catalog rejects malformed envelope shapes" {
    const malformed_envelopes = [_][]const u8{
        "[]",
        "{}",
        "{\"data\":{}}",
    };

    for (malformed_envelopes) |json_text| {
        try std.testing.expectError(
            error.MalformedResponse,
            parseSortedModelCatalog(std.testing.allocator, json_text),
        );
    }
}

test "gateway catalog accepts an explicit empty data array" {
    var catalog = try parseSortedModelCatalog(std.testing.allocator, "{\"data\":[]}");
    defer freeModelCatalog(std.testing.allocator, &catalog);

    try std.testing.expectEqual(@as(usize, 0), catalog.items.len);
}

test "gateway catalog retains broad capability metadata" {
    const json_text =
        \\{"object":"list","data":[
        \\  {"id":"provider/search-priced-worker","type":"language","released":20,"tags":["reasoning","tool-use","vision","file-input","web-search","explicit-caching","implicit-caching"],"context_window":200000,"max_tokens":64000,"pricing":{"web_search":"0.01"}}
        \\]}
    ;

    var catalog = try parseSortedModelCatalog(std.testing.allocator, json_text);
    defer freeModelCatalog(std.testing.allocator, &catalog);

    try std.testing.expectEqual(@as(usize, 1), catalog.items.len);
    try std.testing.expectEqualStrings("provider/search-priced-worker", catalog.items[0].id);
    try std.testing.expectEqualStrings("language", catalog.items[0].model_type);
    try std.testing.expect(catalog.items[0].has_tool_use);
    try std.testing.expect(catalog.items[0].has_reasoning);
    try std.testing.expectEqual(@as(usize, 0), catalog.items[0].reasoning_efforts.items.len);
    try std.testing.expect(catalog.items[0].has_vision);
    try std.testing.expect(catalog.items[0].has_file_input);
    try std.testing.expect(catalog.items[0].has_web_search);
    try std.testing.expect(catalog.items[0].has_explicit_caching);
    try std.testing.expect(catalog.items[0].has_implicit_caching);
    try std.testing.expectEqual(@as(u32, 200_000), catalog.items[0].context_window);
    try std.testing.expectEqual(@as(u32, 64_000), catalog.items[0].max_tokens);
    try std.testing.expectEqualStrings("0.01", catalog.items[0].web_search_price.?);
}

test "temporary: gemini-4-neon asks for its real output limit while the gateway catalog lists its context window" {
    const json_text =
        \\{"object":"list","data":[
        \\  {"id":"google/gemini-4-neon","type":"language","context_window":1000000,"max_tokens":1000000},
        \\  {"id":"google/gemini-4-hydrogen","type":"language","context_window":1000000,"max_tokens":1000000},
        \\  {"id":"provider/listed-limit","type":"language","context_window":1000000,"max_tokens":64000}
        \\]}
    ;

    var catalog = try parseSortedModelCatalog(std.testing.allocator, json_text);
    defer freeModelCatalog(std.testing.allocator, &catalog);

    const Case = struct { id: []const u8, max_tokens: u32, request: ?u32 };
    const cases = [_]Case{
        .{ .id = "google/gemini-4-neon", .max_tokens = 65_536, .request = 65_536 },
        .{ .id = "google/gemini-4-hydrogen", .max_tokens = 1_000_000, .request = 32_768 },
        .{ .id = "provider/listed-limit", .max_tokens = 64_000, .request = 64_000 },
    };
    for (cases) |case| {
        const entry = for (catalog.items) |item| {
            if (std.mem.eql(u8, item.id, case.id)) break item;
        } else return error.TestUnexpectedResult;
        try std.testing.expectEqual(case.max_tokens, entry.max_tokens);
        try std.testing.expectEqual(case.request, model_capabilities.requestOutputTokens(.{
            .context_window = entry.context_window,
            .max_output_tokens = entry.max_tokens,
        }));
    }
}

test "temporary: gemini-4-neon keeps the gateway catalog's limit once it is below the context window" {
    const json_text =
        \\{"object":"list","data":[
        \\  {"id":"google/gemini-4-neon","type":"language","context_window":1000000,"max_tokens":60000}
        \\]}
    ;

    var catalog = try parseSortedModelCatalog(std.testing.allocator, json_text);
    defer freeModelCatalog(std.testing.allocator, &catalog);

    try std.testing.expectEqual(@as(u32, 60_000), catalog.items[0].max_tokens);
}

test "temporary: gemini-4-neon in a smaller listed window keeps the gateway catalog's limit" {
    const json_text =
        \\{"object":"list","data":[
        \\  {"id":"google/gemini-4-neon","type":"language","context_window":100000,"max_tokens":100000}
        \\]}
    ;

    var catalog = try parseSortedModelCatalog(std.testing.allocator, json_text);
    defer freeModelCatalog(std.testing.allocator, &catalog);

    try std.testing.expectEqual(@as(u32, 100_000), catalog.items[0].max_tokens);
    try std.testing.expectEqual(@as(?u32, 12_500), model_capabilities.requestOutputTokens(.{
        .context_window = catalog.items[0].context_window,
        .max_output_tokens = catalog.items[0].max_tokens,
    }));
}

test "gateway catalog recognizes structured reasoning without a reasoning tag" {
    const json_text =
        \\{"object":"list","data":[
        \\  {"id":"provider/future","type":"language","tags":["tool-use","fast"],"reasoning_options":[{"type":"effort","values":["future-tier","high"]},{"type":"budget_tokens","min":1,"max":2048}],"fast_options":[{"type":"toggle"}]}
        \\]}
    ;

    var catalog = try parseSortedModelCatalog(std.testing.allocator, json_text);
    defer freeModelCatalog(std.testing.allocator, &catalog);

    try std.testing.expectEqual(@as(usize, 1), catalog.items.len);
    try std.testing.expect(catalog.items[0].has_reasoning);
    try std.testing.expectEqual(@as(usize, 2), catalog.items[0].reasoning_efforts.items.len);
    try std.testing.expectEqualStrings("future-tier", catalog.items[0].reasoning_efforts.items[0].label());
    try std.testing.expectEqualStrings("high", catalog.items[0].reasoning_efforts.items[1].label());
    try std.testing.expect(catalog.items[0].supports_fast_mode);
}

test "gateway catalog derives Fast support from explicit provider metadata" {
    const json_text =
        \\{"object":"list","data":[
        \\  {"id":"provider/tagged-fast","type":"language","owned_by":"provider","tags":["fast"]},
        \\  {"id":"provider/priced-fast","type":"language","owned_by":"provider","pricing":{"fast":{"input":"0.1","output":"0.2"}}},
        \\  {"id":"openai/priority","type":"language","owned_by":"openai","pricing":{"service_tiers":{"priority":{"input":"0.1","output":"0.2"}}}},
        \\  {"id":"google/priority","type":"language","owned_by":"google","pricing":{"service_tiers":{"priority":{"input":"0.1","output":"0.2"}}}},
        \\  {"id":"provider/malformed-fast","type":"language","owned_by":"provider","pricing":{"fast":"0.1","service_tiers":{"priority":"0.2"}}}
        \\ ]}
    ;

    var catalog = try parseSortedModelCatalog(std.testing.allocator, json_text);
    defer freeModelCatalog(std.testing.allocator, &catalog);

    const expected = [_]struct { id: []const u8, supports_fast_mode: bool }{
        .{ .id = "google/priority", .supports_fast_mode = false },
        .{ .id = "openai/priority", .supports_fast_mode = true },
        .{ .id = "provider/malformed-fast", .supports_fast_mode = false },
        .{ .id = "provider/priced-fast", .supports_fast_mode = true },
        .{ .id = "provider/tagged-fast", .supports_fast_mode = false },
    };
    try std.testing.expectEqual(expected.len, catalog.items.len);
    for (expected) |wanted| {
        const supports_fast_mode = for (catalog.items) |actual| {
            if (std.mem.eql(u8, wanted.id, actual.id)) break actual.supports_fast_mode;
        } else return error.TestExpectedEqual;
        try std.testing.expectEqual(wanted.supports_fast_mode, supports_fast_mode);
    }
}

test "gateway catalog keeps the base model a fast variant names through the picker view" {
    const json_text =
        \\{"object":"list","data":[
        \\  {"id":"provider/base","type":"language"},
        \\  {"id":"provider/base-fast","type":"language","fast_variant_of":"provider/base"},
        \\  {"id":"provider/self-fast","type":"language","fast_variant_of":"provider/self-fast"},
        \\  {"id":"provider/blank-fast","type":"language","fast_variant_of":""},
        \\  {"id":"provider/typed-fast","type":"language","fast_variant_of":["provider/base"]}
        \\ ]}
    ;

    var catalog = try parseModelCatalogForView(std.testing.allocator, json_text, .picker);
    defer freeModelCatalog(std.testing.allocator, &catalog);

    try std.testing.expectEqual(@as(usize, 5), catalog.items.len);
    for (catalog.items) |entry| {
        if (std.mem.eql(u8, entry.id, "provider/base-fast")) {
            try std.testing.expectEqualStrings("provider/base", entry.fast_variant_of.?);
        } else {
            try std.testing.expect(entry.fast_variant_of == null);
        }
    }
}

test "gateway catalog controls are explicit ordered and bounded" {
    const json_text =
        \\{"object":"list","data":[
        \\  {"id":"provider/adversarial","type":"language","tags":["reasoning","fast"],"pricing":{"fast":"1"},"reasoning_options":[42,{"type":"toggle","values":["invented"]},{"type":"effort","values":["default","first",7,"bad value","second","third","fourth","fifth","sixth","seventh","eighth","ninth","tenth","eleventh","twelfth","thirteenth","fourteenth","fifteenth","sixteenth","seventeenth"]}],"fast_options":[null,{"type":"budget_tokens"}]},
        \\  {"id":"provider/explicit-fast","type":"language","fast_options":[{"type":"toggle"}]},
        \\  {"id":"provider/malformed","type":"language","reasoning_options":{"type":"effort","values":["high"]},"fast_options":{"type":"toggle"}}
        \\ ]}
    ;

    var catalog = try parseSortedModelCatalog(std.testing.allocator, json_text);
    defer freeModelCatalog(std.testing.allocator, &catalog);

    try std.testing.expectEqual(@as(usize, 3), catalog.items.len);
    const adversarial = catalog.items[0];
    try std.testing.expectEqualStrings("provider/adversarial", adversarial.id);
    try std.testing.expectEqual(shared_types.ReasoningEffort.max_options, adversarial.reasoning_efforts.items.len);
    try std.testing.expectEqualStrings("first", adversarial.reasoning_efforts.items[0].label());
    try std.testing.expectEqualStrings("sixteenth", adversarial.reasoning_efforts.items[15].label());
    try std.testing.expect(!adversarial.supports_fast_mode);

    try std.testing.expectEqualStrings("provider/explicit-fast", catalog.items[1].id);
    try std.testing.expect(catalog.items[1].supports_fast_mode);
    try std.testing.expectEqualStrings("provider/malformed", catalog.items[2].id);
    try std.testing.expectEqual(@as(usize, 0), catalog.items[2].reasoning_efforts.items.len);
    try std.testing.expect(!catalog.items[2].supports_fast_mode);
}

test "an OAuth request stops at once when cancelled during a lookup that hangs" {
    const stuck_lookup_testing = @import("../gateway/stuck_lookup_testing.zig");
    var stuck = stuck_lookup_testing.StuckLookups.install();
    defer {
        stuck.release();
        // A job that is still open fails the test's leak check.
        gateway_client.waitForOwnClientOpenJobs() catch {};
        stuck.deinit();
    }
    var cancel = std.atomic.Value(bool).init(false);
    const canceller = try stuck.cancelOnceStuck(&cancel);
    defer canceller.join();
    const started = std.Io.Clock.Timestamp.now(io_mod.getIo(), .awake);
    try std.testing.expectError(error.Cancelled, executeOAuthRequest(null, std.testing.allocator, .{
        .method = .post_form,
        .url = "https://oauth.stuck-lookup.test/token",
        .payload = "grant_type=refresh_token&refresh_token=example",
        .cancel_flag = &cancel,
    }));
    try std.testing.expect(stuck_lookup_testing.elapsedMsSince(started) < 1_000);
}

test "OAuthHttpOperation sends DPoP header and reads DPoP-Nonce and Date headers only when present" {
    const alloc = std.testing.allocator;
    const testing_listener = @import("../core/shared/testing_listener.zig");

    const Probe = struct {
        io_backend: std.Io.Threaded = .init_single_threaded,
        server: std.Io.net.Server,
        send_response_headers: bool,
        captured_headers: ?[]u8 = null,
        failure: ?anyerror = null,
        stopping: std.atomic.Value(bool) = .init(false),
        thread: ?std.Thread = null,

        fn init(send_response_headers: bool) !@This() {
            var self: @This() = .{
                .server = undefined,
                .send_response_headers = send_response_headers,
            };
            var address = try std.Io.net.IpAddress.parse("127.0.0.1", 0);
            self.server = try address.listen(self.io(), .{ .reuse_address = true });
            return self;
        }

        fn io(self: *@This()) std.Io {
            return self.io_backend.io();
        }

        fn start(self: *@This()) !void {
            self.thread = try std.Thread.spawn(.{}, run, .{self});
        }

        fn deinit(self: *@This(), a: Allocator) void {
            self.stopping.store(true, .seq_cst);
            if (self.thread) |thread| {
                thread.join();
                self.thread = null;
            }
            self.server.deinit(self.io());
            if (self.captured_headers) |h| a.free(h);
        }

        fn run(self: *@This()) void {
            self.runFallible() catch |err| {
                self.failure = err;
            };
        }

        fn runFallible(self: *@This()) !void {
            const zio = self.io();
            var stream = (try testing_listener.acceptUnlessStopping(&self.server, zio, &self.stopping)) orelse return;
            defer stream.close(zio);

            var read_buf: [4096]u8 = undefined;
            var reader = stream.reader(zio, &read_buf);
            var head_buf: [8192]u8 = undefined;
            var head_len: usize = 0;
            while (head_len < head_buf.len) {
                head_buf[head_len] = try reader.interface.takeByte();
                head_len += 1;
                if (std.mem.endsWith(u8, head_buf[0..head_len], "\r\n\r\n")) break;
            }
            const raw_head = head_buf[0..head_len];
            var content_length: usize = 0;
            var lines = std.mem.splitSequence(u8, raw_head, "\r\n");
            while (lines.next()) |line| {
                const prefix = "content-length:";
                if (line.len >= prefix.len and std.ascii.eqlIgnoreCase(line[0..prefix.len], prefix)) {
                    content_length = try std.fmt.parseInt(usize, std.mem.trim(u8, line[prefix.len..], " \t"), 10);
                }
            }
            if (content_length > 0) {
                const discard = try std.heap.c_allocator.alloc(u8, content_length);
                defer std.heap.c_allocator.free(discard);
                try reader.interface.readSliceAll(discard);
            }
            self.captured_headers = try std.heap.c_allocator.dupe(u8, raw_head);

            var write_buf: [4096]u8 = undefined;
            var writer = stream.writer(zio, &write_buf);
            if (self.send_response_headers) {
                const body = "{\"error\":\"use_dpop_nonce\"}";
                try writer.interface.print(
                    "HTTP/1.1 400 Bad Request\r\n" ++
                        "Content-Type: application/json\r\n" ++
                        "DPoP-Nonce: server-nonce-1\r\n" ++
                        "Date: Tue, 29 Feb 2000 12:34:56 GMT\r\n" ++
                        "Content-Length: {d}\r\n" ++
                        "Connection: close\r\n\r\n{s}",
                    .{ body.len, body },
                );
            } else {
                const body = "{\"access_token\":\"ok\"}";
                try writer.interface.print(
                    "HTTP/1.1 200 OK\r\n" ++
                        "Content-Type: application/json\r\n" ++
                        "Content-Length: {d}\r\n" ++
                        "Connection: close\r\n\r\n{s}",
                    .{ body.len, body },
                );
            }
            try writer.interface.flush();
        }
    };

    {
        var probe = try Probe.init(true);
        defer probe.deinit(std.heap.c_allocator);
        try probe.start();

        const url = try alloc.print("http://127.0.0.1:{d}/token", .{probe.server.socket.address.getPort()});
        defer alloc.free(url);

        var response = try executeOAuthRequest(null, alloc, .{
            .method = .post_form,
            .url = url,
            .payload = "grant_type=refresh_token",
            .dpop = "dpop-proof-jwt",
        });
        defer response.deinit(alloc);
        if (probe.failure) |err| return err;

        try std.testing.expectEqual(oauth_transport.Disposition.rejected, response.disposition);
        try std.testing.expectEqual(@as(u16, 400), response.status);
        try std.testing.expectEqualStrings("server-nonce-1", response.dpop_nonce.?);
        try std.testing.expectEqualStrings("Tue, 29 Feb 2000 12:34:56 GMT", response.date_header.?);
        try std.testing.expect(std.mem.find(u8, probe.captured_headers.?, "DPoP: dpop-proof-jwt\r\n") != null);
    }

    {
        var probe = try Probe.init(false);
        defer probe.deinit(std.heap.c_allocator);
        try probe.start();

        const url = try alloc.print("http://127.0.0.1:{d}/token", .{probe.server.socket.address.getPort()});
        defer alloc.free(url);

        var response = try executeOAuthRequest(null, alloc, .{
            .method = .post_form,
            .url = url,
            .payload = "grant_type=refresh_token",
        });
        defer response.deinit(alloc);
        if (probe.failure) |err| return err;

        try std.testing.expectEqual(oauth_transport.Disposition.accepted, response.disposition);
        try std.testing.expectEqual(@as(u16, 200), response.status);
        try std.testing.expect(response.dpop_nonce == null);
        try std.testing.expect(response.date_header == null);
        try std.testing.expect(std.mem.find(u8, probe.captured_headers.?, "DPoP:") == null);
    }
}

test "Gateway stream refuses Google subscription and Gemini API key credentials" {
    var cancelled = std.atomic.Value(bool).init(false);
    var delivery: agent_stream_provider_contract.DeliveryCertainty = .{};
    var evidence: agent_stream_provider_contract.AttemptEvidence = .{};
    const Ignore = struct {
        fn event(_: *anyopaque, _: agent_stream_provider_contract.Event) void {}
    };

    for ([_]credentials.Source{ .google_subscription, .gemini_api_key }) |source| {
        try std.testing.expectError(error.SubscriptionCredentialCannotAuthorizeGateway, streamAgentCompletion(null, std.testing.allocator, .{
            .credential = .{ .direct = .{ .secret_bytes = "google-secret", .source = source } },
            .model = "google/gemini-2.5-pro",
            .retry_count = 1,
            .messages = &.{},
            .tool_choice = .auto,
            .provider_options = .{},
            .trace_ctx = .{},
            .content_capture_limit = null,
            .delivery = &delivery,
            .attempt_evidence = &evidence,
            .events = .{ .context = &cancelled, .emit_fn = Ignore.event },
            .cancel_flag = &cancelled,
        }));
    }
}
