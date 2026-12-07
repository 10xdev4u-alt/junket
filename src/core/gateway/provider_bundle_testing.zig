//! A test-only stand-in for the production AI Gateway bundle
//! (`src/builtins/gateway.zig`), occupying the `.gateway` slot in tests.
//!
//! Callers reach this file only behind `if (builtin.is_test)`, so no release
//! build imports it. Every part is built from kept core contracts: streams,
//! catalogs, search, and credits answer unavailable without touching the
//! network, the clock, or the filesystem. The one exception is the OAuth
//! transport, which runs the kept bounded-HTTP helpers from
//! `src/gateway/client.zig` so a login test against a loopback server that
//! withholds its reply keeps the real timeout, cancel, and deinit behavior.

const std = @import("std");
const gateway_provider = @import("gateway_provider.zig");
const provider_set = @import("provider_set.zig");
const model_catalog = @import("model_catalog.zig");
const stream_provider = @import("../agent/stream_provider.zig");
const api_key_validator_contract = @import("../auth/api_key_validator.zig");
const oauth_transport = @import("../auth/oauth_transport.zig");
const secret = @import("../auth/secret.zig");
const provider_catalog = @import("../auth/provider_catalog.zig");
const auto_classifier = @import("../permissions/auto_classifier.zig");
const web_search_contract = @import("../tooling/web_search_contract.zig");
const web_search_policy = @import("../tooling/web_search_policy.zig");
const web_search_provider = @import("../tooling/web_search_provider.zig");
const io_mod = @import("../shared/io.zig");
const gateway_client = @import("../../gateway/client.zig");
const vercel_model_policy = @import("../../gateway/vercel_model_policy.zig");

const Allocator = std.mem.Allocator;

const oauth_response_max_bytes: usize = 64 * 1024;

pub const permission_reviewer = struct {
    pub const provider = auto_classifier.Provider{
        .review_fn = reviewPermission,
    };
};

fn reviewPermission(
    _: ?*anyopaque,
    _: Allocator,
    _: auto_classifier.ProviderInput,
    _: auto_classifier.ReviewRequest,
) anyerror!auto_classifier.ParseOutcome {
    return .{ .invalid = .provider_failed };
}

pub const chat_url_provider = gateway_provider.ChatUrlProvider{
    .resolve_fn = resolveChatUrl,
};

fn resolveChatUrl(_: ?*anyopaque, fallback: []const u8) []const u8 {
    return fallback;
}

pub const cli_model_catalog_provider = gateway_provider.CliModelCatalogProvider{
    .fetch_fn = fetchCliModelCatalog,
};

fn fetchCliModelCatalog(
    _: ?*anyopaque,
    _: Allocator,
    input: gateway_provider.CliModelCatalogInput,
) gateway_provider.CliModelCatalogResult {
    return .{ .failure = .{
        .access = .init(input.access),
        .anonymous_fallback_used = false,
        .failure = .{ .category = .runtime },
    } };
}

pub const model_catalog_provider = model_catalog.Provider{
    .fetch_fn = fetchModelCatalog,
};

fn fetchModelCatalog(
    _: ?*anyopaque,
    _: Allocator,
    _: model_catalog.FetchInput,
) Allocator.Error!model_catalog.ProviderResult {
    return .{ .failure = .{ .category = .transport } };
}

const fake_search_backend_id = web_search_contract.SearchBackendId{ .value = "test.fake_search" };
const fake_search_backends = [_]web_search_contract.SearchBackendId{fake_search_backend_id};
const fake_search_backend_policies = [_]web_search_policy.BackendPolicy{.{
    .id = fake_search_backend_id,
    .features = .{
        .max_uses = .best_effort,
        .allowed_domains = .pass_through,
        .blocked_domains = .pass_through,
        .ordered_sources = true,
        .usage = true,
        .terminal_incomplete = true,
        .timeout = true,
        .cancellation = true,
        .result_bounds = .post_filter,
    },
}};

pub const default_web_search_policy = web_search_policy.WebSearchPolicy{
    .preferred_backends = &fake_search_backends,
    .backend_policies = &fake_search_backend_policies,
};

pub const default_web_search_provider = web_search_provider.Provider{
    .policy = default_web_search_policy,
    .preferred_backends_fn = preferredWebSearchBackends,
    .execute_fn = executeWebSearch,
};

fn preferredWebSearchBackends(_: ?*anyopaque) anyerror!?[]const web_search_contract.SearchBackendId {
    return null;
}

fn executeWebSearch(
    _: ?*anyopaque,
    _: Allocator,
    _: web_search_provider.Inputs,
    _: web_search_contract.ProviderRequest,
    _: ?web_search_contract.ProgressFn,
    _: ?*anyopaque,
) anyerror!web_search_contract.ProviderResponse {
    return error.FakeWebSearchProviderUnavailable;
}

pub const agent_stream_provider = stream_provider.Provider{
    .stream_fn = stream_provider.unavailable_provider.stream_fn,
    // The kept configured-provider bundle answers these two from the same
    // policy (`src/gateway/chat_completions.zig`), so tests that exercise
    // reasoning binding or compaction notes keep their meaning.
    .binds_reasoning_fn = vercel_model_policy.bindsReasoningAnyForm,
    .from_openai_or_anthropic_fn = vercel_model_policy.fromOpenAIOrAnthropic,
};

pub const api_key_validator = api_key_validator_contract.unavailable_provider;

pub const oauth_transport_provider = oauth_transport.Provider{
    .execute_fn = executeOAuthRequest,
};

fn executeOAuthRequest(
    _: ?*anyopaque,
    alloc: Allocator,
    request: oauth_transport.Request,
) !oauth_transport.Response {
    var local_cancel = std.atomic.Value(bool).init(false);
    const cancel_flag = request.cancel_flag orelse &local_cancel;
    const deadline = request.deadline orelse std.Io.Clock.Timestamp.fromNow(io_mod.getIo(), .{
        .clock = .awake,
        .raw = .fromMilliseconds(oauth_transport.default_request_timeout_ms),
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

// The capabilities describe the `.gateway` slot the fake occupies, so a
// caller keying on them behaves as it would for the production bundle; the
// parts behind them fail without reaching any network. `title_model` stays
// null: the fake generates no titles.
pub const provider_bundle = provider_set.Bundle{
    .capabilities = .{ .gateway_prompt_caching = true, .fx_search = true, .vision_fallback = true, .authoritative_model_catalog = true },
    .presentation = provider_catalog.find(.gateway),
    .auth_strategy = .vercel,
    .agent_stream = agent_stream_provider,
    .cli_model_catalog = cli_model_catalog_provider,
    .model_catalog = model_catalog_provider,
    .permission_reviewer = permission_reviewer.provider,
    .credits = gateway_provider.unavailable_credits_provider,
    .fx_search = default_web_search_provider,
};

pub const provider = gateway_provider.Provider{
    .oauth_transport = oauth_transport_provider,
    .chat_url = chat_url_provider,
};
