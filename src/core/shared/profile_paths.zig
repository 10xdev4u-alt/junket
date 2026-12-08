const std = @import("std");

const Allocator = std.mem.Allocator;

pub const root_dir_name = ".junket";
pub const auth_file_name = "auth.json";
pub const chatgpt_auth_file_name = "chatgpt-auth.json";
pub const grok_auth_file_name = "grok-auth.json";
pub const google_auth_file_name = "google-auth.json";
pub const api_key_file_name = "api-key";
pub const gemini_api_key_file_name = "gemini-api-key";
pub const sessions_dir_name = "sessions";
const hosts_dir_name = "hosts";
/// Side folders older v2 sessions kept (D27): v1's per-session layout, one
/// folder per session id. A session moves out on its first open (D47).
pub const session_files_dir_name = "session-files";
/// Hosted terminal state of v2 sessions, one folder per session id (D45).
pub const terminal_dir_name = "terminal";
pub const prompt_history_file_name = "history.jsonl";
pub const backups_dir_name = "backups";
/// Workspace file index snapshots, one `<sha256>.idx` per listing.
pub const file_index_dir_name = "file-index";
pub const mcp_credentials_dir_name = "mcp-credentials";
pub const mcp_credentials_file_name = "credentials.json";

const settings_file_name = "settings.json";
const mcp_config_file_name = "mcp.json";
const managed_skills_dir_name = "skills";
const mods_dir_name = "mods";
const logs_dir_name = "logs";
const trace_log_file_name = "trace.log";
const recordings_dir_name = "recordings";
const review_records_dir_name = "review-records";

/// The folder `JUNKET_HOME` names, set once at startup by `useFxHome` before any
/// other thread runs. Null means junket keeps its files in `~/.junket`.
var fx_home: ?[]const u8 = null;

pub const FxHomeError = error{ FxHomeNotAbsolute, FxHomeIsRoot, FxHomeIsHome };

/// Points every profile path at `value`, which must be an absolute path
/// other than `/` and other than `home`: junket keeps its folder private, which
/// would close the home folder to everyone else. Trailing slashes are
/// ignored, and an empty value leaves the default. `value` must outlive the
/// process, as an environment string does.
pub fn useFxHome(value: []const u8, home: ?[]const u8) FxHomeError!void {
    const trimmed = std.mem.trimEnd(u8, value, "/");
    if (value.len == 0) return;
    if (!std.Io.Dir.path.isAbsolute(value)) return error.FxHomeNotAbsolute;
    if (trimmed.len == 0) return error.FxHomeIsRoot;
    if (home) |path| if (std.mem.eql(u8, trimmed, std.mem.trimEnd(u8, path, "/"))) return error.FxHomeIsHome;
    fx_home = trimmed;
}

/// Clears the JUNKET_HOME override for tests, which must restore the default.
pub fn resetFxHomeForTest() void {
    fx_home = null;
}

/// The folder that holds `$JUNKET_HOME`, or null when it isn't set. junket uses it
/// as the home folder when `HOME` is unset, since profile paths then come
/// from `JUNKET_HOME` alone.
pub fn fxHomeParent() ?[]const u8 {
    const root = fx_home orelse return null;
    return std.Io.Dir.path.dirname(root) orelse "/";
}

/// Whether `JUNKET_HOME` moved junket's folder for this process.
pub fn fxHomeActive() bool {
    return fx_home != null;
}

const display_default = "~/" ++ root_dir_name;
const display_moved = "$JUNKET_HOME";

/// How messages name junket's folder: `~/.junket`, or `$JUNKET_HOME` when it is set.
pub fn displayRoot() []const u8 {
    return if (fx_home != null) display_moved else display_default;
}

/// `text` as written, with each `~/.junket` read as `$JUNKET_HOME` when it is set.
/// Both versions are built at compile time.
pub fn displayText(comptime text: []const u8) []const u8 {
    const moved = comptime movedText(text);
    return if (fx_home != null) moved else text;
}

fn movedText(comptime text: []const u8) []const u8 {
    comptime {
        @setEvalBranchQuota(20_000);
        var out: []const u8 = "";
        var rest: []const u8 = text;
        while (std.mem.find(u8, rest, display_default)) |at| {
            out = out ++ rest[0..at] ++ display_moved;
            rest = rest[at + display_default.len ..];
        }
        return out ++ rest;
    }
}

/// Writes runtime `text` the way `displayText` reads it.
pub fn writeDisplayText(writer: *std.Io.Writer, text: []const u8) std.Io.Writer.Error!void {
    if (fx_home == null) return writer.writeAll(text);
    var rest = text;
    while (std.mem.find(u8, rest, display_default)) |at| {
        try writer.writeAll(rest[0..at]);
        try writer.writeAll(display_moved);
        rest = rest[at + display_default.len ..];
    }
    try writer.writeAll(rest);
}

/// The folder that holds junket's folder: `home`, or the parent of `$JUNKET_HOME`.
/// Code that opens junket's folder without following symlinks opens this, then
/// `rootName()` inside it.
pub fn rootParent(home: []const u8) []const u8 {
    const root = fx_home orelse return home;
    return std.Io.Dir.path.dirname(root) orelse "/";
}

/// The name of junket's folder inside `rootParent`: `.junket`, or the last part of
/// `$JUNKET_HOME`.
pub fn rootName() []const u8 {
    const root = fx_home orelse return root_dir_name;
    return std.Io.Dir.path.basename(root);
}

/// Joins `parts` under junket's folder. The caller owns the result.
pub fn rootPath(alloc: Allocator, home: []const u8, parts: []const []const u8) ![]u8 {
    var all: std.ArrayList([]const u8) = .empty;
    defer all.deinit(alloc);
    try all.appendSlice(alloc, &.{ rootParent(home), rootName() });
    try all.appendSlice(alloc, parts);
    return std.Io.Dir.path.join(alloc, all.items);
}

pub fn rootDir(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{});
}

/// junket's folder as `junket status` shows it, or null when neither `JUNKET_HOME` nor
/// `home` names one. The caller owns the result.
pub fn activeRoot(alloc: Allocator, home: ?[]const u8) !?[]u8 {
    if (fx_home == null and home == null) return null;
    return try rootDir(alloc, home orelse "");
}

pub fn settingsPath(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{settings_file_name});
}

pub fn mcpConfigPath(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{mcp_config_file_name});
}

pub fn mcpCredentialsDir(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{mcp_credentials_dir_name});
}

pub fn mcpCredentialsPath(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{ mcp_credentials_dir_name, mcp_credentials_file_name });
}

pub fn managedSkillsDir(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{managed_skills_dir_name});
}

pub fn modsDir(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{mods_dir_name});
}

/// The mods folder that sits beside a managed skills folder under the same
/// junket folder (`rootPath` joins both). Null when the path has no parent.
pub fn modsDirBesideSkills(alloc: Allocator, managed_skills_dir: []const u8) !?[]u8 {
    const fx_folder = std.Io.Dir.path.dirname(managed_skills_dir) orelse return null;
    return try std.Io.Dir.path.join(alloc, &.{ fx_folder, mods_dir_name });
}

/// `managedSkillsDir` inside `root_parent`, the folder that holds junket's
/// folder, such as the real path of `rootParent`. The caller owns the result.
pub fn managedSkillsDirIn(alloc: Allocator, root_parent: []const u8) ![]u8 {
    return std.Io.Dir.path.join(alloc, &.{ root_parent, rootName(), managed_skills_dir_name });
}

/// Agent profiles, one folder each. A repository keeps its own under
/// `<workspace>/.junket/agents`.
pub const agents_dir_name = "agents";

pub fn agentsDir(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{agents_dir_name});
}

pub fn authPath(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{auth_file_name});
}

pub fn chatgptAuthPath(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{chatgpt_auth_file_name});
}

pub fn googleAuthPath(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{google_auth_file_name});
}

pub fn apiKeyPath(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{api_key_file_name});
}

pub fn geminiApiKeyPath(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{gemini_api_key_file_name});
}

pub fn sessionsDir(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{sessions_dir_name});
}

/// The host records, which list the sessions that ran together in one junket
/// process.
pub fn hostsDir(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{hosts_dir_name});
}

pub fn promptHistoryPath(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{prompt_history_file_name});
}

pub fn backupsDir(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{backups_dir_name});
}

/// Workspace file index snapshots. Follows `JUNKET_HOME` like every junket folder.
pub fn fileIndexDir(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{file_index_dir_name});
}

pub fn logsDir(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{logs_dir_name});
}

pub fn traceLogPath(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{ logs_dir_name, trace_log_file_name });
}

pub const diagnostics_dir_name = "diagnostics";
pub const last_shutdown_report_file_name = "last-shutdown.json";
pub const last_crash_report_file_name = "last-crash.jsonl";

pub fn lastShutdownReportPath(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{ diagnostics_dir_name, last_shutdown_report_file_name });
}

pub fn lastCrashReportPath(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{ diagnostics_dir_name, last_crash_report_file_name });
}

pub fn recordingsDir(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{recordings_dir_name});
}

/// The folder where `JUNKET_DEBUG_REVIEW_RECORD=1` saves each auto-mode review
/// request and the reviewer's answer. It sits under the profile folder.
pub fn reviewRecordsDir(alloc: Allocator, home: []const u8) ![]u8 {
    return rootPath(alloc, home, &.{review_records_dir_name});
}

test "profile path helpers preserve current default locations" {
    const alloc = std.testing.allocator;

    const root = try rootDir(alloc, "/tmp/fake-home");
    defer alloc.free(root);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket", root);

    const settings = try settingsPath(alloc, "/tmp/fake-home");
    defer alloc.free(settings);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/settings.json", settings);

    const mcp = try mcpConfigPath(alloc, "/tmp/fake-home");
    defer alloc.free(mcp);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/mcp.json", mcp);

    const mcp_credentials_dir = try mcpCredentialsDir(alloc, "/tmp/fake-home");
    defer alloc.free(mcp_credentials_dir);
    try std.testing.expectEqualStrings(
        "/tmp/fake-home/.junket/mcp-credentials",
        mcp_credentials_dir,
    );

    const mcp_credentials = try mcpCredentialsPath(alloc, "/tmp/fake-home");
    defer alloc.free(mcp_credentials);
    try std.testing.expectEqualStrings(
        "/tmp/fake-home/.junket/mcp-credentials/credentials.json",
        mcp_credentials,
    );

    const skills = try managedSkillsDir(alloc, "/tmp/fake-home");
    defer alloc.free(skills);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/skills", skills);

    const mods = try modsDir(alloc, "/tmp/fake-home");
    defer alloc.free(mods);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/mods", mods);

    const auth = try authPath(alloc, "/tmp/fake-home");
    defer alloc.free(auth);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/auth.json", auth);

    const chatgpt_auth = try chatgptAuthPath(alloc, "/tmp/fake-home");
    defer alloc.free(chatgpt_auth);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/chatgpt-auth.json", chatgpt_auth);

    const google_auth = try googleAuthPath(alloc, "/tmp/fake-home");
    defer alloc.free(google_auth);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/google-auth.json", google_auth);

    const api_key = try apiKeyPath(alloc, "/tmp/fake-home");
    defer alloc.free(api_key);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/api-key", api_key);

    const gemini_api_key = try geminiApiKeyPath(alloc, "/tmp/fake-home");
    defer alloc.free(gemini_api_key);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/gemini-api-key", gemini_api_key);

    const sessions = try sessionsDir(alloc, "/tmp/fake-home");
    defer alloc.free(sessions);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/sessions", sessions);

    const history = try promptHistoryPath(alloc, "/tmp/fake-home");
    defer alloc.free(history);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/history.jsonl", history);

    const backups = try backupsDir(alloc, "/tmp/fake-home");
    defer alloc.free(backups);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/backups", backups);

    const logs = try logsDir(alloc, "/tmp/fake-home");
    defer alloc.free(logs);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/logs", logs);

    const trace = try traceLogPath(alloc, "/tmp/fake-home");
    defer alloc.free(trace);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/logs/trace.log", trace);

    const recordings = try recordingsDir(alloc, "/tmp/fake-home");
    defer alloc.free(recordings);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/recordings", recordings);

    const review_records = try reviewRecordsDir(alloc, "/tmp/fake-home");
    defer alloc.free(review_records);
    try std.testing.expectEqualStrings("/tmp/fake-home/.junket/review-records", review_records);
}

test "JUNKET_HOME moves every profile path and how messages name it" {
    const alloc = std.testing.allocator;
    defer fx_home = null;

    try std.testing.expectEqualStrings("~/.junket", displayRoot());
    try std.testing.expectEqualStrings("/tmp/fake-home", rootParent("/tmp/fake-home"));
    try std.testing.expectEqualStrings(".junket", rootName());
    try std.testing.expectEqualStrings("back up ~/.junket/sessions", displayText("back up ~/.junket/sessions"));
    try useFxHome("", null);
    try std.testing.expect(!fxHomeActive());
    try std.testing.expectError(error.FxHomeNotAbsolute, useFxHome("profiles/work", null));
    try std.testing.expectError(error.FxHomeIsRoot, useFxHome("///", null));
    try std.testing.expectError(error.FxHomeIsHome, useFxHome("/Users/me/", "/Users/me"));
    try std.testing.expect(!fxHomeActive());

    try useFxHome("/tmp/fx-profile/", "/Users/me");
    try std.testing.expectEqualStrings("/tmp", fxHomeParent().?);
    try std.testing.expect(fxHomeActive());
    try std.testing.expectEqualStrings("$JUNKET_HOME", displayRoot());
    try std.testing.expectEqualStrings(
        "back up $JUNKET_HOME/sessions, or $JUNKET_HOME/backups",
        displayText("back up ~/.junket/sessions, or ~/.junket/backups"),
    );
    var buffer: [64]u8 = undefined;
    var writer: std.Io.Writer = .fixed(&buffer);
    try writeDisplayText(&writer, "edit ~/.junket/settings.json");
    try std.testing.expectEqualStrings("edit $JUNKET_HOME/settings.json", writer.buffered());
    try std.testing.expectEqualStrings("/tmp", rootParent("/tmp/fake-home"));
    try std.testing.expectEqualStrings("fx-profile", rootName());

    const root = try rootDir(alloc, "/tmp/fake-home");
    defer alloc.free(root);
    try std.testing.expectEqualStrings("/tmp/fx-profile", root);
    const settings = try settingsPath(alloc, "/tmp/fake-home");
    defer alloc.free(settings);
    try std.testing.expectEqualStrings("/tmp/fx-profile/settings.json", settings);
    const trace = try traceLogPath(alloc, "/tmp/fake-home");
    defer alloc.free(trace);
    try std.testing.expectEqualStrings("/tmp/fx-profile/logs/trace.log", trace);
    const mods = try modsDir(alloc, "/tmp/fake-home");
    defer alloc.free(mods);
    try std.testing.expectEqualStrings("/tmp/fx-profile/mods", mods);

    try useFxHome("/fx", null);
    try std.testing.expectEqualStrings("/", rootParent("/tmp/fake-home"));
    try std.testing.expectEqualStrings("fx", rootName());
}

test "file index folder follows JUNKET_HOME" {
    const alloc = std.testing.allocator;
    defer resetFxHomeForTest();

    resetFxHomeForTest();
    const default_dir = try fileIndexDir(alloc, "/home/u");
    defer alloc.free(default_dir);
    try std.testing.expectEqualStrings("/home/u/.junket/file-index", default_dir);

    try useFxHome("/tmp/fx-profile", "/home/u");
    const moved_dir = try fileIndexDir(alloc, "/home/u");
    defer alloc.free(moved_dir);
    try std.testing.expectEqualStrings("/tmp/fx-profile/file-index", moved_dir);
}

test "agent profiles and host records follow JUNKET_HOME" {
    const alloc = std.testing.allocator;
    defer resetFxHomeForTest();

    resetFxHomeForTest();
    const default_agents = try agentsDir(alloc, "/h");
    defer alloc.free(default_agents);
    try std.testing.expectEqualStrings("/h/.junket/agents", default_agents);
    const default_hosts = try hostsDir(alloc, "/h");
    defer alloc.free(default_hosts);
    try std.testing.expectEqualStrings("/h/.junket/hosts", default_hosts);

    try useFxHome("/tmp/fx-profile", "/h");
    const moved_agents = try agentsDir(alloc, "/h");
    defer alloc.free(moved_agents);
    try std.testing.expectEqualStrings("/tmp/fx-profile/agents", moved_agents);
    const moved_hosts = try hostsDir(alloc, "/h");
    defer alloc.free(moved_hosts);
    try std.testing.expectEqualStrings("/tmp/fx-profile/hosts", moved_hosts);
}
