//! What a build is, for the version label and `junket status`: its channel
//! (`stable` or `dev`, from the build), its version, and its git revision.
//! junket no longer checks for or downloads a newer build, so this file holds no
//! target to install; the channel only names the build that is running.

const std = @import("std");
const fmt_rt = @import("../shared/fmt_rt.zig");

pub const max_version_bytes: usize = 32;
pub const max_revision_bytes: usize = 64;
pub const display_revision_bytes: usize = 7;
const min_revision_bytes: usize = display_revision_bytes;
pub const max_version_label_bytes: usize = max_version_bytes + 1 + display_revision_bytes + " (dev)".len;

pub const Channel = enum {
    stable,
    dev,

    pub fn parse(raw: []const u8) ?Channel {
        if (std.ascii.eqlIgnoreCase(raw, "stable")) return .stable;
        if (std.ascii.eqlIgnoreCase(raw, "dev")) return .dev;
        return null;
    }

    pub fn label(self: Channel) []const u8 {
        return @tagName(self);
    }
};

pub const CurrentBuild = struct {
    channel: Channel,
    version: []const u8,
    revision: []const u8,

    pub fn writeVersionLabel(self: CurrentBuild, out: []u8) ![]const u8 {
        if (self.channel != .dev) return fmt_rt.bufPrint(out, "{s}", .{self.version});
        if (displayRevision(self.revision)) |rev| {
            return fmt_rt.bufPrint(out, "{s}-{s} (dev)", .{ self.version, rev });
        }
        return fmt_rt.bufPrint(out, "{s} (dev)", .{self.version});
    }
};

pub fn isValidVersion(raw: []const u8) bool {
    if (raw.len == 0 or raw.len > max_version_bytes) return false;
    var count: usize = 0;
    var parts = std.mem.splitScalar(u8, raw, '.');
    while (parts.next()) |part| {
        if (count == 3 or part.len == 0) return false;
        for (part) |byte| if (!std.ascii.isDigit(byte)) return false;
        _ = std.fmt.parseUnsigned(u32, part, 10) catch return false;
        count += 1;
    }
    return count == 3;
}

pub fn isValidRevision(raw: []const u8) bool {
    if (raw.len < min_revision_bytes or raw.len > max_revision_bytes) return false;
    for (raw) |byte| if (!std.ascii.isHex(byte)) return false;
    return true;
}

pub fn displayRevision(revision: []const u8) ?[]const u8 {
    if (!isValidRevision(revision)) return null;
    return revision[0..display_revision_bytes];
}

test "CurrentBuild.writeVersionLabel formats stable and dev labels" {
    var buf: [max_version_label_bytes]u8 = undefined;

    const stable: CurrentBuild = .{ .channel = .stable, .version = "0.0.17", .revision = "f1862c5061f5" };
    try std.testing.expectEqualStrings("0.0.17", try stable.writeVersionLabel(&buf));

    const dev_full: CurrentBuild = .{ .channel = .dev, .version = "0.0.17", .revision = "f1862c5061f5" };
    try std.testing.expectEqualStrings("0.0.17-f1862c5 (dev)", try dev_full.writeVersionLabel(&buf));

    const dev_short: CurrentBuild = .{ .channel = .dev, .version = "0.0.17", .revision = "f1862c5" };
    try std.testing.expectEqualStrings("0.0.17-f1862c5 (dev)", try dev_short.writeVersionLabel(&buf));

    for ([_][]const u8{ "unknown", "", "abc123", "123456g" }) |revision| {
        const dev_unresolved: CurrentBuild = .{ .channel = .dev, .version = "0.0.17", .revision = revision };
        try std.testing.expectEqualStrings("0.0.17 (dev)", try dev_unresolved.writeVersionLabel(&buf));
    }

    var tiny: [4]u8 = undefined;
    try std.testing.expectError(error.NoSpaceLeft, stable.writeVersionLabel(&tiny));
}

test "channel parsing accepts only stable and dev" {
    try std.testing.expectEqual(Channel.stable, Channel.parse("stable").?);
    try std.testing.expectEqual(Channel.dev, Channel.parse("DEV").?);
    try std.testing.expect(Channel.parse("nightly") == null);
}
