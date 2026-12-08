//! `junket auth print`: the reference credential helper a configured
//! connection's `"auth": {"type": "command"}` runs. It prints one JSON bundle
//! on stdout and nothing else, so the agent core never learns how a provider
//! signs in (D-07).
//!
//! Two sources ship today. `file` reads a bundle an operator saved or a
//! refresher wrote, refusing one that other users can read. `exec` runs the
//! operator's own command without a shell, with the same output cap and
//! deadline the core gives any helper. `http` stays unbuilt until the
//! provider's prepare contract is sanctioned (D-07).

const std = @import("std");
const command_helper = @import("command_helper.zig");
const io_mod = @import("../shared/io.zig");
const secret = @import("secret.zig");

const Allocator = std.mem.Allocator;

/// Where a bundle comes from. `http` is deliberately absent: it cannot be
/// selected until its contract is documented (D-07).
pub const Source = enum {
    file,
    exec,

    pub fn fromName(name: []const u8) ?Source {
        return std.meta.stringToEnum(Source, name);
    }
};

pub const Options = struct {
    source: Source,
    /// The bundle's path for `.file`; null for `.exec`.
    path: ?[]const u8 = null,
    /// The command and its arguments for `.exec`; empty for `.file`.
    argv: []const []const u8 = &.{},
};

/// What reading a source produced: a validated bundle, or one line saying
/// why there is none.
pub const ReadResult = union(enum) {
    bundle: command_helper.Output,
    refused: []u8,

    pub fn deinit(self: *ReadResult, alloc: Allocator) void {
        switch (self.*) {
            .bundle => |*output| output.deinit(alloc),
            .refused => |message| alloc.free(message),
        }
    }
};

pub const Outcome = union(enum) {
    /// The one JSON line to write, owned. Holds the token, so it is wiped
    /// when freed.
    printed: []u8,
    /// One line saying why no bundle came, owned.
    refused: []u8,

    pub fn deinit(self: *Outcome, alloc: Allocator) void {
        switch (self.*) {
            .printed => |line| secret.zeroAndFree(alloc, line),
            .refused => |message| alloc.free(message),
        }
    }
};

/// Reads the bundle at `path` under `dir`. The caller owns the result and
/// calls `deinit`.
pub fn readBundleFile(alloc: Allocator, dir: std.Io.Dir, path: []const u8) Allocator.Error!ReadResult {
    const io = io_mod.getIo();
    var file = io_mod.openExistingReadOnlyRegularFile(dir, path, .follow) catch |err| {
        const message = switch (err) {
            error.FileNotFound => "the bundle file does not exist",
            else => "the bundle file could not be opened",
        };
        return .{ .refused = try alloc.dupe(u8, message) };
    };
    defer file.close(io);
    const stat = file.stat(io) catch return .{ .refused = try alloc.dupe(u8, "the bundle file could not be read") };
    // A bundle is a secret. Reading it needs the owner's own permissions and
    // nothing wider: a group- or world-readable file may already be exposed.
    const mode = stat.permissions.toMode();
    if (mode & 0o077 != 0) {
        return .{ .refused = try alloc.dupe(u8, "the bundle file is readable by others; chmod 600 it") };
    }
    const bytes = io_mod.readFileToEnd(alloc, &file, command_helper.max_output_bytes) catch |err| {
        const message = switch (err) {
            error.StreamTooLong => "the bundle file is larger than the helper output cap",
            else => "the bundle file could not be read",
        };
        return .{ .refused = try alloc.dupe(u8, message) };
    };
    defer secret.zeroAndFree(alloc, bytes);
    const output = command_helper.decode(alloc, bytes) catch |err| switch (err) {
        error.OutOfMemory => return error.OutOfMemory,
        else => return .{ .refused = try alloc.dupe(u8, command_helper.decodeFailureMessage(err)) },
    };
    return .{ .bundle = output };
}

/// Encodes a validated bundle as one compact JSON line, the format the core's
/// helper decoder reads. The caller owns the line; it holds the token, so
/// free it with `secret.zeroAndFree`.
pub fn encode(alloc: Allocator, output: *const command_helper.Output) Allocator.Error![]u8 {
    var out: std.Io.Writer.Allocating = .init(alloc);
    errdefer out.deinit();
    // The allocating writer grows from `alloc`, so its only failure is
    // `WriteFailed`, which means it could not allocate.
    encodeInto(&out.writer, output) catch return error.OutOfMemory;
    return out.toOwnedSlice();
}

fn encodeInto(writer: *std.Io.Writer, output: *const command_helper.Output) std.Io.Writer.Error!void {
    var jw: std.json.Stringify = .{ .writer = writer };
    try jw.beginObject();
    try jw.objectField("token");
    try jw.write(output.token);
    if (output.base_url) |url| {
        try jw.objectField("base_url");
        try jw.write(url);
    }
    if (output.expires_at_s) |expires| {
        try jw.objectField("expires_at");
        try jw.write(expires);
    }
    if (output.headers.len > 0) {
        try jw.objectField("headers");
        try jw.beginObject();
        for (output.headers) |header| {
            try jw.objectField(header.name);
            try jw.write(header.value);
        }
        try jw.endObject();
    }
    try jw.endObject();
    try writer.writeByte('\n');
}

/// Runs `options` and returns the JSON line to print or the line saying why
/// there is none. The caller frees the result with `Outcome.deinit`.
pub fn print(alloc: Allocator, options: Options) Allocator.Error!Outcome {
    var read: ReadResult = switch (options.source) {
        .file => blk: {
            const path = options.path orelse return refused(alloc, "the file source needs --path");
            break :blk try readBundleFile(alloc, std.Io.Dir.cwd(), path);
        },
        .exec => blk: {
            if (options.argv.len == 0) return refused(alloc, "the exec source needs a command after --");
            var result = try command_helper.run(alloc, options.argv, null, null, command_helper.run_timeout_ms);
            switch (result) {
                .ok => |output| break :blk .{ .bundle = output },
                .failed => |failed| {
                    defer result.deinit(alloc);
                    return .{ .refused = try alloc.dupe(u8, failed.message) };
                },
            }
        },
    };
    defer read.deinit(alloc);
    switch (read) {
        .refused => |message| return .{ .refused = try alloc.dupe(u8, message) },
        .bundle => |*bundle| return .{ .printed = try encode(alloc, bundle) },
    }
}

fn refused(alloc: Allocator, message: []const u8) Allocator.Error!Outcome {
    return .{ .refused = try alloc.dupe(u8, message) };
}

const testing = std.testing;

fn bundleOutcome(read: ReadResult) !Outcome {
    var result = read;
    defer result.deinit(testing.allocator);
    switch (result) {
        .refused => |message| return .{ .refused = try testing.allocator.dupe(u8, message) },
        .bundle => |*bundle| return .{ .printed = try encode(testing.allocator, bundle) },
    }
}

fn writeBundle(tmp: *testing.TmpDir, data: []const u8, mode: std.posix.mode_t) !void {
    const io = testing.io;
    try tmp.dir.writeFile(io, .{
        .sub_path = "bundle.json",
        .data = data,
        .flags = .{ .permissions = std.Io.File.Permissions.fromMode(mode) },
    });
    // The umask can only remove bits, so set the exact mode the test means.
    try tmp.dir.setFilePermissions(io, "bundle.json", .fromMode(mode), .{});
}

fn expectRefused(result: Outcome, expected: []const u8) !void {
    var outcome = result;
    defer outcome.deinit(testing.allocator);
    switch (outcome) {
        .refused => |message| try testing.expectEqualStrings(expected, message),
        .printed => return error.TestUnexpectedResult,
    }
}

fn expectPrinted(result: Outcome, expected: []const u8) !void {
    var outcome = result;
    defer outcome.deinit(testing.allocator);
    switch (outcome) {
        .printed => |line| try testing.expectEqualStrings(expected, line),
        .refused => return error.TestUnexpectedResult,
    }
}

test "a bundle file with a group or world permission is refused" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    try writeBundle(&tmp, "{\"token\":\"t\"}", 0o644);
    try expectRefused(try bundleOutcome(try readBundleFile(testing.allocator, tmp.dir, "bundle.json")), "the bundle file is readable by others; chmod 600 it");
}

test "a 0600 bundle file decodes into the same JSON line" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    try writeBundle(&tmp, "{\"token\":\"abc\",\"base_url\":\"https://edge-17.example/v1/\",\"expires_at\":1790000000}", 0o600);
    // The trailing slash is removed on the way in, so the printed URL is the
    // one a request can join a path onto.
    try expectPrinted(
        try bundleOutcome(try readBundleFile(testing.allocator, tmp.dir, "bundle.json")),
        "{\"token\":\"abc\",\"base_url\":\"https://edge-17.example/v1\",\"expires_at\":1790000000}\n",
    );
}

test "a bundle without a token is refused with a line a person can act on" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    try writeBundle(&tmp, "{\"base_url\":\"https://edge-17.example/v1\"}", 0o600);
    try expectRefused(try bundleOutcome(try readBundleFile(testing.allocator, tmp.dir, "bundle.json")), "the bundle is missing token");
}

test "a plain http base_url away from loopback is refused like a bad token" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    try writeBundle(&tmp, "{\"token\":\"abc\",\"base_url\":\"http://edge-17.example/v1\"}", 0o600);
    try expectRefused(
        try bundleOutcome(try readBundleFile(testing.allocator, tmp.dir, "bundle.json")),
        "the bundle's base_url is not https or a loopback http:// address",
    );
}

test "a loopback http base_url is accepted" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    try writeBundle(&tmp, "{\"token\":\"abc\",\"base_url\":\"http://127.0.0.1:8080/v1\"}", 0o600);
    var outcome = try bundleOutcome(try readBundleFile(testing.allocator, tmp.dir, "bundle.json"));
    defer outcome.deinit(testing.allocator);
    switch (outcome) {
        .refused => return error.TestUnexpectedResult,
        .printed => |line| try testing.expect(std.mem.find(u8, line, "http://127.0.0.1:8080/v1") != null),
    }
}

test "a missing bundle file names the file, not the mode" {
    var tmp = testing.tmpDir(.{});
    defer tmp.cleanup();
    try expectRefused(try bundleOutcome(try readBundleFile(testing.allocator, tmp.dir, "absent.json")), "the bundle file does not exist");
}

test "a source name is matched exactly, and the removed http source is not one" {
    try testing.expectEqual(Source.file, Source.fromName("file").?);
    try testing.expectEqual(Source.exec, Source.fromName("exec").?);
    try testing.expect(Source.fromName("http") == null);
    try testing.expect(Source.fromName("") == null);
}

test "the exec source needs a command and the file source needs a path" {
    try expectRefused(try print(testing.allocator, .{ .source = .exec }), "the exec source needs a command after --");
    try expectRefused(try print(testing.allocator, .{ .source = .file }), "the file source needs --path");
}

test "an exec source that prints a token is passed through as one JSON line" {
    try expectPrinted(
        try print(testing.allocator, .{
            .source = .exec,
            .argv = &.{ "/bin/sh", "-c", "printf '{\"token\":\"abc\",\"expires_at\":1790000000}'" },
        }),
        "{\"token\":\"abc\",\"expires_at\":1790000000}\n",
    );
}

test "an exec source that exits non-zero is refused with its own reason" {
    try expectRefused(
        try print(testing.allocator, .{
            .source = .exec,
            .argv = &.{ "/bin/sh", "-c", "printf 'no bundle today\\n' >&2; exit 3" },
        }),
        "the helper exited with status 3: no bundle today",
    );
}

test "an exec source whose output has no token says the bundle is missing token" {
    try expectRefused(
        try print(testing.allocator, .{
            .source = .exec,
            .argv = &.{ "/bin/sh", "-c", "printf '{\"base_url\":\"https://edge-17.example/v1\"}'" },
        }),
        "the bundle is missing token",
    );
}
