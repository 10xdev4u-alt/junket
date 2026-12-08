const std = @import("std");

pub const url = "https://github.com/10xdev4u-alt/junket";

test "feedback URL stays on the github.com/10xdev4u-alt/junket domain" {
    try std.testing.expectEqualStrings("https://github.com/10xdev4u-alt/junket", url);
}
