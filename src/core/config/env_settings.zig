//! The documented `JUNKET_*` variables that override a setting for the whole
//! process, read the way junket reads them, so `junket config list` and `get` can show
//! the value junket uses and where it came from.

const std = @import("std");
const fmt_rt = @import("../shared/fmt_rt.zig");
const agent_steps = @import("agent_steps.zig");
const compactor = @import("../compactor/compactor.zig");
const config_runtime = @import("config_runtime.zig");
const io_mod = @import("../shared/io.zig");
const model_provider = @import("model_provider.zig");
const settings_store = @import("settings_store.zig");
const types = @import("../shared/types.zig");

const Allocator = std.mem.Allocator;

pub const Override = struct {
    /// The variable, such as `JUNKET_MAX_AGENT_STEPS`.
    variable: []const u8,
    /// The dotted setting it overrides, such as `max_agent_steps`.
    key: []const u8,
    /// The value junket uses, in settings-file form.
    value: std.json.Value,
};

/// `JUNKET_SOUND` is a preset for the whole `sound` group.
pub const SoundPreset = enum {
    /// Every sound off.
    off,
    /// Turn-end and attention sounds on, `max` off.
    on,
    /// Every sound on.
    max,
};

/// The preset `JUNKET_SOUND` names: `max`, or `0`, `false`, or `off` for off.
/// Any other non-blank value turns sounds on.
pub fn soundPreset(raw: []const u8) ?SoundPreset {
    const trimmed = std.mem.trim(u8, raw, " \t\r\n");
    if (trimmed.len == 0) return null;
    if (std.ascii.eqlIgnoreCase(trimmed, "max")) return .max;
    const off = std.mem.eql(u8, trimmed, "0") or
        std.ascii.eqlIgnoreCase(trimmed, "false") or
        std.ascii.eqlIgnoreCase(trimmed, "off");
    return if (off) .off else .on;
}

/// True when a test switch such as `JUNKET_TEST_SKIP_ONBOARDING` is set to a
/// non-blank value other than `0` or `false` (any case), after trimming
/// spaces, tabs, CR and LF.
pub fn testSwitchOn(raw: ?[]const u8) bool {
    const value = raw orelse return false;
    const trimmed = std.mem.trim(u8, value, " \t\r\n");
    if (trimmed.len == 0) return false;
    return !std.mem.eql(u8, trimmed, "0") and !std.ascii.eqlIgnoreCase(trimmed, "false");
}

/// Every documented `JUNKET_*` setting override set in this process, in a fixed
/// order, with the value junket uses. A value junket ignores or rejects, such as
/// `JUNKET_MAX_AGENT_STEPS=many`, is left out. `JUNKET_MODEL` overrides the model of
/// `provider`, the provider junket would use without it. Everything, including
/// the returned slice, is allocated with `arena`.
pub fn collect(arena: Allocator, provider: model_provider.ProviderId) ![]Override {
    var list: std.ArrayList(Override) = .empty;
    const getenv = io_mod.getenv;

    var model_provider_id = provider;
    if (config_runtime.providerEnvOverride()) |raw| {
        if (model_provider.parse(std.mem.trim(u8, raw, " \t\r\n"))) |parsed| {
            model_provider_id = parsed;
            try list.append(arena, .{ .variable = "JUNKET_PROVIDER", .key = "provider", .value = .{ .string = try arena.dupe(u8, parsed.label()) } });
        }
    }
    if (config_runtime.modelEnvOverride()) |model| {
        const key = try std.mem.concat(arena, u8, &.{ "models.", model_provider.NameKey.fromProvider(model_provider_id).label() });
        try list.append(arena, .{ .variable = "JUNKET_MODEL", .key = key, .value = .{ .string = model } });
    }
    if (config_runtime.ultrafastModeEnvOverride() catch null) |enabled| {
        try list.append(arena, .{ .variable = "JUNKET_ULTRAFAST", .key = "ultrafast_mode", .value = .{ .bool = enabled } });
    }
    if (getenv("JUNKET_REVIEW_MODEL")) |raw| {
        const trimmed = std.mem.trim(u8, raw, " \t\r\n");
        if (trimmed.len > 0) {
            if (settings_store.validateModel(trimmed)) |_| {
                try list.append(arena, .{ .variable = "JUNKET_REVIEW_MODEL", .key = "review_model", .value = .{ .string = trimmed } });
            } else |_| {}
        }
    }
    if (getenv("JUNKET_PROVIDER_ORDER")) |raw| {
        switch (config_runtime.parseProviderOrderList(arena, raw)) {
            .ok => |maybe_order| if (maybe_order) |order| {
                var array: std.json.Array = .init(arena);
                for (order) |slug| try array.append(.{ .string = slug });
                try list.append(arena, .{ .variable = "JUNKET_PROVIDER_ORDER", .key = "provider_order", .value = .{ .array = array } });
            },
            .invalid => {},
        }
    }
    if (getenv("JUNKET_PROVIDER_STRICT")) |raw| {
        if (config_runtime.parseEnvBool(std.mem.trim(u8, raw, " \t\r\n"))) |strict| {
            try list.append(arena, .{ .variable = "JUNKET_PROVIDER_STRICT", .key = "provider_strict", .value = .{ .bool = strict } });
        }
    }
    if (getenv("JUNKET_PERMISSION_MODE")) |raw| {
        if (types.PermissionMode.parse(raw)) |mode| {
            try list.append(arena, .{ .variable = "JUNKET_PERMISSION_MODE", .key = "permission_mode", .value = .{ .string = mode.label() } });
        }
    }
    if (agent_steps.parseMaxAgentSteps(getenv("JUNKET_MAX_AGENT_STEPS"))) |steps| {
        // junket accepts any usize, which can exceed a JSON integer.
        const value: std.json.Value = if (std.math.cast(i64, steps)) |fits|
            .{ .integer = fits }
        else
            .{ .number_string = try fmt_rt.allocPrint(arena, "{d}", .{steps}) };
        try list.append(arena, .{ .variable = "JUNKET_MAX_AGENT_STEPS", .key = "max_agent_steps", .value = value });
    }
    if (compactor.parsePercent(getenv("JUNKET_AUTO_COMPACT_PERCENT"))) |percent| {
        try list.append(arena, .{ .variable = "JUNKET_AUTO_COMPACT_PERCENT", .key = "auto_compact_percent", .value = .{ .integer = percent } });
    }
    if (getenv("JUNKET_THEME")) |raw| {
        if (raw.len > 0) try list.append(arena, .{ .variable = "JUNKET_THEME", .key = "theme", .value = .{ .string = raw } });
    }
    if (getenv("JUNKET_SOUND")) |raw| {
        if (soundPreset(raw)) |preset| {
            const values = [_]struct { key: []const u8, on: bool }{
                .{ .key = "sound.turn_end", .on = preset != .off },
                .{ .key = "sound.attention_required", .on = preset != .off },
                .{ .key = "sound.max", .on = preset == .max },
            };
            for (values) |entry| try list.append(arena, .{ .variable = "JUNKET_SOUND", .key = entry.key, .value = .{ .bool = entry.on } });
        }
    }
    return list.toOwnedSlice(arena);
}

test "JUNKET_SOUND presets read the words junket accepts" {
    try std.testing.expectEqual(SoundPreset.max, soundPreset(" MAX\n").?);
    try std.testing.expectEqual(SoundPreset.off, soundPreset("0").?);
    try std.testing.expectEqual(SoundPreset.off, soundPreset("Off").?);
    try std.testing.expectEqual(SoundPreset.on, soundPreset("yes").?);
    try std.testing.expect(soundPreset("  ") == null);
}

test "a test switch is on for any value but blank, 0, or false" {
    try std.testing.expect(!testSwitchOn(null));
    try std.testing.expect(!testSwitchOn(""));
    try std.testing.expect(!testSwitchOn(" \t"));
    try std.testing.expect(!testSwitchOn("0"));
    try std.testing.expect(!testSwitchOn("false"));
    try std.testing.expect(!testSwitchOn("FALSE"));
    try std.testing.expect(testSwitchOn("1"));
    try std.testing.expect(testSwitchOn("yes"));
    try std.testing.expect(testSwitchOn(" 1\n"));
}

var test_empty_environ: ?*std.process.Environ.Map = null;

/// An empty environment that outlives every test, for a test that installs
/// its own to restore afterwards.
pub fn emptyTestEnviron() !*const std.process.Environ.Map {
    if (test_empty_environ) |map| return map;
    const map = try std.heap.page_allocator.create(std.process.Environ.Map);
    map.* = .init(std.heap.page_allocator);
    test_empty_environ = map;
    return map;
}

test "collect shows each set override as the setting junket uses, and skips ignored values" {
    var arena: std.heap.ArenaAllocator = .init(std.testing.allocator);
    defer arena.deinit();
    const restore = io_mod.environMap() orelse try emptyTestEnviron();
    var env: std.process.Environ.Map = .init(std.testing.allocator);
    defer env.deinit();
    for ([_][2][]const u8{
        .{ "JUNKET_PROVIDER", "codex" },
        .{ "JUNKET_MODEL", " gpt-test " },
        .{ "JUNKET_MAX_AGENT_STEPS", "12" },
        // Out of range, so junket ignores it.
        .{ "JUNKET_AUTO_COMPACT_PERCENT", "5" },
        .{ "JUNKET_PERMISSION_MODE", "yolo" },
        .{ "JUNKET_SOUND", "max" },
    }) |entry| try env.put(entry[0], entry[1]);
    io_mod.setEnvironMap(&env);
    defer io_mod.setEnvironMap(restore);

    const found = try collect(arena.allocator(), .gateway);
    const expected = [_]struct { variable: []const u8, key: []const u8 }{
        .{ .variable = "JUNKET_PROVIDER", .key = "provider" },
        .{ .variable = "JUNKET_MODEL", .key = "models.codex" },
        .{ .variable = "JUNKET_PERMISSION_MODE", .key = "permission_mode" },
        .{ .variable = "JUNKET_MAX_AGENT_STEPS", .key = "max_agent_steps" },
        .{ .variable = "JUNKET_SOUND", .key = "sound.turn_end" },
        .{ .variable = "JUNKET_SOUND", .key = "sound.attention_required" },
        .{ .variable = "JUNKET_SOUND", .key = "sound.max" },
    };
    try std.testing.expectEqual(expected.len, found.len);
    for (expected, found) |want, got| {
        try std.testing.expectEqualStrings(want.variable, got.variable);
        try std.testing.expectEqualStrings(want.key, got.key);
    }
    try std.testing.expectEqualStrings("gpt-test", found[1].value.string);
    try std.testing.expectEqualStrings("full-access", found[2].value.string);
    try std.testing.expectEqual(@as(i64, 12), found[3].value.integer);
    try std.testing.expect(found[6].value.bool);
}
