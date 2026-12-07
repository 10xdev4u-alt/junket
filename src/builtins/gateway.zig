const std = @import("std");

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
const model_provider = @import("../core/config/model_provider.zig");
const vercel_model_policy = @import("../gateway/vercel_model_policy.zig");
const vercel_agent_request = @import("../gateway/vercel_agent_request.zig");
const vercel_defaults = @import("../gateway/vercel_defaults.zig");
const vercel_model_catalog = @import("../gateway/vercel_model_catalog.zig");
const model_catalog = @import("../core/gateway/model_catalog.zig");

const Allocator = std.mem.Allocator;

pub const title_model = "openai/gpt-5.6-luna";
const e2e_gateway_models_url_env = "FX_TEST_GATEWAY_MODELS_URL";
const oauth_request_timeout_ms = oauth_transport.default_request_timeout_ms;
const oauth_response_max_bytes: usize = 64 * 1024;

const models_path = vercel_model_catalog.models_path;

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
    .chat_url = vercel_defaults.chat_url_provider,
};

pub const buildAgentRequest = vercel_agent_request.buildAgentRequest;

fn buildAgentRequestForProvider(
    _: ?*anyopaque,
    alloc: Allocator,
    request: agent_stream_provider_contract.RequestData,
) anyerror![]u8 {
    return vercel_agent_request.buildAgentRequest(alloc, request);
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
        .chat_url = vercel_defaults.agentChatUrl(),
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

    const catalog = vercel_model_catalog.parseModelCatalogForView(alloc, json_text, input.view) catch |err| {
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

    return vercel_model_catalog.parseModelCatalogForView(alloc, json_text, view);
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

    const team_path = try vercel_model_catalog.modelCatalogTeamPath(alloc, path, access);
    defer if (team_path) |owned| alloc.free(owned);

    const model_catalog_url = try vercel_model_catalog.modelCatalogUrl(
        alloc,
        team_path orelse path,
        io_mod.getenv(gateway_base_url.env_name),
    );
    defer alloc.free(model_catalog_url);

    const api_key = access.authorizationCredential();
    const gateway_team = vercel_model_catalog.modelCatalogHeaderTeam(access);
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
