//! The private sandbox config, `~/.junket/sandbox/config.json`, and the placement
//! it gives a shell command. The caller reads the file and passes its text and
//! the home folder. Parsing and deciding are pure: no I/O and no clock.
const std = @import("std");
const fmt_rt = @import("../shared/fmt_rt.zig");
const command_environment = @import("../execution/command_environment.zig");
const pathing = @import("../workspace/pathing.zig");

/// Where a command runs. `profile` applies to `.isolated` only. Null means the
/// profile named `default`.
pub const Target = struct {
    placement: command_environment.Placement,
    profile: ?[]const u8 = null,
};

/// Set by a failed `parse`. The message names the field that failed, such as
/// `rules[2].runner: unknown runner "sandbox"`. Its text lives in the
/// arena that `parse` was given.
pub const Diagnostic = struct {
    message: []const u8 = "",
};

pub const ParseError = error{ InvalidSandboxConfig, OutOfMemory };

const Rule = struct {
    /// The command pattern with surrounding whitespace removed. `decide.zig`
    /// matches it against the trimmed command.
    pattern: []const u8,
    target: Target,
};

const Workspace = struct {
    /// Absolute and normalized: no trailing slash, no `.` or empty segments.
    folder: []const u8,
    target: Target,
};

const Profile = struct {
    name: []const u8,
    args: []const []const u8,
};

pub const Config = struct {
    /// The provider program and its first arguments, with `~/` expanded. Null
    /// means no third-party provider is configured, so a `remote` or
    /// `isolated` command is refused.
    provider: ?[]const []const u8 = null,
    /// Passed to the provider before its subcommand.
    provider_args: []const []const u8 = &.{},
    /// How long junket waits after SIGTERM before SIGKILL for a provider run.
    grace_ms: u32 = default_grace_ms,
    /// Checked in order. The first rule that matches wins.
    rules: []const Rule = &.{},
    /// The default target for each folder. The longest folder that contains
    /// the workspace root wins.
    workspaces: []const Workspace = &.{},
    /// Variables passed to isolated runs.
    env: []const []const u8 = &.{},
    /// Extra provider arguments for isolated runs, by profile name.
    profiles: []const Profile = &.{},
};

const default_grace_ms: u32 = 5000;
const min_grace_ms: i64 = 1000;
const max_grace_ms: i64 = 60000;
const max_env_name_len = 64;
const known_keys = [_][]const u8{ "provider", "provider_args", "grace_ms", "rules", "workspaces", "env", "profiles" };

/// Parses the config text. On failure, `diagnostic` names the field that is
/// wrong and the error is `InvalidSandboxConfig`. `home` expands `~/`. The
/// strings in the result live in `arena`.
pub fn parse(
    arena: std.mem.Allocator,
    text: []const u8,
    home: []const u8,
    diagnostic: *Diagnostic,
) ParseError!Config {
    const root = std.json.parseFromSliceLeaky(std.json.Value, arena, text, .{}) catch |err| switch (err) {
        error.OutOfMemory => return error.OutOfMemory,
        else => return fail(diagnostic, "config: not valid JSON"),
    };
    const object = switch (root) {
        .object => |fields| fields,
        else => return fail(diagnostic, "config: must be a JSON object"),
    };
    var keys = object.iterator();
    while (keys.next()) |entry| {
        const key = entry.key_ptr.*;
        if (!contains(&known_keys, key)) return failLabel(arena, diagnostic, key, ": unknown key");
    }

    // Profiles come first, because a target must name a profile that is defined.
    const profiles: []const Profile = if (object.get("profiles")) |value|
        try parseProfiles(arena, diagnostic, value)
    else
        &.{};
    const provider: ?[]const []const u8 = if (object.get("provider")) |value|
        try parseProvider(arena, diagnostic, home, value)
    else
        null;
    const provider_args: []const []const u8 = if (object.get("provider_args")) |value|
        try stringArray(arena, diagnostic, value, "provider_args")
    else
        &.{};
    const grace_ms: u32 = if (object.get("grace_ms")) |value|
        try parseGraceMs(diagnostic, value)
    else
        default_grace_ms;
    const rules: []const Rule = if (object.get("rules")) |value|
        try parseRules(arena, diagnostic, profiles, value)
    else
        &.{};
    const workspaces: []const Workspace = if (object.get("workspaces")) |value|
        try parseWorkspaces(arena, diagnostic, home, profiles, value)
    else
        &.{};
    const env: []const []const u8 = if (object.get("env")) |value|
        try parseEnv(arena, diagnostic, value)
    else
        &.{};

    return .{
        .provider = provider,
        .provider_args = provider_args,
        .grace_ms = grace_ms,
        .rules = rules,
        .workspaces = workspaces,
        .env = env,
        .profiles = profiles,
    };
}

/// The largest config file junket reads.
pub const max_bytes: usize = 256 * 1024;

/// The index of the longest entry in `folders` whose `folder` contains
/// `workspace_root`, or null. `workspaces` uses it, and `decide.zig` uses it
/// for the folder default.
pub fn longestCovering(folders: anytype, workspace_root: []const u8) ?usize {
    var best: ?usize = null;
    for (folders, 0..) |entry, index| {
        if (!pathing.pathInside(entry.folder, workspace_root)) continue;
        if (best) |current| {
            if (folders[current].folder.len >= entry.folder.len) continue;
        }
        best = index;
    }
    return best;
}

fn parseProfiles(arena: std.mem.Allocator, diagnostic: *Diagnostic, value: std.json.Value) ParseError![]const Profile {
    const fields = switch (value) {
        .object => |map| map,
        else => return fail(diagnostic, "profiles: must be an object"),
    };
    const profiles = try arena.alloc(Profile, fields.count());
    var keys = fields.iterator();
    var index: usize = 0;
    while (keys.next()) |entry| : (index += 1) {
        const name = entry.key_ptr.*;
        const label = try concat3(arena, "profiles[\"", name, "\"]");
        if (!command_environment.isProfileName(name)) {
            return failLabel(arena, diagnostic, label, comptime std.fmt.comptimePrint(": name must be 1 to {d} characters of a-z, 0-9, _, or -", .{command_environment.max_profile_name_len}));
        }
        const args = try stringArray(arena, diagnostic, entry.value_ptr.*, label);
        profiles[index] = .{ .name = name, .args = args };
    }
    return profiles;
}

fn parseProvider(
    arena: std.mem.Allocator,
    diagnostic: *Diagnostic,
    home: []const u8,
    value: std.json.Value,
) ParseError![]const []const u8 {
    const argv = try stringArray(arena, diagnostic, value, "provider");
    if (argv.len == 0) return fail(diagnostic, "provider: must name a program");
    for (argv, 0..) |arg, index| {
        if (arg.len == 0) return failIndex(arena, diagnostic, "provider", index, ": must not be empty");
    }
    argv[0] = try parseProgram(arena, diagnostic, home, argv[0]);
    return argv;
}

/// The provider program: an absolute path, a bare program name, or a `~/`
/// path that `home` expands. A name that contains `/` must be absolute.
fn parseProgram(
    arena: std.mem.Allocator,
    diagnostic: *Diagnostic,
    home: []const u8,
    text: []const u8,
) ParseError![]const u8 {
    const program = try expandHome(arena, diagnostic, home, text, "provider[0]");
    if (std.mem.endsWith(u8, program, "/")) return fail(diagnostic, "provider[0]: must name a program");
    if (std.mem.findScalar(u8, program, '/') != null and !std.mem.startsWith(u8, program, "/")) {
        return fail(diagnostic, "provider[0]: must be an absolute path or a bare program name");
    }
    return program;
}

fn parseGraceMs(diagnostic: *Diagnostic, value: std.json.Value) ParseError!u32 {
    const number: i64 = switch (value) {
        .integer => |int| int,
        else => return fail(diagnostic, "grace_ms: must be an integer"),
    };
    if (number < min_grace_ms or number > max_grace_ms) {
        return fail(diagnostic, "grace_ms: must be from 1000 to 60000");
    }
    return @intCast(number);
}

fn parseRules(
    arena: std.mem.Allocator,
    diagnostic: *Diagnostic,
    profiles: []const Profile,
    value: std.json.Value,
) ParseError![]const Rule {
    const items = switch (value) {
        .array => |array| array.items,
        else => return fail(diagnostic, "rules: must be an array"),
    };
    const rules = try arena.alloc(Rule, items.len);
    for (items, 0..) |item, index| {
        const label = try indexLabel(arena, "rules", index);
        rules[index] = try parseRule(arena, diagnostic, profiles, item, label);
    }
    return rules;
}

fn parseRule(
    arena: std.mem.Allocator,
    diagnostic: *Diagnostic,
    profiles: []const Profile,
    value: std.json.Value,
    label: []const u8,
) ParseError!Rule {
    const fields = switch (value) {
        .object => |map| map,
        else => return failLabel(arena, diagnostic, label, ": must be an object"),
    };
    var keys = fields.iterator();
    while (keys.next()) |entry| {
        const key = entry.key_ptr.*;
        if (!std.mem.eql(u8, key, "command") and !std.mem.eql(u8, key, "runner")) {
            return failDotKey(arena, diagnostic, label, key, ": unknown key");
        }
    }
    const command = try requiredString(arena, diagnostic, fields, label, "command");
    const pattern = std.mem.trim(u8, command, &std.ascii.whitespace);
    if (pattern.len == 0) return failLabel(arena, diagnostic, label, ".command: must not be empty");
    const runner_text = try requiredString(arena, diagnostic, fields, label, "runner");
    const runner_label = try concat3(arena, label, ".runner", "");
    return .{
        .pattern = pattern,
        .target = try parseTarget(arena, diagnostic, profiles, runner_text, runner_label),
    };
}

fn parseWorkspaces(
    arena: std.mem.Allocator,
    diagnostic: *Diagnostic,
    home: []const u8,
    profiles: []const Profile,
    value: std.json.Value,
) ParseError![]const Workspace {
    const fields = switch (value) {
        .object => |map| map,
        else => return fail(diagnostic, "workspaces: must be an object"),
    };
    const workspaces = try arena.alloc(Workspace, fields.count());
    var folders: std.array_hash_map.String(void) = .empty;
    var keys = fields.iterator();
    var index: usize = 0;
    while (keys.next()) |entry| : (index += 1) {
        const raw = entry.key_ptr.*;
        const label = try concat3(arena, "workspaces[\"", raw, "\"]");
        const folder = try normalizeFolder(arena, diagnostic, home, raw, label);
        const slot = try folders.getOrPut(arena, folder);
        if (slot.found_existing) return failLabel(arena, diagnostic, label, ": duplicate folder");
        const text = switch (entry.value_ptr.*) {
            .string => |string| string,
            else => return failLabel(arena, diagnostic, label, ": must be a runner string"),
        };
        workspaces[index] = .{
            .folder = folder,
            .target = try parseTarget(arena, diagnostic, profiles, text, label),
        };
    }
    return workspaces;
}

/// An absolute, normalized folder. `~/` expands with `home`. Empty and `.`
/// segments are dropped, and a `..` segment is an error.
fn normalizeFolder(
    arena: std.mem.Allocator,
    diagnostic: *Diagnostic,
    home: []const u8,
    raw: []const u8,
    label: []const u8,
) ParseError![]const u8 {
    const expanded = try expandHome(arena, diagnostic, home, raw, label);
    if (!std.mem.startsWith(u8, expanded, "/")) {
        return failLabel(arena, diagnostic, label, ": folder must be absolute or start with ~/");
    }
    var folder: std.ArrayList(u8) = .empty;
    var parts = std.mem.splitScalar(u8, expanded, '/');
    while (parts.next()) |part| {
        if (part.len == 0 or std.mem.eql(u8, part, ".")) continue;
        if (std.mem.eql(u8, part, "..")) {
            return failLabel(arena, diagnostic, label, ": folder must not contain .. segments");
        }
        try folder.append(arena, '/');
        try folder.appendSlice(arena, part);
    }
    if (folder.items.len == 0) return "/";
    return folder.items;
}

/// A runner string: `local`, `remote`, `isolated`, or `isolated:<profile>`.
/// `remote` and `isolated` need a configured provider; without one they are
/// refused when a command runs. `isolated:default` means the default profile,
/// which is null in the target.
fn parseTarget(
    arena: std.mem.Allocator,
    diagnostic: *Diagnostic,
    profiles: []const Profile,
    text: []const u8,
    label: []const u8,
) ParseError!Target {
    if (std.mem.eql(u8, text, "local")) return .{ .placement = .local };
    if (std.mem.eql(u8, text, "remote")) return .{ .placement = .remote };
    if (std.mem.eql(u8, text, "isolated")) return .{ .placement = .isolated };
    const isolated_prefix = "isolated:";
    if (!std.mem.startsWith(u8, text, isolated_prefix)) {
        return failParts(arena, diagnostic, &.{ label, ": unknown runner \"", text, "\"" });
    }
    const name = text[isolated_prefix.len..];
    if (!command_environment.isProfileName(name)) {
        return failParts(arena, diagnostic, &.{ label, ": profile name \"", name, comptime std.fmt.comptimePrint("\" must be 1 to {d} characters of a-z, 0-9, _, or -", .{command_environment.max_profile_name_len}) });
    }
    if (std.mem.eql(u8, name, command_environment.default_profile_name)) return .{ .placement = .isolated };
    if (!hasProfile(profiles, name)) {
        return failParts(arena, diagnostic, &.{ label, ": profile \"", name, "\" is not in profiles" });
    }
    return .{ .placement = .isolated, .profile = name };
}

fn hasProfile(profiles: []const Profile, name: []const u8) bool {
    for (profiles) |profile| {
        if (std.mem.eql(u8, profile.name, name)) return true;
    }
    return false;
}

fn parseEnv(arena: std.mem.Allocator, diagnostic: *Diagnostic, value: std.json.Value) ParseError![]const []const u8 {
    const names = try stringArray(arena, diagnostic, value, "env");
    var seen: std.array_hash_map.String(void) = .empty;
    for (names, 0..) |name, index| {
        if (name.len > max_env_name_len) {
            return failIndex(arena, diagnostic, "env", index, ": longer than 64 characters");
        }
        if (!isEnvName(name)) {
            return failIndexQuoted(arena, diagnostic, "env", index, ": \"", name, "\" is not an environment variable name");
        }
        const slot = try seen.getOrPut(arena, name);
        if (slot.found_existing) return failIndexQuoted(arena, diagnostic, "env", index, ": duplicate \"", name, "\"");
    }
    return names;
}

/// A JSON array whose items are all strings. `label` names the array in messages.
fn stringArray(
    arena: std.mem.Allocator,
    diagnostic: *Diagnostic,
    value: std.json.Value,
    label: []const u8,
) ParseError![][]const u8 {
    const items = switch (value) {
        .array => |array| array.items,
        else => return failLabel(arena, diagnostic, label, ": must be an array of strings"),
    };
    const out = try arena.alloc([]const u8, items.len);
    for (items, 0..) |item, index| {
        out[index] = switch (item) {
            .string => |text| text,
            else => return failIndex(arena, diagnostic, label, index, ": must be a string"),
        };
    }
    return out;
}

/// The string at `label.key`. A missing key or a non-string value is an error.
fn requiredString(
    arena: std.mem.Allocator,
    diagnostic: *Diagnostic,
    fields: std.json.ObjectMap,
    label: []const u8,
    key: []const u8,
) ParseError![]const u8 {
    const value = fields.get(key) orelse return failDotKey(arena, diagnostic, label, key, ": required");
    return switch (value) {
        .string => |text| text,
        else => return failDotKey(arena, diagnostic, label, key, ": must be a string"),
    };
}

/// Expands a leading `~/` with `home`. Other text is returned unchanged.
fn expandHome(
    arena: std.mem.Allocator,
    diagnostic: *Diagnostic,
    home: []const u8,
    text: []const u8,
    label: []const u8,
) ParseError![]const u8 {
    if (!std.mem.startsWith(u8, text, "~/")) return text;
    if (home.len == 0) return failLabel(arena, diagnostic, label, ": ~/ needs a home folder");
    return concat3(arena, std.mem.trimEnd(u8, home, "/"), "/", text[2..]);
}

fn isEnvName(name: []const u8) bool {
    if (name.len == 0) return false;
    for (name, 0..) |byte, index| {
        const valid = switch (byte) {
            'A'...'Z', 'a'...'z', '_' => true,
            '0'...'9' => index > 0,
            else => false,
        };
        if (!valid) return false;
    }
    return true;
}

fn contains(list: []const []const u8, text: []const u8) bool {
    for (list) |item| {
        if (std.mem.eql(u8, item, text)) return true;
    }
    return false;
}

fn fail(diagnostic: *Diagnostic, message: []const u8) ParseError {
    diagnostic.message = message;
    return error.InvalidSandboxConfig;
}

noinline fn concatParts(arena: std.mem.Allocator, parts: []const []const u8) std.mem.Allocator.Error![]u8 {
    return std.mem.concat(arena, u8, parts);
}

noinline fn concat3(arena: std.mem.Allocator, a: []const u8, b: []const u8, c: []const u8) std.mem.Allocator.Error![]u8 {
    return concatParts(arena, &.{ a, b, c });
}

noinline fn indexLabel(arena: std.mem.Allocator, prefix: []const u8, index: usize) std.mem.Allocator.Error![]u8 {
    return fmt_rt.allocPrint(arena, "{s}[{d}]", .{ prefix, index });
}

noinline fn failParts(arena: std.mem.Allocator, diagnostic: *Diagnostic, parts: []const []const u8) ParseError {
    diagnostic.message = concatParts(arena, parts) catch return error.OutOfMemory;
    return error.InvalidSandboxConfig;
}

noinline fn failLabel(arena: std.mem.Allocator, diagnostic: *Diagnostic, label: []const u8, suffix: []const u8) ParseError {
    return failParts(arena, diagnostic, &.{ label, suffix });
}

noinline fn failDotKey(arena: std.mem.Allocator, diagnostic: *Diagnostic, label: []const u8, key: []const u8, suffix: []const u8) ParseError {
    return failParts(arena, diagnostic, &.{ label, ".", key, suffix });
}

noinline fn failIndex(arena: std.mem.Allocator, diagnostic: *Diagnostic, prefix: []const u8, index: usize, suffix: []const u8) ParseError {
    const label = indexLabel(arena, prefix, index) catch return error.OutOfMemory;
    return failLabel(arena, diagnostic, label, suffix);
}

noinline fn failIndexQuoted(
    arena: std.mem.Allocator,
    diagnostic: *Diagnostic,
    prefix: []const u8,
    index: usize,
    mid: []const u8,
    word: []const u8,
    suffix: []const u8,
) ParseError {
    const label = indexLabel(arena, prefix, index) catch return error.OutOfMemory;
    return failParts(arena, diagnostic, &.{ label, mid, word, suffix });
}

const home_folder = "/Users/example";

fn expectRejected(text: []const u8, home: []const u8, message: []const u8) !void {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    var diagnostic: Diagnostic = .{};
    try std.testing.expectError(error.InvalidSandboxConfig, parse(arena_state.allocator(), text, home, &diagnostic));
    try std.testing.expectEqualStrings(message, diagnostic.message);
}

fn repeated(arena: std.mem.Allocator, byte: u8, count: usize) ![]u8 {
    const out = try arena.alloc(u8, count);
    @memset(out, byte);
    return out;
}

test "every schema error names the field it failed on" {
    const Case = struct {
        text: []const u8,
        home: []const u8 = home_folder,
        message: []const u8,
    };
    const cases = [_]Case{
        .{ .text = "not json", .message = "config: not valid JSON" },
        .{ .text = "[]", .message = "config: must be a JSON object" },
        .{ .text = "{\"grace\":1000}", .message = "grace: unknown key" },
        .{ .text = "{\"rules\":{}}", .message = "rules: must be an array" },
        .{ .text = "{\"rules\":[\"ls\"]}", .message = "rules[0]: must be an object" },
        .{ .text = "{\"rules\":[{\"command\":\"ls\",\"runner\":\"local\",\"shell\":\"x\"}]}", .message = "rules[0].shell: unknown key" },
        .{ .text = "{\"rules\":[{\"command\":\"ls\",\"placement\":\"local\"}]}", .message = "rules[0].placement: unknown key" },
        .{ .text = "{\"rules\":[{\"command\":\"ls\"}]}", .message = "rules[0].runner: required" },
        .{ .text = "{\"rules\":[{\"runner\":\"local\"}]}", .message = "rules[0].command: required" },
        .{ .text = "{\"rules\":[{\"command\":1,\"runner\":\"local\"}]}", .message = "rules[0].command: must be a string" },
        .{ .text = "{\"rules\":[{\"command\":\"  \",\"runner\":\"local\"}]}", .message = "rules[0].command: must not be empty" },
        .{ .text = "{\"rules\":[{\"command\":\"ls\",\"runner\":\"local\"},{\"command\":\"ls\",\"runner\":\"local\"},{\"command\":\"ls\",\"runner\":\"sandbox\"}]}", .message = "rules[2].runner: unknown runner \"sandbox\"" },
        .{ .text = "{\"rules\":[{\"command\":\"ls\",\"runner\":\"isolated:media\"}]}", .message = "rules[0].runner: profile \"media\" is not in profiles" },
        .{ .text = "{\"rules\":[{\"command\":\"ls\",\"runner\":\"isolated:Media\"}]}", .message = "rules[0].runner: profile name \"Media\" must be 1 to 40 characters of a-z, 0-9, _, or -" },
        .{ .text = "{\"rules\":[{\"command\":\"ls\",\"runner\":\"isolated:\"}]}", .message = "rules[0].runner: profile name \"\" must be 1 to 40 characters of a-z, 0-9, _, or -" },
        .{ .text = "{\"grace_ms\":999}", .message = "grace_ms: must be from 1000 to 60000" },
        .{ .text = "{\"grace_ms\":60001}", .message = "grace_ms: must be from 1000 to 60000" },
        .{ .text = "{\"grace_ms\":1.5}", .message = "grace_ms: must be an integer" },
        .{ .text = "{\"grace_ms\":\"5000\"}", .message = "grace_ms: must be an integer" },
        .{ .text = "{\"provider\":\"sandbox\"}", .message = "provider: must be an array of strings" },
        .{ .text = "{\"provider\":[]}", .message = "provider: must name a program" },
        .{ .text = "{\"provider\":[1]}", .message = "provider[0]: must be a string" },
        .{ .text = "{\"provider\":[\"\"]}", .message = "provider[0]: must not be empty" },
        .{ .text = "{\"provider\":[\"/bin/x\",\"\"]}", .message = "provider[1]: must not be empty" },
        .{ .text = "{\"provider\":[\"bin/sandbox\"]}", .message = "provider[0]: must be an absolute path or a bare program name" },
        .{ .text = "{\"provider\":[\"/bin/sandbox/\"]}", .message = "provider[0]: must name a program" },
        .{ .text = "{\"provider\":[\"~/\"]}", .message = "provider[0]: must name a program" },
        .{ .text = "{\"provider\":[\"~/bin/sandbox\"]}", .home = "", .message = "provider[0]: ~/ needs a home folder" },
        .{ .text = "{\"provider_args\":\"--json\"}", .message = "provider_args: must be an array of strings" },
        .{ .text = "{\"env\":\"PATH\"}", .message = "env: must be an array of strings" },
        .{ .text = "{\"env\":[\"1X\"]}", .message = "env[0]: \"1X\" is not an environment variable name" },
        .{ .text = "{\"env\":[\"A-B\"]}", .message = "env[0]: \"A-B\" is not an environment variable name" },
        .{ .text = "{\"env\":[\"\"]}", .message = "env[0]: \"\" is not an environment variable name" },
        .{ .text = "{\"env\":[\"PATH\",\"PATH\"]}", .message = "env[1]: duplicate \"PATH\"" },
        .{ .text = "{\"workspaces\":[]}", .message = "workspaces: must be an object" },
        .{ .text = "{\"workspaces\":{\"repo\":\"remote\"}}", .message = "workspaces[\"repo\"]: folder must be absolute or start with ~/" },
        .{ .text = "{\"workspaces\":{\"~/repo\":\"remote\"}}", .home = "", .message = "workspaces[\"~/repo\"]: ~/ needs a home folder" },
        .{ .text = "{\"workspaces\":{\"/a/../b\":\"remote\"}}", .message = "workspaces[\"/a/../b\"]: folder must not contain .. segments" },
        .{ .text = "{\"workspaces\":{\"/a\":\"remote\",\"/a/\":\"local\"}}", .message = "workspaces[\"/a/\"]: duplicate folder" },
        .{ .text = "{\"workspaces\":{\"/a\":\"sandbox\"}}", .message = "workspaces[\"/a\"]: unknown runner \"sandbox\"" },
        .{ .text = "{\"workspaces\":{\"/a\":1}}", .message = "workspaces[\"/a\"]: must be a runner string" },
        .{ .text = "{\"profiles\":[]}", .message = "profiles: must be an object" },
        .{ .text = "{\"profiles\":{\"Media\":[]}}", .message = "profiles[\"Media\"]: name must be 1 to 40 characters of a-z, 0-9, _, or -" },
        .{ .text = "{\"profiles\":{\"media\":\"--gpu\"}}", .message = "profiles[\"media\"]: must be an array of strings" },
        .{ .text = "{\"remote\":\"x\"}", .message = "remote: unknown key" },
        .{ .text = "{\"include\":[]}", .message = "include: unknown key" },
        .{ .text = "{\"bring_back\":{}}", .message = "bring_back: unknown key" },
        .{ .text = "{\"vcpus\":4}", .message = "vcpus: unknown key" },
    };
    for (cases) |case| try expectRejected(case.text, case.home, case.message);
}

test "env names and profile names keep their length limits" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var diagnostic: Diagnostic = .{};

    const name_64 = try repeated(arena, 'A', 64);
    const env_ok = try arena.print("{{\"env\":[\"{s}\"]}}", .{name_64});
    const cfg = try parse(arena, env_ok, home_folder, &diagnostic);
    try std.testing.expectEqual(@as(usize, 64), cfg.env[0].len);

    const name_65 = try repeated(arena, 'A', 65);
    const env_long = try arena.print("{{\"env\":[\"{s}\"]}}", .{name_65});
    try expectRejected(env_long, home_folder, "env[0]: longer than 64 characters");

    const profile_40 = try repeated(arena, 'a', 40);
    const profile_ok = try arena.print("{{\"profiles\":{{\"{s}\":[]}}}}", .{profile_40});
    const profiles_cfg = try parse(arena, profile_ok, home_folder, &diagnostic);
    try std.testing.expectEqual(@as(usize, 40), profiles_cfg.profiles[0].name.len);

    const profile_41 = try repeated(arena, 'a', 41);
    const profile_long = try arena.print("{{\"profiles\":{{\"{s}\":[]}}}}", .{profile_41});
    const message = try arena.print(
        "profiles[\"{s}\"]: name must be 1 to 40 characters of a-z, 0-9, _, or -",
        .{profile_41},
    );
    try expectRejected(profile_long, home_folder, message);
}

test "env accepts the Vercel token names now that a run cannot leave the machine" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var diagnostic: Diagnostic = .{};

    const cfg = try parse(arena, "{\"env\":[\"VERCEL_TOKEN\",\"VERCEL_AUTH_TOKEN\",\"VERCEL_OIDC_TOKEN\"]}", home_folder, &diagnostic);
    try std.testing.expectEqual(@as(usize, 3), cfg.env.len);
    try std.testing.expectEqualStrings("VERCEL_OIDC_TOKEN", cfg.env[2]);
}

test "provider, provider arguments, and grace period parse" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    var diagnostic: Diagnostic = .{};

    const cfg = try parse(
        arena,
        "{\"provider\":[\"~/bin/sandbox\",\"run\"],\"provider_args\":[\"--json\"],\"grace_ms\":2000,\"env\":[\"PATH\",\"CI_TOKEN_1\"],\"profiles\":{\"media\":[\"--gpu\"]}}",
        home_folder,
        &diagnostic,
    );
    const provider = cfg.provider.?;
    try std.testing.expectEqual(@as(usize, 2), provider.len);
    try std.testing.expectEqualStrings("/Users/example/bin/sandbox", provider[0]);
    try std.testing.expectEqualStrings("run", provider[1]);
    try std.testing.expectEqualStrings("--json", cfg.provider_args[0]);
    try std.testing.expectEqual(@as(u32, 2000), cfg.grace_ms);
    try std.testing.expectEqualStrings("CI_TOKEN_1", cfg.env[1]);
    try std.testing.expectEqualStrings("media", cfg.profiles[0].name);
    try std.testing.expectEqualStrings("--gpu", cfg.profiles[0].args[0]);

    const bare = try parse(arena, "{\"provider\":[\"sandbox-cli\"]}", home_folder, &diagnostic);
    try std.testing.expectEqualStrings("sandbox-cli", bare.provider.?[0]);
    const absolute = try parse(arena, "{\"provider\":[\"/usr/local/bin/sandbox\"]}", home_folder, &diagnostic);
    try std.testing.expectEqualStrings("/usr/local/bin/sandbox", absolute.provider.?[0]);
}

test "the provider keys are absent by default" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    var diagnostic: Diagnostic = .{};
    const cfg = try parse(arena_state.allocator(), "{}", home_folder, &diagnostic);
    try std.testing.expect(cfg.provider == null);
    try std.testing.expectEqual(@as(usize, 0), cfg.rules.len);
    try std.testing.expectEqual(@as(usize, 0), cfg.workspaces.len);
    try std.testing.expectEqual(@as(usize, 0), cfg.env.len);
    try std.testing.expectEqual(@as(usize, 0), cfg.profiles.len);
}

test "a full config uses every key" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    var diagnostic: Diagnostic = .{};
    const cfg = try parse(
        arena_state.allocator(),
        "{\"provider\":[\"~/bin/sandbox\",\"run\"],\"provider_args\":[\"--json\"],\"grace_ms\":2000," ++
            "\"rules\":[{\"command\":\"zig build*\",\"runner\":\"isolated\"}]," ++
            "\"workspaces\":{\"/Users/example/repo\":\"remote\"},\"env\":[\"PATH\"]," ++
            "\"profiles\":{\"media\":[\"--gpu\"]}}",
        home_folder,
        &diagnostic,
    );
    try std.testing.expectEqual(@as(u32, 2000), cfg.grace_ms);
    try std.testing.expectEqual(@as(usize, 1), cfg.rules.len);
    try std.testing.expectEqual(@as(usize, 1), cfg.workspaces.len);
    try std.testing.expectEqualStrings("PATH", cfg.env[0]);
    try std.testing.expectEqualStrings("media", cfg.profiles[0].name);
}
