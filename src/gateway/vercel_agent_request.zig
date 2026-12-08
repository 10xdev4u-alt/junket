const std = @import("std");
const agent_stream_provider_contract = @import("../core/agent/stream_provider.zig");
const debug_trace = @import("../core/shared/debug_trace.zig");
const gateway_client = @import("client.zig");
const model_capabilities = @import("../core/config/model_capabilities.zig");
const model_tool_schema = @import("../core/tooling/model_tool_schema.zig");
const shared_types = @import("../core/shared/types.zig");
const text_utils = @import("../core/shared/text_utils.zig");
const tool_dispatch = @import("../core/tooling/tool_dispatch.zig");
const vercel_model_policy = @import("vercel_model_policy.zig");
const vercel_protocol = @import("vercel_protocol.zig");

const Allocator = std.mem.Allocator;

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

/// The Gateway agent-stream provider, with `stream_fn` as its transport.
pub fn protocolProvider(stream_fn: agent_stream_provider_contract.StreamFn) agent_stream_provider_contract.Provider {
    return .{
        .stream_fn = stream_fn,
        .build_request_fn = buildAgentRequestForProvider,
        .project_replay_fn = vercel_protocol.selectReplayParts,
        .provider_compaction_fn = vercel_model_policy.providerCompaction,
        .binds_reasoning_fn = vercel_model_policy.bindsReasoningAnyForm,
        .from_openai_or_anthropic_fn = vercel_model_policy.fromOpenAIOrAnthropic,
        .holds_compaction_block_fn = vercel_protocol.holdsCompactionBlock,
        .effort_updates_fn = vercel_model_policy.effortUpdates,
    };
}

fn buildAgentRequestForProvider(
    _: ?*anyopaque,
    alloc: Allocator,
    request: agent_stream_provider_contract.RequestData,
) anyerror![]u8 {
    return buildAgentRequest(alloc, request);
}

fn unusedStream(
    _: ?*anyopaque,
    _: Allocator,
    _: agent_stream_provider_contract.ModelRequest,
) anyerror!agent_stream_provider_contract.Result {
    return error.Unused;
}

test "the Gateway stream says which replies bind their reasoning in every form, as it says which compact for its own ids" {
    const agent_stream_provider = protocolProvider(unusedStream);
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
    const agent_stream_provider = protocolProvider(unusedStream);
    try std.testing.expect(agent_stream_provider.from_openai_or_anthropic_fn == &vercel_model_policy.fromOpenAIOrAnthropic);
    try std.testing.expect(agent_stream_provider.fromOpenAIOrAnthropic("anthropic/claude-sonnet-4.5"));
    try std.testing.expect(agent_stream_provider.fromOpenAIOrAnthropic("openai/gpt-5.4-mini"));
    try std.testing.expect(!agent_stream_provider.fromOpenAIOrAnthropic("google/gemini-3-flash"));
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
        // Only the stable instructions carry a marker, for the families junket marks.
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
