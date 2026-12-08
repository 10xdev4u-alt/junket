//! The sandbox policy for one junket home: the parsed `~/.junket/sandbox/config.json`,
//! the provider that runs placed commands, and the launch for each placed
//! command. An app loads one `Policy` and calls `place` for each shell
//! command. This file does I/O, so it is native only: a WASM build must not
//! reference it.
const std = @import("std");
const fmt_rt = @import("../shared/fmt_rt.zig");
const command_environment = @import("../execution/command_environment.zig");
const config = @import("config.zig");
const decide = @import("decide.zig");
const debug_trace = @import("../shared/debug_trace.zig");
const io_mod = @import("../shared/io.zig");
const launch = @import("launch.zig");
const profile_paths = @import("../shared/profile_paths.zig");

const Allocator = std.mem.Allocator;

/// The largest config file junket reads.
const max_config_bytes: usize = config.max_bytes;

/// Why `place` refuses.
pub const PlaceError = error{
    SandboxConfigInvalid,
    SandboxProviderUnavailable,
    /// A host that runs its own commands (`native` false) cannot send one away.
    RemoteRunnerUnavailable,
    OutOfMemory,
};

/// Why a placement failed, as text for the model. `place` fills in `reason`
/// when the provider gives none of its own. Empty when it does not apply.
pub const Refusal = struct {
    /// Why the provider cannot be used, when the provider itself gives none.
    reason: []const u8 = "",
};

/// Where one shell command runs. `launch` is set for a sandbox placement.
pub const Placed = struct {
    placement: command_environment.Placement,
    profile: ?[]const u8 = null,
    launch: ?*const launch.Launch = null,
    reason: ?decide.Reason = null,
};

const Loaded = union(enum) {
    /// No config file: every command runs on this machine.
    missing,
    valid: config.Config,
    /// The file could not be read or parsed. The text says why. Every shell
    /// command is refused.
    invalid: []const u8,
};

/// The configured third-party provider and what a run needs from it. `arena`
/// owns its strings, allocated only under `mutex`.
const Provider = struct {
    arena: std.heap.ArenaAllocator,
    mutex: std.Io.Mutex = .init,
    state: State = .unavailable,
    /// The provider program and its first arguments.
    argv: []const []const u8 = &.{},
    /// Why the provider is unavailable. Empty when it is ready.
    reason: []const u8 = "",
    state_dir: []const u8 = "",

    const State = enum {
        ready,
        unavailable,
    };

    const Snapshot = struct {
        state: State,
        argv: []const []const u8,
        state_dir: []const u8,
        reason: []const u8,
    };

    /// A copy of the state, read under the lock.
    fn snapshot(self: *Provider) Snapshot {
        const io = io_mod.getIo();
        self.mutex.lockUncancelable(io);
        defer self.mutex.unlock(io);
        return .{
            .state = self.state,
            .argv = self.argv,
            .state_dir = self.state_dir,
            .reason = self.reason,
        };
    }
};

pub const Policy = struct {
    gpa: Allocator,
    /// Owns every string in this policy.
    arena: std.heap.ArenaAllocator,
    loaded: Loaded = .missing,
    /// The configured provider, behind a pointer so `place` can read it through
    /// a `*const Policy`. Freed by `destroy`.
    provider: *Provider,
    profiles: []const launch.Profile = &.{},

    pub fn destroy(self: *Policy) void {
        const gpa = self.gpa;
        self.provider.arena.deinit();
        gpa.destroy(self.provider);
        self.arena.deinit();
        gpa.destroy(self);
    }

    /// Where a shell command runs in `workspace_root`. A command whose config
    /// target is local needs no launch. A sandbox target needs a ready provider.
    /// The launch lives in `arena`.
    pub fn place(
        self: *const Policy,
        arena: Allocator,
        workspace_root: []const u8,
        command: []const u8,
        runner: ?decide.Request,
        refusal: ?*Refusal,
    ) PlaceError!Placed {
        const cfg: config.Config = switch (self.loaded) {
            .missing => .{},
            .valid => |value| value,
            .invalid => return error.SandboxConfigInvalid,
        };
        const decision = decide.decide(&cfg, workspace_root, command, runner);
        const target = decision.target;
        const reason: ?decide.Reason = if (decision.reason) |value| switch (value) {
            .floor => |folder| .{ .floor = try arena.dupe(u8, folder) },
            .rule => |pattern| .{ .rule = try arena.dupe(u8, pattern) },
        } else null;
        if (target.placement == .local) return .{ .placement = .local, .reason = reason };
        const provider = self.provider.snapshot();
        if (provider.state != .ready) {
            if (refusal) |target_refusal| target_refusal.* = .{ .reason = provider.reason };
            return error.SandboxProviderUnavailable;
        }
        const run = try arena.create(launch.Launch);
        run.* = .{
            .provider = provider.argv,
            .provider_args = cfg.provider_args,
            .state_dir = provider.state_dir,
            .workspace_root = workspace_root,
            .env = cfg.env,
            .profiles = self.profiles,
            .grace_ms = cfg.grace_ms,
        };
        return .{ .placement = target.placement, .profile = target.profile, .launch = run, .reason = reason };
    }

    /// The text to show when `place` refuses: the config problem, or why the
    /// provider is not ready. Empty when there is none.
    pub fn message(self: *const Policy) []const u8 {
        return switch (self.loaded) {
            .invalid => |text| text,
            .missing => "",
            .valid => self.provider.snapshot().reason,
        };
    }
};

/// Loads the policy for `fx_home`. `home` expands `~/` in the config. A bare
/// provider name is looked up on `path_env`. The caller owns the result and
/// releases it with `destroy`. A problem with the config or the provider is
/// kept in the policy, so only memory failures make this return an error.
pub fn load(alloc: Allocator, fx_home: []const u8, home: []const u8, path_env: ?[]const u8) Allocator.Error!*Policy {
    const self = try alloc.create(Policy);
    errdefer alloc.destroy(self);
    self.* = .{
        .gpa = alloc,
        .arena = std.heap.ArenaAllocator.init(alloc),
        .provider = undefined,
    };
    errdefer self.arena.deinit();
    self.provider = try alloc.create(Provider);
    errdefer alloc.destroy(self.provider);
    self.provider.* = .{ .arena = std.heap.ArenaAllocator.init(alloc) };
    errdefer self.provider.arena.deinit();
    try read(self, fx_home, home, path_env);
    return self;
}

/// Loads the policy for this process's junket home, for an app that runs tools. A
/// missing config is a valid policy that places nothing. The load starts no
/// process: no sweep runs at startup (spec I1). When the load runs out of memory,
/// this logs it and returns null, so the sandbox switch has no effect.
pub fn loadForProcess(alloc: Allocator) ?*Policy {
    const home = io_mod.homeDir() orelse "";
    const fx_home = (profile_paths.activeRoot(alloc, io_mod.homeDir()) catch |err| return loadFailed(err)) orelse {
        debug_trace.logf("sandbox", "event=policy_skipped reason=no_fx_home effect=sandbox_execution_ignored", .{});
        return null;
    };
    defer alloc.free(fx_home);
    const real_home = realFxHome(alloc, fx_home) catch |err| return loadFailed(err);
    defer alloc.free(real_home);
    return load(alloc, real_home, home, io_mod.getenv("PATH")) catch |err| return loadFailed(err);
}

/// The junket home with its links resolved. The no-follow opens below refuse a link in any
/// part of the path, and a home can reach junket through one: macOS reaches $TMPDIR through
/// /var, a link to /private/var. A home that does not exist stays as given, so its
/// "not found" answer does not change.
fn realFxHome(alloc: Allocator, fx_home: []const u8) Allocator.Error![]u8 {
    return io_mod.realpathAlloc(alloc, fx_home) catch |err| switch (err) {
        error.OutOfMemory => return error.OutOfMemory,
        else => return alloc.dupe(u8, fx_home),
    };
}

fn loadFailed(err: anyerror) ?*Policy {
    debug_trace.logf("sandbox", "event=policy_load_failed err={s} effect=sandbox_execution_ignored", .{@errorName(err)});
    return null;
}

/// Reads the config. When it is valid, it also prepares the folders and the
/// provider.
fn read(self: *Policy, fx_home: []const u8, home: []const u8, path_env: ?[]const u8) Allocator.Error!void {
    const arena = self.arena.allocator();
    const zio = io_mod.getIo();
    var home_dir = io_mod.openDirAbsoluteNoFollow(fx_home, .{ .iterate = true }) catch |err| {
        if (err == error.FileNotFound) return;
        return invalid(self, arena, "could not open {s}: {s}", .{ fx_home, @errorName(err) });
    };
    defer home_dir.close(zio);
    var home_root: io_mod.VerifiedDir = .{ .dir = home_dir };
    var sandbox = (io_mod.openRealDirIfPresent(&home_root, "sandbox") catch |err| {
        return invalid(self, arena, "could not open {s}/sandbox: {s}", .{ fx_home, @errorName(err) });
    }) orelse return;
    defer sandbox.close();

    const config_path = try std.Io.Dir.path.join(arena, &.{ fx_home, "sandbox", "config.json" });
    var file = io_mod.openExistingReadOnlyRegularFile(sandbox.dir, "config.json", .follow) catch |err| {
        if (err == error.FileNotFound) return;
        return invalid(self, arena, "could not open {s}: {s}", .{ config_path, @errorName(err) });
    };
    defer file.close(zio);
    const text = io_mod.readFileToEnd(arena, &file, max_config_bytes) catch |err| {
        if (err == error.OutOfMemory) return error.OutOfMemory;
        return invalid(self, arena, "could not read {s} (at most 256 KiB): {s}", .{ config_path, @errorName(err) });
    };

    var diagnostic: config.Diagnostic = .{};
    const parsed = config.parse(arena, text, home, &diagnostic) catch |err| {
        if (err == error.OutOfMemory) return error.OutOfMemory;
        return invalid(self, arena, "{s}: {s}", .{ config_path, diagnostic.message });
    };
    self.loaded = .{ .valid = parsed };
    const profiles = try arena.alloc(launch.Profile, parsed.profiles.len);
    for (parsed.profiles, 0..) |profile, index| profiles[index] = .{ .name = profile.name, .args = profile.args };
    self.profiles = profiles;
    try prepare(self.provider, fx_home, &sandbox, path_env, parsed);
}

/// Creates the state folder and finds the provider. A problem here leaves the
/// provider unavailable, with its reason. It never fails the load. The caller
/// holds the provider's lock once the policy is shared.
fn prepare(
    provider: *Provider,
    fx_home: []const u8,
    sandbox: *io_mod.VerifiedDir,
    path_env: ?[]const u8,
    cfg: config.Config,
) Allocator.Error!void {
    const arena = provider.arena.allocator();
    const state_dir = try std.Io.Dir.path.join(arena, &.{ fx_home, "sandbox", "state" });
    provider.state_dir = state_dir;

    var state = io_mod.openOrCreateVerifiedPrivateDir(sandbox, "state") catch |err| {
        return notReady(provider, "could not create {s}: {s}", .{ state_dir, @errorName(err) });
    };
    state.close();

    const argv = cfg.provider orelse return notReady(provider, "the sandbox config names no provider", .{});
    provider.argv = argv;
    if (try programProblem(arena, path_env, argv[0])) |problem| {
        provider.state = .unavailable;
        provider.reason = problem;
        return;
    }
    provider.state = .ready;
}

/// Null when `program` names a runnable file. Otherwise, the reason it does
/// not. An absolute path must be an executable file. A bare name is looked up
/// on `path_env`.
fn programProblem(arena: Allocator, path_env: ?[]const u8, program: []const u8) Allocator.Error!?[]const u8 {
    if (std.Io.Dir.path.isAbsolute(program)) {
        if (isExecutableFile(program)) return null;
        return try fmt_rt.allocPrint(arena, "the provider {s} is not an executable file", .{program});
    }
    var dirs = std.mem.splitScalar(u8, path_env orelse "", ':');
    while (dirs.next()) |dir| {
        if (dir.len == 0) continue;
        const candidate = try std.Io.Dir.path.join(arena, &.{ dir, program });
        if (isExecutableFile(candidate)) return null;
    }
    return try fmt_rt.allocPrint(arena, "the provider {s} is not on PATH", .{program});
}

fn isExecutableFile(path: []const u8) bool {
    const stat = std.Io.Dir.cwd().statFile(io_mod.getIo(), path, .{}) catch return false;
    return stat.kind == .file and stat.permissions.toMode() & 0o111 != 0;
}

fn invalid(self: *Policy, arena: Allocator, comptime format: []const u8, args: anytype) Allocator.Error!void {
    self.loaded = .{ .invalid = try arena.print(format, args) };
}

fn notReady(provider: *Provider, comptime format: []const u8, args: anytype) Allocator.Error!void {
    provider.state = .unavailable;
    provider.reason = try provider.arena.allocator().print(format, args);
}

const testing = std.testing;

/// Creates `fxhome` under `dir` and returns its absolute path.
fn makeFxHome(alloc: Allocator, dir: std.Io.Dir) ![]u8 {
    try dir.createDirPath(testing.io, "fxhome");
    return io_mod.dirRealpathAlloc(alloc, dir, "fxhome");
}

fn writeConfigFile(dir: std.Io.Dir, text: []const u8) !void {
    try dir.createDirPath(testing.io, "fxhome/sandbox");
    try dir.writeFile(testing.io, .{ .sub_path = "fxhome/sandbox/config.json", .data = text });
}

test "a missing config makes every command local" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const alloc = testing.allocator;
    try tmp.dir.createDirPath(testing.io, "fxhome");
    const fx_home = try io_mod.dirRealpathAlloc(alloc, tmp.dir, "fxhome");
    defer alloc.free(fx_home);

    const policy = try load(alloc, fx_home, "/Users/example", "/usr/bin:/bin");
    defer policy.destroy();
    var arena_state = std.heap.ArenaAllocator.init(alloc);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    const placed = try policy.place(arena, "/Users/example/repo", "zig build test", null, null);
    try testing.expectEqual(command_environment.Placement.local, placed.placement);
    try testing.expect(placed.launch == null);
    try testing.expectEqualStrings("", policy.message());
}

test "an invalid config refuses every command with its diagnostic" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const alloc = testing.allocator;
    const fx_home = try makeFxHome(alloc, tmp.dir);
    defer alloc.free(fx_home);
    try writeConfigFile(tmp.dir, "{\"rules\":[{\"command\":\"ls\",\"runner\":\"sandbox\"}]}");

    const policy = try load(alloc, fx_home, "/Users/example", "/usr/bin:/bin");
    defer policy.destroy();
    var arena_state = std.heap.ArenaAllocator.init(alloc);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    try testing.expectError(error.SandboxConfigInvalid, policy.place(arena, "/Users/example/repo", "ls", null, null));
    try testing.expectError(error.SandboxConfigInvalid, policy.place(arena, "/Users/example/repo", "zig build test", null, null));
    try testing.expect(std.mem.find(u8, policy.message(), "rules[0].runner: unknown runner \"sandbox\"") != null);
}

test "a config with no provider refuses a sandbox run and leaves a local one placed" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const alloc = testing.allocator;
    const fx_home = try makeFxHome(alloc, tmp.dir);
    defer alloc.free(fx_home);
    var arena_state = std.heap.ArenaAllocator.init(alloc);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    try writeConfigFile(tmp.dir, "{\"rules\":[{\"command\":\"zig*\",\"runner\":\"remote\"}]}");
    const policy = try load(alloc, fx_home, "/Users/example", "/usr/bin:/bin");
    defer policy.destroy();
    try testing.expectEqual(Provider.State.unavailable, policy.provider.state);
    try testing.expect(std.mem.find(u8, policy.message(), "the sandbox config names no provider") != null);

    var refusal: Refusal = .{};
    try testing.expectError(error.SandboxProviderUnavailable, policy.place(arena, "/Users/example/repo", "zig build test", null, &refusal));
    try testing.expect(std.mem.find(u8, refusal.reason, "names no provider") != null);
    const local = try policy.place(arena, "/Users/example/repo", "ls", null, null);
    try testing.expectEqual(command_environment.Placement.local, local.placement);
    try testing.expect(local.launch == null);
}

test "a missing provider makes a placed command unavailable and leaves a local one placed" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const alloc = testing.allocator;
    const fx_home = try makeFxHome(alloc, tmp.dir);
    defer alloc.free(fx_home);
    var arena_state = std.heap.ArenaAllocator.init(alloc);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    const text = try arena.print(
        "{{\"provider\":[\"{s}/no-such-cli\"],\"rules\":[{{\"command\":\"zig*\",\"runner\":\"remote\"}}]}}",
        .{fx_home},
    );
    try writeConfigFile(tmp.dir, text);
    const policy = try load(alloc, fx_home, "/Users/example", "/usr/bin:/bin");
    defer policy.destroy();

    try testing.expectError(error.SandboxProviderUnavailable, policy.place(arena, "/Users/example/repo", "zig build test", null, null));
    try testing.expect(std.mem.find(u8, policy.message(), "is not an executable file") != null);
    const local = try policy.place(arena, "/Users/example/repo", "ls", null, null);
    try testing.expectEqual(command_environment.Placement.local, local.placement);
    try testing.expect(local.launch == null);
}

test "a bare provider name is looked up on the path" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const alloc = testing.allocator;
    const fx_home = try makeFxHome(alloc, tmp.dir);
    defer alloc.free(fx_home);
    var arena_state = std.heap.ArenaAllocator.init(alloc);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    try tmp.dir.createDirPath(testing.io, "fxhome/bin");
    try tmp.dir.writeFile(testing.io, .{
        .sub_path = "fxhome/bin/junket-sandbox-cli",
        .data = "#!/bin/sh\n",
        .flags = .{ .permissions = .fromMode(0o700) },
    });
    const bin_dir = try std.Io.Dir.path.join(arena, &.{ fx_home, "bin" });
    try writeConfigFile(tmp.dir, "{\"provider\":[\"junket-sandbox-cli\"],\"rules\":[{\"command\":\"zig*\",\"runner\":\"remote\"}]}");

    const found = try load(alloc, fx_home, "/Users/example", bin_dir);
    defer found.destroy();
    try testing.expectEqual(Provider.State.ready, found.provider.state);

    const missing = try load(alloc, fx_home, "/Users/example", "/nonexistent");
    defer missing.destroy();
    try testing.expectEqual(Provider.State.unavailable, missing.provider.state);
    try testing.expect(std.mem.find(u8, missing.message(), "is not on PATH") != null);
}

test "a placed command's launch carries the root, state folder, env, profile arguments, and grace" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const alloc = testing.allocator;
    const fx_home = try makeFxHome(alloc, tmp.dir);
    defer alloc.free(fx_home);
    var arena_state = std.heap.ArenaAllocator.init(alloc);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    try tmp.dir.writeFile(testing.io, .{
        .sub_path = "fxhome/fake-cli",
        .data = "#!/bin/sh\n",
        .flags = .{ .permissions = .fromMode(0o700) },
    });
    const provider_path = try std.Io.Dir.path.join(arena, &.{ fx_home, "fake-cli" });
    const text = try arena.print(
        "{{\"provider\":[\"{s}\"],\"provider_args\":[\"--scope\",\"team\"],\"grace_ms\":2500," ++
            "\"env\":[\"CI_TOKEN_1\"],\"profiles\":{{\"media\":[\"--gpu\"]}}," ++
            "\"rules\":[{{\"command\":\"convert *\",\"runner\":\"isolated:media\"}}," ++
            "{{\"command\":\"zig*\",\"runner\":\"remote\"}}]}}",
        .{provider_path},
    );
    try writeConfigFile(tmp.dir, text);

    const policy = try load(alloc, fx_home, "/Users/example", "/usr/bin:/bin");
    defer policy.destroy();
    const state_dir = try std.Io.Dir.path.join(arena, &.{ fx_home, "sandbox", "state" });

    const isolated = try policy.place(arena, "/Users/example/repo", "convert a.png b.jpg", null, null);
    try testing.expectEqual(command_environment.Placement.isolated, isolated.placement);
    try testing.expectEqualStrings("media", isolated.profile.?);
    const run = isolated.launch.?;
    try testing.expectEqual(@as(usize, 1), run.provider.len);
    try testing.expectEqualStrings(provider_path, run.provider[0]);
    try testing.expectEqual(@as(usize, 2), run.provider_args.len);
    try testing.expectEqualStrings("--scope", run.provider_args[0]);
    try testing.expectEqualStrings("team", run.provider_args[1]);
    try testing.expectEqualStrings(state_dir, run.state_dir);
    try testing.expectEqualStrings("/Users/example/repo", run.workspace_root);
    try testing.expectEqual(@as(usize, 1), run.env.len);
    try testing.expectEqualStrings("CI_TOKEN_1", run.env[0]);
    try testing.expectEqualStrings("media", run.profiles[0].name);
    try testing.expectEqualStrings("--gpu", run.profiles[0].args[0]);
    try testing.expectEqual(@as(u32, 2500), run.grace_ms);

    // The state folder is created private.
    const state_stat = try std.Io.Dir.cwd().statFile(testing.io, state_dir, .{});
    const state_mode: u32 = state_stat.permissions.toMode() & 0o777;
    try testing.expectEqual(@as(u32, 0o700), state_mode);

    const remote = try policy.place(arena, "/Users/example/repo", "zig build test", null, null);
    try testing.expectEqual(command_environment.Placement.remote, remote.placement);
    try testing.expect(remote.profile == null);
    try testing.expect(remote.launch != null);
}

test "a local run with no config places locally, and needs no provider" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const alloc = testing.allocator;
    const fx_home = try makeFxHome(alloc, tmp.dir);
    defer alloc.free(fx_home);
    var arena_state = std.heap.ArenaAllocator.init(alloc);
    defer arena_state.deinit();

    const policy = try load(alloc, fx_home, "/Users/example", "/usr/bin:/bin");
    defer policy.destroy();
    const placed = try policy.place(arena_state.allocator(), "/Users/example/work", "ls", .local, null);
    try testing.expectEqual(command_environment.Placement.local, placed.placement);
    try testing.expect(placed.launch == null);
}

test "a remote request with no config refuses, naming the provider" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    const alloc = testing.allocator;
    const fx_home = try makeFxHome(alloc, tmp.dir);
    defer alloc.free(fx_home);
    var arena_state = std.heap.ArenaAllocator.init(alloc);
    defer arena_state.deinit();

    const policy = try load(alloc, fx_home, "/Users/example", "/usr/bin:/bin");
    defer policy.destroy();
    try testing.expectError(
        error.SandboxProviderUnavailable,
        policy.place(arena_state.allocator(), "/Users/example/work", "zig build test", .remote, null),
    );
}
