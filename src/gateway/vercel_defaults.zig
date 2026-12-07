const std = @import("std");
const gateway_client = @import("client.zig");
const gateway_provider = @import("../core/gateway/gateway_provider.zig");
const io_mod = @import("../core/shared/io.zig");

pub const default_model = "google/gemini-4-neon";
pub const default_chat_url = "https://ai-gateway.vercel.sh/v4/ai/language-model";
const chat_url_env = "FX_GATEWAY_CHAT_URL";

pub const chat_url_provider = gateway_provider.ChatUrlProvider{
    .resolve_fn = resolveChatUrlForProvider,
};

pub fn agentChatUrl() []const u8 {
    return resolveChatUrl(default_chat_url, io_mod.getenv(chat_url_env));
}

fn chatUrl(fallback: []const u8) []const u8 {
    return resolveChatUrl(fallback, io_mod.getenv(chat_url_env));
}

fn resolveChatUrlForProvider(_: ?*anyopaque, fallback: []const u8) []const u8 {
    return chatUrl(fallback);
}

fn resolveChatUrl(fallback: []const u8, override: ?[]const u8) []const u8 {
    const candidate = override orelse return fallback;
    // The chat URL carries the bearer token and full request payload; only a
    // loopback HTTP override is trusted for local testing.
    if (!gateway_client.isLoopbackHttpUrl(candidate)) return fallback;
    return candidate;
}

test "built-in gateway defaults preserve active provider policy" {
    try std.testing.expectEqualStrings("google/gemini-4-neon", default_model);
    try std.testing.expectEqualStrings("https://ai-gateway.vercel.sh/v4/ai/language-model", default_chat_url);
    try std.testing.expectEqualStrings("FX_GATEWAY_CHAT_URL", chat_url_env);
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
