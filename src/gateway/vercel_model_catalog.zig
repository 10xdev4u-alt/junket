const std = @import("std");
const collections = @import("../core/shared/collections.zig");
const credentials = @import("../core/auth/credentials.zig");
const debug_trace = @import("../core/shared/debug_trace.zig");
const gateway_base_url = @import("../core/shared/gateway_base_url.zig");
const model_capabilities = @import("../core/config/model_capabilities.zig");
const model_catalog = @import("../core/gateway/model_catalog.zig");
const shared_types = @import("../core/shared/types.zig");
const sort_utils = @import("../core/shared/sort_utils.zig");
const text_utils = @import("../core/shared/text_utils.zig");

const Allocator = std.mem.Allocator;

pub const models_path = "/coding-agent/v1/models";
pub const default_model_catalog_base_url = "https://ai-gateway.vercel.sh";

const ModelCatalogEntry = model_catalog.ModelCatalogEntry;
const ModelCatalogView = model_catalog.View;
const freeModelCatalog = model_catalog.freeModelCatalog;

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

pub fn modelCatalogUrl(alloc: Allocator, path: []const u8, base_url_override: ?[]const u8) ![]u8 {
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

test "built-in model catalog owns default and loopback target resolution" {
    try std.testing.expectEqualStrings("/coding-agent/v1/models", models_path);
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

fn parseSortedModelIds(alloc: std.mem.Allocator, json_text: []const u8) !std.ArrayList([]u8) {
    return parseModelIdsForView(alloc, json_text, .full);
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
