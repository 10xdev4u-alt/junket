//! Places a shell command in a sandbox through a provider program. Outside code imports only this file.

const policy = @import("policy.zig");
const launch = @import("launch.zig");

pub const Policy = policy.Policy;
pub const PlaceError = policy.PlaceError;
pub const Refusal = policy.Refusal;
pub const Placed = policy.Placed;
pub const load = policy.load;
pub const loadForProcess = policy.loadForProcess;

pub const Launch = launch.Launch;
pub const Profile = launch.Profile;
pub const invocation = launch.invocation;
pub const duplicateLaunch = launch.duplicate;

const decide_module = @import("decide.zig");

pub const decide = decide_module.decide;
pub const Request = decide_module.Request;
pub const Decision = decide_module.Decision;
pub const Reason = decide_module.Reason;
pub const reasonLine = decide_module.reasonLine;
pub const timeoutLine = decide_module.timeoutLine;
pub const forceStopLine = decide_module.forceStopLine;

test {
    _ = @import("config.zig");
    _ = @import("launch.zig");
    _ = @import("policy.zig");
    _ = @import("decide.zig");
}
