const std = @import("std");
const experiments = @import("../config/experiments.zig");
const model_provider = @import("../config/model_provider.zig");
const types = @import("../shared/types.zig");

pub const Entry = struct {
    id: model_provider.ProviderId,
    slug: []const u8,
    aliases: []const []const u8 = &.{},
    name: []const u8,
    route_name: []const u8,
    description: []const u8,
    subscription: bool,
    login_source: types.CredentialSource,
};

/// The order here is the order of every list of providers to choose from.
/// The gateway is not a provider a person can choose: host-managed runtimes
/// still build a gateway bundle, so its presentation lives in `gateway_entry`
/// below, outside this user-facing list.
pub const entries = [_]Entry{
    .{
        .id = .google,
        .slug = "google",
        .name = "Google",
        .route_name = "Google",
        .description = "Google AI Ultra plan or Gemini API key",
        .subscription = false,
        .login_source = .gemini_api_key,
    },
    .{
        .id = .codex,
        .slug = "codex",
        .name = "Codex",
        .route_name = "Codex subscription",
        .description = "ChatGPT Plus, Pro, Business, Enterprise, or Edu subscription",
        .subscription = true,
        .login_source = .chatgpt_subscription,
    },
    .{
        .id = .grok,
        .slug = "grok",
        .name = "Grok",
        .route_name = "Grok subscription",
        .description = "SuperGrok or X Premium subscription",
        .subscription = true,
        .login_source = .grok_subscription,
    },
};

/// The sign-in names joined with `|`, as `junket login` and `/logout` usage shows them.
pub const slug_choices: []const u8 = blk: {
    var text: []const u8 = "";
    for (entries, 0..) |entry, index| text = text ++ (if (index == 0) "" else "|") ++ entry.slug;
    break :blk text;
};

/// The provider names, as `--provider`, `junket provider`, and settings take them.
pub const provider_names: [entries.len][]const u8 = blk: {
    var names: [entries.len][]const u8 = undefined;
    for (&names, entries) |*name, entry| name.* = entry.id.label();
    break :blk names;
};

/// The provider names joined with commas, for messages.
pub const provider_name_list: []const u8 = blk: {
    var text: []const u8 = "";
    for (provider_names, 0..) |name, index| text = text ++ (if (index == 0) "" else ", ") ++ name;
    break :blk text;
};

/// While `experimental.google` is off, `google` is no sign-in name, so
/// `junket login google` and `/logout google` read it as an unknown provider.
pub fn parse(value: []const u8) ?model_provider.ProviderId {
    for (&entries) |*entry| {
        if (entry.id == .google and !experiments.on(.google)) continue;
        if (std.ascii.eqlIgnoreCase(value, entry.slug)) return entry.id;
        for (entry.aliases) |alias| if (std.ascii.eqlIgnoreCase(value, alias)) return entry.id;
    }
    return null;
}

/// The names `junket logout` and `/logout` accept. They also accept the
/// host-managed gateway, so a saved `fx_login` session that no sign-in can
/// replace can still be removed. Sign-in, `/provider`, and settings keep
/// reading `parse`, which never names the gateway.
pub fn parseLogout(value: []const u8) ?model_provider.ProviderId {
    if (parse(value)) |provider| return provider;
    if (std.ascii.eqlIgnoreCase(value, gateway_entry.slug)) return .gateway;
    for (gateway_entry.aliases) |alias| {
        if (std.ascii.eqlIgnoreCase(value, alias)) return .gateway;
    }
    return null;
}

/// Presentation for the host-managed gateway bundle. Kept out of `entries`
/// so no user-facing list, parse, or picker offers the gateway, while
/// `find(.gateway)` still serves the hosts that build that bundle.
const gateway_entry = Entry{
    .id = .gateway,
    .slug = "vercel",
    .aliases = &.{ "gateway", "ai-gateway" },
    .name = "Vercel AI Gateway",
    .route_name = "Vercel AI Gateway",
    .description = "AI Gateway billing and API keys",
    .subscription = false,
    .login_source = .fx_login,
};

const configured_entry = Entry{
    .id = model_provider.parse("configured").?,
    .slug = "configured",
    .name = "Configured provider",
    .route_name = "Configured provider",
    .description = "Endpoint and authentication from profile settings",
    .subscription = false,
    .login_source = .configured,
};

pub fn find(id: model_provider.ProviderId) *const Entry {
    if (id == .gateway) return &gateway_entry;
    if (id == .configured) return &configured_entry;
    for (&entries) |*entry| if (entry.id.eql(id)) return entry;
    unreachable;
}

pub fn label(id: model_provider.ProviderId) []const u8 {
    return find(id).route_name;
}

test "auth provider catalog uses the model provider identity and explicit aliases" {
    try std.testing.expect(parse("vercel") == null);
    try std.testing.expect(parse("gateway") == null);
    try std.testing.expect(parse("ai-gateway") == null);
    // Logout alone names the host-managed gateway, to remove a saved session
    // that sign-in can no longer replace.
    try std.testing.expectEqual(model_provider.ProviderId.gateway, parseLogout("vercel").?);
    try std.testing.expectEqual(model_provider.ProviderId.gateway, parseLogout("gateway").?);
    try std.testing.expectEqual(model_provider.ProviderId.gateway, parseLogout("ai-gateway").?);
    try std.testing.expectEqual(model_provider.ProviderId.codex, parseLogout("codex").?);
    try std.testing.expect(parseLogout("unknown") == null);
    try std.testing.expectEqual(model_provider.ProviderId.codex, parse("codex").?);
    try std.testing.expectEqual(model_provider.ProviderId.grok, parse("grok").?);
    try std.testing.expectEqual(model_provider.ProviderId.google, parse("google").?);
    try std.testing.expectEqual(model_provider.ProviderId.google, parse("GOOGLE").?);
    try std.testing.expect(parse("openai-codex") == null);
    try std.testing.expect(parse("chatgpt") == null);
    try std.testing.expect(parse("unknown") == null);
    try std.testing.expect(find(.codex).subscription);
    try std.testing.expect(find(.grok).subscription);
    const google = find(.google);
    try std.testing.expectEqualStrings("google", google.slug);
    try std.testing.expectEqualStrings("Google", google.name);
    try std.testing.expectEqualStrings("Google", google.route_name);
    try std.testing.expectEqualStrings("Google AI Ultra plan or Gemini API key", google.description);
    try std.testing.expect(!google.subscription);
    try std.testing.expectEqual(types.CredentialSource.gemini_api_key, google.login_source);
}

test "catalog lists Google, Codex, and Grok, with no gateway to choose" {
    const expected = [_]model_provider.ProviderId{ .google, .codex, .grok };
    try std.testing.expectEqual(expected.len, entries.len);
    for (expected, entries) |id, entry| try std.testing.expect(entry.id.eql(id));
    // The host-managed gateway keeps its presentation for `find`, even
    // though it is no longer a catalog entry a person can pick or name.
    const gateway = find(.gateway);
    try std.testing.expectEqualStrings("vercel", gateway.slug);
    try std.testing.expectEqualStrings("Vercel AI Gateway", gateway.name);
    try std.testing.expectEqualStrings("Vercel AI Gateway", gateway.route_name);
}

test "the catalog names its providers in its own order" {
    try std.testing.expectEqualStrings("google|codex|grok", slug_choices);
    try std.testing.expectEqualStrings("google, codex, grok", provider_name_list);
    for (provider_names, entries) |name, entry| try std.testing.expect(model_provider.parse(name).?.eql(entry.id));
}

test "with experimental.google off, google is no sign-in name" {
    experiments.forceForTest(.google, false);
    defer experiments.forceForTest(.google, true);
    try std.testing.expect(parse("google") == null);
    try std.testing.expect(parse("Google") == null);
    try std.testing.expect(parse("vercel") == null);
    try std.testing.expectEqual(model_provider.ProviderId.codex, parse("codex").?);
}
