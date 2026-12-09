const std = @import("std");
const testing_allocator = @import("../shared/testing_allocator.zig");
const testing_listener = @import("../shared/testing_listener.zig");
const builtin = @import("builtin");
const chatgpt_session = @import("chatgpt_session.zig");
const google_session = @import("google_session.zig");
const grok_session = @import("grok_session.zig");
const debug_trace = @import("../shared/debug_trace.zig");
const display_width = @import("../shared/display_width.zig");
const host = @import("../hosts/host.zig");
const host_target = @import("../hosts/target.zig");
const io_mod = @import("../shared/io.zig");
const oauth = @import("oauth.zig");
const oauth_session = @import("oauth_session.zig");
const oauth_transport = @import("oauth_transport.zig");
const pending_revocation = @import("pending_revocation.zig");
const secret = @import("secret.zig");
const text_utils = @import("../shared/text_utils.zig");
const terminal_env = @import("../shared/terminal_env.zig");
const terminal_hangup = @import("../shared/terminal_hangup.zig");
const fake_gateway = if (builtin.is_test)
    @import("../gateway/provider_bundle_testing.zig")
else
    struct {};
const test_vt = if (builtin.is_test)
    @import("../terminal/engine.zig")
else
    struct {};

const Allocator = std.mem.Allocator;
const poll_wait_slice_ms: u64 = 100;
pub const poll_request_timeout_ms: i64 = 15_000;
const max_poll_interval_ms = std.math.maxInt(u64) / std.time.ns_per_ms;

pub const LoginError = error{
    LoginTimedOut,
    NoSession,
    SessionChanged,
    NoRefreshToken,
};

const LogoutError = error{SessionDeleteFailed};

pub const remote_revocation_warning = "Warning: signed out locally, but the remote session could not be revoked.";
/// `remote_revocation_warning`, when the session's tokens are kept and junket
/// revokes them later (`pending_revocation`).
pub const remote_revocation_retry_warning = remote_revocation_warning ++ " " ++ pending_revocation.retry_later ++ ".";

pub const LogoutResult = struct {
    session_deleted: bool = false,
    local_durability_failed: bool = false,
    remote_revocation_failed: bool = false,
    /// The unconfirmed revocation's tokens are kept, and junket revokes them later.
    retry_kept: bool = false,
};

pub const SignInState = enum {
    idle,
    polling,
    succeeded,
    failed,
    cancelled,
};

pub const SignInSnapshot = struct {
    state: SignInState = .idle,
    /// The flow is polling but its device code is still being requested.
    preparing: bool = false,
    verification_uri: []const u8 = "",
    verification_uri_complete: ?[]const u8 = null,
    user_code: []const u8 = "",
    accepts_manual_code: bool = false,
};

pub const max_manual_code_bytes: usize = 4096;

pub const SignInCompletion = union(enum) {
    chatgpt: chatgpt_session.Session,
    grok: grok_session.Session,
    google: google_session.Account,

    pub fn deinit(self: *SignInCompletion, alloc: Allocator) void {
        switch (self.*) {
            .chatgpt => |*session| session.deinit(alloc),
            .grok => |*session| session.deinit(alloc),
            .google => |*account| account.deinit(alloc),
        }
        self.* = undefined;
    }

    pub fn take(self: *SignInCompletion) SignInCompletion {
        const completion = self.*;
        self.* = undefined;
        return completion;
    }
};

pub const SignInTransition = union(enum) {
    none,
    succeeded: SignInCompletion,
    failed: anyerror,
    cancelled,
};

pub const PreparedLogin = struct {
    metadata: oauth.Metadata,
    device: oauth.DeviceAuthorization,
    client_id: []u8,

    pub fn deinit(self: *PreparedLogin, alloc: Allocator) void {
        self.metadata.deinit(alloc);
        self.device.deinit(alloc);
        alloc.free(self.client_id);
        self.* = undefined;
    }
};

pub const BrowserPreparedOptions = struct {
    issuer: []const u8,
    authorization_endpoint_suffix: []const u8,
    /// Ownership transfers to the returned login on success.
    token_endpoint: []u8,
    /// Ownership transfers to the returned login on success.
    verification_uri: []u8,
    client_id: []const u8,
    expires_in: i64,
};

/// Builds the device-shaped storage used by browser OAuth flows. On failure,
/// caller-owned option fields remain owned by the caller.
pub fn prepareBrowserLogin(
    alloc: Allocator,
    options: BrowserPreparedOptions,
) !PreparedLogin {
    const issuer = try alloc.dupe(u8, options.issuer);
    errdefer alloc.free(issuer);
    const authorization_endpoint = try alloc.print(
        "{s}{s}",
        .{
            std.mem.trimEnd(u8, options.issuer, "/"),
            options.authorization_endpoint_suffix,
        },
    );
    errdefer alloc.free(authorization_endpoint);
    const device_code = try alloc.dupe(u8, "");
    errdefer secret.zeroAndFree(alloc, device_code);
    const user_code = try alloc.dupe(u8, "");
    errdefer alloc.free(user_code);
    const client_id = try alloc.dupe(u8, options.client_id);
    errdefer alloc.free(client_id);

    return .{
        .metadata = .{
            .issuer = issuer,
            .device_authorization_endpoint = authorization_endpoint,
            .token_endpoint = options.token_endpoint,
        },
        .device = .{
            .device_code = device_code,
            .user_code = user_code,
            .verification_uri = options.verification_uri,
            .expires_in = options.expires_in,
            .interval = 1,
        },
        .client_id = client_id,
    };
}

pub const CompleteSignInFn = *const fn (
    ?*anyopaque,
    Allocator,
    oauth_transport.Provider,
    []const u8,
    []const u8,
    *oauth.TokenSet,
) anyerror!SignInCompletion;
pub const SaveSignInFn = *const fn (?*anyopaque, Allocator, SignInCompletion) anyerror!void;
pub const FinishSignInFn = *const fn (?*anyopaque, Allocator, bool) void;
pub const DeinitSignInContextFn = *const fn (?*anyopaque, Allocator) void;
pub const SubmitManualCodeFn = *const fn (?*anyopaque, Allocator, []const u8) anyerror!void;

pub const SignInRuntimeDeps = struct {
    ctx: ?*anyopaque = null,
    deinit_ctx: ?DeinitSignInContextFn = null,
    oauth_transport: oauth_transport.Provider = oauth_transport.unavailable_provider,
    poll: LoginPollDeps = .{},
    /// Every provider that starts a browser sign-in replaces these; the
    /// defaults only make an unused runtime well formed.
    complete: CompleteSignInFn = unconfiguredComplete,
    save: SaveSignInFn = unconfiguredSave,
    finish: ?FinishSignInFn = null,
    submit_manual_code: ?SubmitManualCodeFn = null,
};

fn unconfiguredComplete(
    _: ?*anyopaque,
    _: Allocator,
    _: oauth_transport.Provider,
    _: []const u8,
    _: []const u8,
    _: *oauth.TokenSet,
) anyerror!SignInCompletion {
    return error.SignInDepsUnconfigured;
}

fn unconfiguredSave(_: ?*anyopaque, _: Allocator, _: SignInCompletion) anyerror!void {
    return error.SignInDepsUnconfigured;
}

/// The tokens of a sign-in that junket dropped after a cancel or a failed
/// completion. The provider granted them, so the caller revokes them. Every
/// field is owned.
pub const DiscardedSignIn = struct {
    access_token: []u8,
    refresh_token: ?[]u8,
    /// The junket login's issuer, or empty for a subscription.
    issuer: []u8,
    client_id: []u8,

    pub fn copy(alloc: Allocator, access_token: []const u8, refresh_token: ?[]const u8, issuer: []const u8, client_id: []const u8) Allocator.Error!DiscardedSignIn {
        const access = try alloc.dupe(u8, access_token);
        errdefer secret.zeroAndFree(alloc, access);
        const refresh = if (refresh_token) |value| try alloc.dupe(u8, value) else null;
        errdefer if (refresh) |value| secret.zeroAndFree(alloc, value);
        const owned_issuer = try alloc.dupe(u8, issuer);
        errdefer alloc.free(owned_issuer);
        return .{ .access_token = access, .refresh_token = refresh, .issuer = owned_issuer, .client_id = try alloc.dupe(u8, client_id) };
    }

    /// The tokens a completion holds.
    fn ofCompletion(alloc: Allocator, completion: *const SignInCompletion) Allocator.Error!?DiscardedSignIn {
        return switch (completion.*) {
            .chatgpt => |session| try copy(alloc, session.access_token, session.refresh_token, "", ""),
            .grok => |session| try copy(alloc, session.access_token, session.refresh_token, "", ""),
            .google => |account| try copy(alloc, account.access_token, account.refresh_token, "", account.client_id),
        };
    }

    /// What `pending_revocation` keeps to revoke these tokens for `source`,
    /// or null when they cannot be revoked: every source needs the refresh
    /// token. The result borrows from `self`.
    pub fn keptTokens(self: *const DiscardedSignIn, source: pending_revocation.Source) ?pending_revocation.Tokens {
        const refresh = self.refresh_token orelse return null;
        return switch (source) {
            .fx_login => .{ .refresh_token = refresh, .access_token = self.access_token, .issuer = self.issuer, .client_id = self.client_id },
            .codex, .grok, .google => .{ .refresh_token = refresh },
            .mcp => null,
        };
    }

    pub fn deinit(self: *DiscardedSignIn, alloc: Allocator) void {
        secret.zeroAndFree(alloc, self.access_token);
        if (self.refresh_token) |value| secret.zeroAndFree(alloc, value);
        alloc.free(self.issuer);
        alloc.free(self.client_id);
        self.* = undefined;
    }
};

pub const SignInRuntime = struct {
    const Self = @This();

    mutex: std.Io.Mutex = .init,
    state_changed: std.Io.Condition = .init,
    thread: ?std.Thread = null,
    cancel_requested: std.atomic.Value(bool) = .init(false),
    state: SignInState = .idle,
    flow: ?PreparedLogin = null,
    completion: ?SignInCompletion = null,
    failure: ?anyerror = null,
    poll_state: ?LoginPollState = null,
    deps: SignInRuntimeDeps = .{},
    /// Set once when a device code requested on the worker becomes ready, so
    /// the input loop can open the browser for it.
    browser_pending: bool = false,
    /// The SHA-256 of the access token the newest sign-in saved, so a request
    /// that waits for this sign-in can tell the login it saved from one another
    /// junket process saved. Guarded by `mutex`.
    saved_token_digest: ?[std.crypto.hash.sha2.Sha256.digest_length]u8 = null,
    /// A token the poll got after a cancel (`LoginPollDeps.granted_after_cancel`).
    /// Only the worker writes it, until `cancel` joins the worker.
    granted_after_cancel: ?oauth.TokenSet = null,
    /// The tokens of the sign-in that a cancel or a failed completion
    /// dropped, until `takeDiscarded`. Only the worker writes it, until
    /// `cancel` or `pollTransition` joins the worker.
    discarded: ?DiscardedSignIn = null,

    /// Whether `token` is the access token the newest sign-in saved.
    pub fn savedToken(self: *Self, token: []const u8) bool {
        self.mutex.lockUncancelable(io_mod.getIo());
        defer self.mutex.unlock(io_mod.getIo());
        const saved = self.saved_token_digest orelse return false;
        const digest = tokenDigest(token);
        return std.mem.eql(u8, &saved, &digest);
    }

    /// Returns true once after the worker publishes a device code.
    pub fn takeBrowserPending(self: *Self) bool {
        self.mutex.lockUncancelable(io_mod.getIo());
        defer self.mutex.unlock(io_mod.getIo());
        const pending = self.browser_pending;
        self.browser_pending = false;
        return pending;
    }

    pub fn startPrepared(
        self: *Self,
        alloc: Allocator,
        prepared: PreparedLogin,
        deps: SignInRuntimeDeps,
    ) !bool {
        return self.startPreparedWithMode(alloc, prepared, deps, host_target.is_wasm);
    }

    fn startPreparedCooperative(
        self: *Self,
        alloc: Allocator,
        prepared: PreparedLogin,
        deps: SignInRuntimeDeps,
    ) !bool {
        return self.startPreparedWithMode(alloc, prepared, deps, true);
    }

    /// Starts the flow for a browser login the caller already prepared, then
    /// polls for its device code.
    fn startPreparedWithMode(
        self: *Self,
        alloc: Allocator,
        prepared: PreparedLogin,
        deps: SignInRuntimeDeps,
        comptime cooperative: bool,
    ) !bool {
        const poll_state = if (cooperative)
            LoginPollState.init(deps.poll, prepared.device) catch |err| {
                releasePrepared(alloc, prepared);
                if (deps.deinit_ctx) |deinit_ctx| deinit_ctx(deps.ctx, alloc);
                return err;
            }
        else
            null;
        self.mutex.lockUncancelable(io_mod.getIo());
        if (self.thread != null or self.state == .polling or self.completion != null) {
            self.mutex.unlock(io_mod.getIo());
            releasePrepared(alloc, prepared);
            if (deps.deinit_ctx) |deinit_ctx| deinit_ctx(deps.ctx, alloc);
            return false;
        }
        self.dropDiscarded(alloc);
        self.state = .polling;
        self.failure = null;
        self.flow = prepared;
        self.browser_pending = false;
        self.saved_token_digest = null;
        self.poll_state = poll_state;
        self.deps = deps;
        self.deps.poll.cancel_flag = &self.cancel_requested;
        self.deps.poll.granted_after_cancel = &self.granted_after_cancel;
        self.cancel_requested.store(false, .seq_cst);
        self.mutex.unlock(io_mod.getIo());

        if (cooperative) return true;
        self.thread = std.Thread.spawn(.{}, workerMain, .{ self, alloc }) catch |err| {
            self.mutex.lockUncancelable(io_mod.getIo());
            self.state = .idle;
            self.mutex.unlock(io_mod.getIo());
            self.clearFlow(alloc);
            return err;
        };
        return true;
    }

    pub fn cancel(self: *Self, alloc: Allocator) bool {
        self.cancel_requested.store(true, .seq_cst);
        self.mutex.lockUncancelable(io_mod.getIo());
        const cancelled = self.state == .polling;
        if (cancelled) {
            self.state = .cancelled;
            self.state_changed.broadcast(io_mod.getIo());
        }
        const thread = self.thread;
        self.thread = null;
        self.mutex.unlock(io_mod.getIo());

        if (comptime !host_target.is_wasm) {
            if (thread) |handle| handle.join();
        }
        self.clearFlow(alloc);
        return cancelled;
    }

    pub fn deinit(self: *Self, alloc: Allocator) void {
        _ = self.cancel(alloc);
        if (self.completion) |*selection| selection.deinit(alloc);
        self.completion = null;
        self.dropDiscarded(alloc);
        self.failure = null;
        self.state = .idle;
    }

    /// Hands over the tokens of the sign-in that a cancel or a failed
    /// completion dropped, for the caller to revoke. Call it after `cancel`,
    /// which ends the worker.
    pub fn takeDiscarded(self: *Self) ?DiscardedSignIn {
        const discarded = self.discarded;
        self.discarded = null;
        return discarded;
    }

    /// Keeps the tokens of the sign-in that a cancel or a failed completion
    /// dropped, without a lease, so the next `junket login`, `junket logout`, or TUI
    /// start revokes them. For a caller that exits next, such as a CLI
    /// sign-in. Call it after `cancel`.
    pub fn keepDiscarded(self: *Self, alloc: Allocator, source: pending_revocation.Source) void {
        var discarded = self.takeDiscarded() orelse return;
        defer discarded.deinit(alloc);
        if (comptime host_target.is_wasm) return;
        const tokens = discarded.keptTokens(source) orelse {
            debug_trace.logf("auth", "dropped sign-in tokens not kept source={t} reason=unrevocable", .{source});
            return;
        };
        const kept = pending_revocation.keepUnleased(alloc, source, tokens);
        debug_trace.logf("auth", "dropped sign-in tokens kept to revoke later source={t} kept={}", .{ source, kept });
    }

    fn dropDiscarded(self: *Self, alloc: Allocator) void {
        if (self.granted_after_cancel) |*token| token.deinit(alloc);
        self.granted_after_cancel = null;
        if (self.discarded) |*discarded| {
            debug_trace.logf("auth", "sign-in dropped granted tokens reason=not_taken", .{});
            discarded.deinit(alloc);
        }
        self.discarded = null;
    }

    /// Keeps a copy of a token set's secrets that a cancel or a failed
    /// completion dropped, for the caller to revoke. On the worker.
    fn keepDiscardedToken(self: *Self, alloc: Allocator, flow: *const PreparedLogin, token: *const oauth.TokenSet) void {
        if (self.discarded != null or token.access_token.len == 0) return;
        self.discarded = DiscardedSignIn.copy(alloc, token.access_token, token.refresh_token, flow.metadata.issuer, flow.client_id) catch {
            debug_trace.logf("auth", "sign-in dropped granted tokens it did not save reason=out_of_memory", .{});
            return;
        };
        debug_trace.logf("auth", "sign-in kept granted tokens it did not save to revoke them", .{});
    }

    /// `keepDiscardedToken` for a completion, which holds the tokens once
    /// the provider's completion took them out of the token set.
    fn keepDiscardedCompletion(self: *Self, alloc: Allocator, completion: *const SignInCompletion) void {
        if (self.discarded != null) return;
        self.discarded = DiscardedSignIn.ofCompletion(alloc, completion) catch {
            debug_trace.logf("auth", "sign-in dropped granted tokens after cancel reason=out_of_memory", .{});
            return;
        };
        if (self.discarded != null) debug_trace.logf("auth", "sign-in kept granted tokens after cancel to revoke them", .{});
    }

    /// Moves the token the poll got after a cancel into `discarded`.
    fn keepGrantedAfterCancel(self: *Self, alloc: Allocator, flow: *const PreparedLogin) void {
        var token = self.granted_after_cancel orelse return;
        self.granted_after_cancel = null;
        defer token.deinit(alloc);
        self.keepDiscardedToken(alloc, flow, &token);
    }

    pub fn snapshot(self: *const Self) SignInSnapshot {
        const mutable = @constCast(self);
        mutable.mutex.lockUncancelable(io_mod.getIo());
        defer mutable.mutex.unlock(io_mod.getIo());
        const flow = self.flow orelse return .{
            .state = self.state,
            .preparing = self.state == .polling,
        };
        return .{
            .state = self.state,
            .verification_uri = flow.device.verification_uri,
            .verification_uri_complete = flow.device.verification_uri_complete,
            .user_code = flow.device.user_code,
            .accepts_manual_code = self.deps.submit_manual_code != null,
        };
    }

    pub fn submitManualCode(self: *Self, alloc: Allocator, code: []const u8) !bool {
        self.mutex.lockUncancelable(io_mod.getIo());
        defer self.mutex.unlock(io_mod.getIo());
        if (self.state != .polling) return false;
        const submit = self.deps.submit_manual_code orelse return false;
        try submit(self.deps.ctx, alloc, code);
        return true;
    }

    pub fn browserUrlAlloc(self: *Self, alloc: Allocator) !?[]u8 {
        self.mutex.lockUncancelable(io_mod.getIo());
        defer self.mutex.unlock(io_mod.getIo());
        const flow = self.flow orelse return null;
        const url = flow.device.verification_uri_complete orelse flow.device.verification_uri;
        return try alloc.dupe(u8, url);
    }

    pub fn pollTransition(self: *Self, alloc: Allocator) SignInTransition {
        self.mutex.lockUncancelable(io_mod.getIo());
        const terminal = switch (self.state) {
            .succeeded, .failed, .cancelled => true,
            .idle, .polling => false,
        };
        const thread = if (terminal) self.thread else null;
        if (terminal) self.thread = null;
        self.mutex.unlock(io_mod.getIo());
        if (!terminal) return .none;

        if (comptime !host_target.is_wasm) {
            if (thread) |handle| handle.join();
        }
        self.clearFlow(alloc);

        self.mutex.lockUncancelable(io_mod.getIo());
        defer self.mutex.unlock(io_mod.getIo());
        const state = self.state;
        self.state = .idle;
        return switch (state) {
            .succeeded => blk: {
                const completion = self.completion orelse break :blk .{ .failed = error.LoginCompletionMissing };
                self.completion = null;
                break :blk .{ .succeeded = completion };
            },
            .failed => blk: {
                const failure = self.failure orelse error.OAuthRequestFailed;
                self.failure = null;
                break :blk .{ .failed = failure };
            },
            .cancelled => .cancelled,
            .idle, .polling => .none,
        };
    }

    /// Waits up to `timeout_ms` for the sign-in's next transition. An idle
    /// runtime has none coming, so it returns `error.TimedOut` at once.
    pub fn waitTransitionForTest(self: *Self, alloc: Allocator, timeout_ms: u32) !SignInTransition {
        const io = io_mod.getIo();
        const deadline = std.Io.Clock.Timestamp.fromNow(io, .{
            .clock = .awake,
            .raw = .fromMilliseconds(timeout_ms),
        });
        while (true) {
            const next = self.pollTransition(alloc);
            if (next != .none) return next;
            self.mutex.lockUncancelable(io);
            if (self.state == .idle) {
                self.mutex.unlock(io);
                return error.TimedOut;
            }
            const wait_err: ?anyerror = while (self.state == .polling) {
                const now = std.Io.Clock.Timestamp.now(io, .awake);
                const remaining = now.durationTo(deadline);
                if (remaining.raw.nanoseconds <= 0) break error.TimedOut;
                self.state_changed.waitTimeout(io, &self.mutex, .{ .duration = remaining }) catch |err| switch (err) {
                    error.Timeout => break error.TimedOut,
                    error.Canceled => break error.TimedOut,
                };
            } else null;
            self.mutex.unlock(io);
            if (wait_err) |err| return err;
        }
    }

    /// Polls the prepared flow for its token, through a transport `cancel` can
    /// stop, then completes the sign-in.
    fn workerMain(self: *Self, alloc: Allocator) void {
        defer self.finishAttempt(alloc);
        const flow = if (self.flow) |*prepared| prepared else {
            self.publishFailure(error.LoginFlowMissing);
            return;
        };
        var prompt = BrowserOpenPrompt{ .url = flow.device.verification_uri };
        var token = pollForTokenWithDeps(
            alloc,
            self.deps.oauth_transport,
            flow.metadata,
            flow.client_id,
            flow.device,
            &prompt,
            self.deps.poll,
        ) catch |err| {
            self.keepGrantedAfterCancel(alloc, flow);
            self.publishFailure(err);
            return;
        };
        defer token.deinit(alloc);

        self.completeToken(alloc, &token);
    }

    pub fn pulse(self: *Self, alloc: Allocator) void {
        if (comptime !host_target.is_wasm) return;
        self.pulseCooperative(alloc);
    }

    fn pulseCooperative(self: *Self, alloc: Allocator) void {
        if (self.state != .polling) return;
        defer self.finishAttempt(alloc);
        const flow = if (self.flow) |*prepared| prepared else return;
        const poll_state = if (self.poll_state) |*state| state else {
            self.publishFailure(error.LoginPollStateMissing);
            return;
        };
        const step = pollTokenStep(
            alloc,
            self.deps.oauth_transport,
            flow.metadata,
            flow.client_id,
            flow.device,
            self.deps.poll,
            poll_state,
        ) catch |err| {
            self.keepGrantedAfterCancel(alloc, flow);
            self.publishFailure(err);
            return;
        };
        switch (step) {
            .waiting => {},
            .succeeded => |token| {
                var owned = token;
                defer owned.deinit(alloc);
                self.completeToken(alloc, &owned);
            },
        }
    }

    fn completeToken(self: *Self, alloc: Allocator, token: *oauth.TokenSet) void {
        const flow = if (self.flow) |*prepared| prepared else {
            self.publishFailure(error.LoginFlowMissing);
            return;
        };
        if (self.cancel_requested.load(.seq_cst)) {
            debug_trace.logf("auth", "sign-in discarded token after cancel", .{});
            self.keepDiscardedToken(alloc, flow, token);
            return;
        }
        var transport: oauth_transport.Cancellable = .{ .inner = self.deps.oauth_transport, .cancel_flag = &self.cancel_requested };
        var completion = self.deps.complete(
            self.deps.ctx,
            alloc,
            transport.provider(),
            flow.metadata.issuer,
            flow.client_id,
            token,
        ) catch |err| {
            // A completion that fails before it takes the tokens, such as an
            // account lookup that fails or a cancel stops, leaves the granted
            // tokens in `token`: nothing saves them, so they are kept for the
            // caller to revoke.
            self.keepDiscardedToken(alloc, flow, token);
            self.publishFailure(err);
            return;
        };
        var taken = false;
        defer if (!taken) completion.deinit(alloc);

        self.mutex.lockUncancelable(io_mod.getIo());
        defer self.mutex.unlock(io_mod.getIo());
        if (self.state != .polling or self.cancel_requested.load(.seq_cst)) {
            debug_trace.logf("auth", "sign-in discarded session after cancel state={t}", .{self.state});
            self.keepDiscardedCompletion(alloc, &completion);
            return;
        }
        self.deps.save(self.deps.ctx, alloc, completion) catch |err| {
            debug_trace.logf("auth", "sign-in session save failed err={s}", .{@errorName(err)});
            self.failure = signInPersistenceError(err);
            self.state = .failed;
            self.state_changed.broadcast(io_mod.getIo());
            return;
        };
        if (completionAccessToken(&completion)) |access_token| self.saved_token_digest = tokenDigest(access_token);
        self.completion = completion.take();
        taken = true;
        self.state = .succeeded;
        self.state_changed.broadcast(io_mod.getIo());
    }

    fn publishFailure(self: *Self, err: anyerror) void {
        self.mutex.lockUncancelable(io_mod.getIo());
        defer self.mutex.unlock(io_mod.getIo());
        if (self.state != .polling or self.cancel_requested.load(.seq_cst)) {
            debug_trace.logf(
                "auth",
                "sign-in suppressed post-cancel failure err={s} state={t}",
                .{ @errorName(err), self.state },
            );
            return;
        }
        if (err == error.Cancelled) {
            self.state = .cancelled;
            self.state_changed.broadcast(io_mod.getIo());
            return;
        }
        self.failure = err;
        self.state = .failed;
        self.state_changed.broadcast(io_mod.getIo());
    }

    fn clearFlow(self: *Self, alloc: Allocator) void {
        self.finishAttempt(alloc);
        self.mutex.lockUncancelable(io_mod.getIo());
        var flow = self.flow;
        const deps = self.deps;
        self.flow = null;
        self.poll_state = null;
        self.deps = .{};
        self.browser_pending = false;
        self.mutex.unlock(io_mod.getIo());
        if (flow) |*prepared| prepared.deinit(alloc);
        if (deps.deinit_ctx) |deinit_ctx| deinit_ctx(deps.ctx, alloc);
    }

    // Notify once after persistence, outside the state lock. A disconnected
    // browser cannot turn a committed credential into a failed sign-in.
    fn finishAttempt(self: *Self, alloc: Allocator) void {
        self.mutex.lockUncancelable(io_mod.getIo());
        if (self.state == .polling) {
            self.mutex.unlock(io_mod.getIo());
            return;
        }
        const finish = self.deps.finish;
        self.deps.finish = null;
        const ctx = self.deps.ctx;
        const saved = self.state == .succeeded;
        self.mutex.unlock(io_mod.getIo());
        if (finish) |notify| notify(ctx, alloc, saved);
    }
};

fn releasePrepared(alloc: Allocator, prepared: ?PreparedLogin) void {
    var owned = prepared orelse return;
    owned.deinit(alloc);
}

fn tokenDigest(token: []const u8) [std.crypto.hash.sha2.Sha256.digest_length]u8 {
    var digest: [std.crypto.hash.sha2.Sha256.digest_length]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(token, &digest, .{});
    return digest;
}

/// The access token `completion` saves, or null when it holds no session.
fn completionAccessToken(completion: *const SignInCompletion) ?[]const u8 {
    return switch (completion.*) {
        .chatgpt => |*session| session.access_token,
        .grok => |*session| session.access_token,
        .google => |*account| account.access_token,
    };
}

fn signInPersistenceError(err: anyerror) (Allocator.Error || error{CredentialPersistenceFailed}) {
    return if (err == error.OutOfMemory) error.OutOfMemory else error.CredentialPersistenceFailed;
}

pub fn logout(
    alloc: Allocator,
    transport: oauth_transport.Provider,
    before_revocation: ?oauth.BeforeRevocation,
) !LogoutResult {
    var local = try logoutLocally(alloc);
    defer if (local.session) |*session| session.deinit(alloc);
    var result = local.result;
    if (local.session) |session| {
        if (before_revocation) |notice| notice.run(notice.context);
        revokeLoggedOutSession(alloc, transport, session) catch |err| {
            result.remote_revocation_failed = true;
            result.retry_kept = local.kept != null and pending_revocation.retryable(err);
            if (local.kept != null and !result.retry_kept) pending_revocation.forget(alloc, .fx_login, session.refresh_token);
            return result;
        };
        if (local.kept != null) pending_revocation.forget(alloc, .fx_login, session.refresh_token);
    }
    return result;
}

/// The outcome of deleting the saved junket login session, with the deleted
/// session kept so its tokens can still be revoked.
pub const LocalLogout = struct {
    result: LogoutResult = .{},
    /// Owned by the caller when set; release it with `Session.deinit` using
    /// the allocator passed to `logoutLocally`.
    session: ?oauth_session.Session = null,
    /// The lease this junket holds on `session`'s tokens, kept to revoke later
    /// (`pending_revocation`), while it sends the revocation; null when they
    /// were not kept. Forget them once the revocation is confirmed.
    kept: ?pending_revocation.Lease = null,
};

/// Deletes the saved junket login session without contacting the issuer. Revoke
/// the returned session with `revokeLoggedOutSession`, then release it.
pub fn logoutLocally(alloc: Allocator) LogoutError!LocalLogout {
    var session: ?oauth_session.Session = null;
    var session_load_failed = false;
    var kept: ?pending_revocation.Lease = null;
    const delete_result = blk: {
        var mutation = (oauth_session.beginExistingMutation() catch {
            return LogoutError.SessionDeleteFailed;
        }) orelse return .{};
        defer mutation.deinit();
        session = mutation.load(alloc) catch |err| switch (err) {
            error.InvalidAuthSession => null,
            else => load: {
                session_load_failed = true;
                break :load null;
            },
        };
        // Kept before the login is deleted, so a revocation that never
        // completes still leaves the tokens for a later retry.
        if (session) |loaded| kept = pending_revocation.keep(alloc, .fx_login, keptTokens(loaded));
        const deleted = mutation.delete(alloc) catch oauth_session.DeleteResult{
            .local_cleanup_failed = true,
        };
        // Signing out forgets the team junket kept for the next sign-in.
        if (mutation.forgetTeam()) |forgotten| {
            if (forgotten) debug_trace.logf("auth", "kept team forgotten reason=logout", .{});
        } else |err| {
            debug_trace.logf("auth", "kept team not forgotten err={s}", .{@errorName(err)});
        }
        break :blk deleted;
    };
    if (kept != null and !delete_result.session_deleted) {
        // The login is still saved, so its tokens must not be revoked later.
        pending_revocation.forget(alloc, .fx_login, session.?.refresh_token);
        kept = null;
    }
    return .{
        .result = .{
            .session_deleted = delete_result.session_deleted,
            .local_durability_failed = delete_result.local_cleanup_failed,
            .remote_revocation_failed = session_load_failed,
        },
        .session = session,
        .kept = kept,
    };
}

fn keptTokens(session: oauth_session.Session) pending_revocation.Tokens {
    return .{
        .refresh_token = session.refresh_token,
        .access_token = session.access_token,
        .issuer = session.issuer,
        .client_id = session.client_id,
    };
}

/// Revokes the junket login sign-outs that earlier logouts kept because the
/// issuer did not confirm them (`pending_revocation.retry`).
pub fn retryKeptSignOuts(
    alloc: Allocator,
    transport: oauth_transport.Provider,
    before_revocation: ?oauth.BeforeRevocation,
) pending_revocation.RetryOutcome {
    return pending_revocation.retry(alloc, .fx_login, .{ .context = &transport, .run = revokeKept }, before_revocation);
}

fn revokeKept(context: *const anyopaque, alloc: Allocator, tokens: pending_revocation.Tokens) anyerror!void {
    const transport: *const oauth_transport.Provider = @ptrCast(@alignCast(context));
    if (tokens.access_token.len == 0 or tokens.issuer.len == 0 or tokens.client_id.len == 0) return error.KeptSignOutUnusable;
    return revokeTokens(alloc, transport.*, tokens.issuer, tokens.client_id, tokens.refresh_token, tokens.access_token);
}

/// Revokes a signed-out session's refresh and access tokens at its issuer.
pub fn revokeLoggedOutSession(
    alloc: Allocator,
    transport: oauth_transport.Provider,
    session: oauth_session.Session,
) !void {
    return revokeTokens(alloc, transport, session.issuer, session.client_id, session.refresh_token, session.access_token);
}

fn revokeTokens(
    alloc: Allocator,
    transport: oauth_transport.Provider,
    issuer: []const u8,
    client_id: []const u8,
    refresh_token: []const u8,
    access_token: []const u8,
) !void {
    var metadata = try oauth.discover(alloc, transport, issuer);
    defer metadata.deinit(alloc);
    const endpoint = metadata.revocation_endpoint orelse return error.RevocationEndpointMissing;
    try oauth_session.validateE2EEndpoint(issuer, endpoint);
    const refresh_result = oauth.revokeToken(
        alloc,
        transport,
        endpoint,
        client_id,
        refresh_token,
        .refresh_token,
    );
    const access_result = oauth.revokeToken(
        alloc,
        transport,
        endpoint,
        client_id,
        access_token,
        .access_token,
    );
    try refresh_result;
    try access_result;
}

fn pollForTokenWithPrompt(
    alloc: Allocator,
    transport: oauth_transport.Provider,
    metadata: oauth.Metadata,
    client_id: []const u8,
    device: oauth.DeviceAuthorization,
    prompt: *BrowserOpenPrompt,
    url_opener: host.UrlOpener,
) !oauth.TokenSet {
    // The CLI owns this process's stdin and stdout, so only this wait checks
    // them for a hang-up and reads Enter from stdin; a `SignInRuntime` worker
    // keeps the defaults, which never read process stdio.
    return pollForTokenWithDeps(alloc, transport, metadata, client_id, device, prompt, .{
        .url_opener = url_opener,
        .terminal_hung_up = if (host_target.is_wasm) unavailableTerminalHungUp else realTerminalHungUp,
        .wait_for_enter = if (host_target.is_wasm) unavailableWaitForEnter else realWaitForEnter,
    });
}

pub const LoginPollDeps = struct {
    ctx: ?*anyopaque = null,
    now_ms: *const fn (?*anyopaque) i64 = realNowMs,
    poll_device_token: *const fn (
        ?*anyopaque,
        Allocator,
        oauth_transport.Provider,
        oauth.Metadata,
        []const u8,
        []const u8,
        *std.atomic.Value(bool),
        std.Io.Clock.Timestamp,
    ) anyerror!oauth.PollResult = realPollDeviceToken,
    sleep_ms: *const fn (?*anyopaque, u64) void = realSleepMs,
    terminal_hung_up: *const fn (?*anyopaque) error{TerminalHungUp}!void = unavailableTerminalHungUp,
    wait_for_enter: *const fn (?*anyopaque, u64) error{TerminalHungUp}!bool = unavailableWaitForEnter,
    url_opener: host.UrlOpener = host.unavailable_url_opener,
    is_cancelled: *const fn (?*anyopaque) bool = neverCancelled,
    cancel_flag: ?*std.atomic.Value(bool) = null,
    request_timeout_ms: i64 = poll_request_timeout_ms,
    /// Where a token the provider granted after a cancel goes, so its owner
    /// can revoke it. Null drops it.
    granted_after_cancel: ?*?oauth.TokenSet = null,
};

const LoginPollState = struct {
    expires_at_ms: i64,
    interval_ms: u64,
    next_poll_at_ms: i64,

    fn init(deps: LoginPollDeps, device: oauth.DeviceAuthorization) !LoginPollState {
        const now_ms = deps.now_ms(deps.ctx);
        return .{
            .expires_at_ms = try oauth.expiryTimestampMs(now_ms, device.expires_in),
            .interval_ms = try poll_interval_ms(device.interval),
            .next_poll_at_ms = now_ms,
        };
    }

    fn scheduleNext(self: *LoginPollState, now_ms: i64) !void {
        const interval_ms = std.math.cast(i64, self.interval_ms) orelse
            return oauth.OAuthError.InvalidOAuthResponse;
        self.next_poll_at_ms = std.math.add(i64, now_ms, interval_ms) catch
            return oauth.OAuthError.InvalidOAuthResponse;
    }

    fn waitMs(self: LoginPollState, now_ms: i64) u64 {
        if (now_ms >= self.next_poll_at_ms) return 0;
        return @intCast(self.next_poll_at_ms - now_ms);
    }
};

const LoginPollStep = union(enum) {
    waiting,
    succeeded: oauth.TokenSet,
};

fn pollForTokenWithDeps(
    alloc: Allocator,
    transport: oauth_transport.Provider,
    metadata: oauth.Metadata,
    client_id: []const u8,
    device: oauth.DeviceAuthorization,
    prompt: *BrowserOpenPrompt,
    deps: LoginPollDeps,
) !oauth.TokenSet {
    var state = try LoginPollState.init(deps, device);
    while (true) {
        switch (try pollTokenStep(alloc, transport, metadata, client_id, device, deps, &state)) {
            .succeeded => |token| return token,
            .waiting => {
                const wait_ms = state.waitMs(deps.now_ms(deps.ctx));
                if (wait_ms > 0) try waitBetweenPolls(alloc, prompt, deps, wait_ms);
            },
        }
    }
}

fn pollTokenStep(
    alloc: Allocator,
    transport: oauth_transport.Provider,
    metadata: oauth.Metadata,
    client_id: []const u8,
    device: oauth.DeviceAuthorization,
    deps: LoginPollDeps,
    state: *LoginPollState,
) !LoginPollStep {
    const now_ms = deps.now_ms(deps.ctx);
    if (now_ms >= state.expires_at_ms) return LoginError.LoginTimedOut;
    if (pollCancelled(deps)) return error.Cancelled;
    if (now_ms < state.next_poll_at_ms) return .waiting;

    var local_cancel_flag = std.atomic.Value(bool).init(false);
    const cancel_flag = deps.cancel_flag orelse &local_cancel_flag;
    const deadline = std.Io.Clock.Timestamp.fromNow(io_mod.getIo(), .{
        .clock = .awake,
        .raw = .fromMilliseconds(deps.request_timeout_ms),
    });
    switch (try deps.poll_device_token(
        deps.ctx,
        alloc,
        transport,
        metadata,
        client_id,
        device.device_code,
        cancel_flag,
        deadline,
    )) {
        .success => |token| {
            if (pollCancelled(deps)) {
                var owned = token;
                if (deps.granted_after_cancel) |slot| {
                    if (slot.* == null) {
                        slot.* = owned;
                        debug_trace.logf("auth", "sign-in poll kept granted token after cancel to revoke it", .{});
                        return error.Cancelled;
                    }
                }
                owned.deinit(alloc);
                debug_trace.logf("auth", "sign-in poll discarded granted token after cancel", .{});
                return error.Cancelled;
            }
            return .{ .succeeded = token };
        },
        .pending => {},
        .slow_down => {
            state.interval_ms = std.math.add(u64, state.interval_ms, 5 * std.time.ms_per_s) catch
                return oauth.OAuthError.InvalidOAuthResponse;
            if (state.interval_ms > max_poll_interval_ms) return oauth.OAuthError.InvalidOAuthResponse;
        },
    }
    try state.scheduleNext(deps.now_ms(deps.ctx));
    return .waiting;
}

fn poll_interval_ms(interval_seconds: i64) oauth.OAuthError!u64 {
    const seconds = @max(interval_seconds, 1);
    const signed_interval_ms = std.math.mul(i64, seconds, std.time.ms_per_s) catch
        return oauth.OAuthError.InvalidOAuthResponse;
    const interval_ms = std.math.cast(u64, signed_interval_ms) orelse
        return oauth.OAuthError.InvalidOAuthResponse;
    if (interval_ms > max_poll_interval_ms) return oauth.OAuthError.InvalidOAuthResponse;
    return interval_ms;
}

fn waitBetweenPolls(
    alloc: Allocator,
    prompt: *BrowserOpenPrompt,
    deps: LoginPollDeps,
    interval_ms: u64,
) error{ Cancelled, TerminalHungUp }!void {
    var remaining_ms = interval_ms;
    while (remaining_ms > 0) {
        if (pollCancelled(deps)) return error.Cancelled;
        try deps.terminal_hung_up(deps.ctx);
        const slice_ms = @min(remaining_ms, poll_wait_slice_ms);
        if (prompt.enabled and !prompt.opened) {
            if (try deps.wait_for_enter(deps.ctx, slice_ms)) {
                prompt.opened = true;
                _ = deps.url_opener.open(alloc, prompt.url) catch false;
            }
        } else {
            deps.sleep_ms(deps.ctx, slice_ms);
        }
        remaining_ms -= slice_ms;
    }
    if (pollCancelled(deps)) return error.Cancelled;
}

/// Ends a login wait when the terminal hung up, so junket exits 129 quietly
/// (`tests/tla/cli_hangup/CliHangup.tla` `GoneIsQuiet`). A login passes `null`
/// for stdin while its own stdin reader still reads it, since that reader sees
/// the hang-up itself, and passes stdin once that reader has closed.
pub fn failIfTerminalHungUp(stdin: ?std.posix.fd_t, stdout: std.posix.fd_t) error{TerminalHungUp}!void {
    if (stdin) |fd| {
        if (terminal_hangup.terminalHungUp(fd)) return error.TerminalHungUp;
    }
    if (terminal_hangup.terminalHungUp(stdout)) return error.TerminalHungUp;
}

fn realTerminalHungUp(_: ?*anyopaque) error{TerminalHungUp}!void {
    return failIfTerminalHungUp(std.posix.STDIN_FILENO, std.posix.STDOUT_FILENO);
}

fn unavailableTerminalHungUp(_: ?*anyopaque) error{TerminalHungUp}!void {}

fn pollCancelled(deps: LoginPollDeps) bool {
    if (deps.is_cancelled(deps.ctx)) return true;
    const flag = deps.cancel_flag orelse return false;
    return flag.load(.seq_cst);
}

const BrowserOpenPrompt = struct {
    url: []const u8,
    enabled: bool = false,
    opened: bool = false,

    fn init(url: []const u8) !BrowserOpenPrompt {
        return initFromStdin(url, std.Io.File.stdin());
    }

    /// A stdin that hung up ends the sign-in quietly before a browser can open
    /// (`tests/tla/cli_hangup/CliHangup.tla` `GoneIsQuiet`).
    fn initFromStdin(url: []const u8, stdin: std.Io.File) !BrowserOpenPrompt {
        if (terminal_hangup.terminalHungUp(stdin.handle)) return error.TerminalHungUp;
        const stdin_is_tty = try stdin.isTty(io_mod.getIo());
        return .{
            .url = url,
            .enabled = browserOpenEnabled(io_mod.getenv("JUNKET_NO_OPEN_BROWSER") != null, stdin_is_tty, host.current()),
        };
    }

    fn writeWaitingMessage(self: BrowserOpenPrompt) !void {
        if (self.enabled) {
            try writeStdout("Waiting for authentication. press enter to open this in your browser, or use the URL manually.\n");
        } else {
            try writeStdout("Waiting for authentication...\n");
        }
    }
};

fn browserOpenEnabled(no_open_browser: bool, stdin_is_tty: bool, host_capabilities: host.Capabilities) bool {
    return !no_open_browser and stdin_is_tty and host_capabilities.native_url_open;
}

fn realNowMs(_: ?*anyopaque) i64 {
    return io_mod.milliTimestamp();
}

fn realPollDeviceToken(
    _: ?*anyopaque,
    alloc: Allocator,
    transport: oauth_transport.Provider,
    metadata: oauth.Metadata,
    client_id: []const u8,
    device_code: []const u8,
    cancel_flag: *std.atomic.Value(bool),
    deadline: std.Io.Clock.Timestamp,
) !oauth.PollResult {
    return oauth.pollDeviceTokenBounded(
        alloc,
        transport,
        metadata,
        client_id,
        device_code,
        cancel_flag,
        deadline,
    );
}

fn neverCancelled(_: ?*anyopaque) bool {
    return false;
}

fn realSleepMs(_: ?*anyopaque, ms: u64) void {
    io_mod.sleep(ms *| std.time.ns_per_ms);
}

/// Reads no input, so it sleeps out the wait and reports no Enter. Returning at
/// once would spin `waitBetweenPolls` when a caller enables the prompt without
/// a reader (RULES R3.9).
fn unavailableWaitForEnter(_: ?*anyopaque, timeout_ms: u64) error{TerminalHungUp}!bool {
    realSleepMs(null, timeout_ms);
    return false;
}

fn realWaitForEnter(_: ?*anyopaque, timeout_ms: u64) error{TerminalHungUp}!bool {
    return waitForEnterFrom(
        std.posix.STDIN_FILENO,
        timeout_ms,
        std.posix.poll,
        std.posix.read,
        terminal_hangup.terminalGone,
        terminal_hangup.terminalInputGone,
        io_mod.sleep,
    );
}

/// Waits up to `timeout_ms` for Enter on `fd`. The poll, read, hang-up checks,
/// and sleep are parameters, so a test can script them and count the calls.
fn waitForEnterFrom(
    fd: std.posix.fd_t,
    timeout_ms: u64,
    comptime pollFn: anytype,
    comptime readFn: anytype,
    comptime goneFn: anytype,
    comptime inputGoneFn: anytype,
    comptime sleepFn: anytype,
) error{TerminalHungUp}!bool {
    var fds = [_]std.posix.pollfd{.{ .fd = fd, .events = std.posix.POLL.IN, .revents = 0 }};
    const timeout: i32 = @intCast(@min(timeout_ms, @as(u64, @intCast(std.math.maxInt(i32)))));
    const slice_ns = timeout_ms *| std.time.ns_per_ms;
    const ready = pollFn(&fds, timeout) catch {
        sleepFn(slice_ns);
        return false;
    };
    if (ready == 0) return false;
    if ((fds[0].revents & std.posix.POLL.IN) == 0) {
        // A hang-up with no input: a live terminal waits out its slice, so the wait cannot spin.
        if (inputGoneFn(fd)) return error.TerminalHungUp;
        sleepFn(slice_ns);
        return false;
    }
    var chunk: [512]u8 = undefined;
    while (true) {
        const n = readFn(fd, &chunk) catch |err| {
            if (goneFn(fd, err)) return error.TerminalHungUp;
            sleepFn(slice_ns);
            return false;
        };
        if (n == 0) {
            if (inputGoneFn(fd)) return error.TerminalHungUp;
            return true;
        }
        if (std.mem.findScalar(u8, chunk[0..n], '\n') != null) return true;
    }
}

/// Writes `heading`, then `rows` as a numbered list, and returns the row the
/// person picks with the arrow keys and Enter, or by its number. Returns null
/// on Ctrl+C, Ctrl+D, or Esc, and `error.NotATerminal` when stdin or stdout is
/// not a terminal. The team and provider pickers of `junket login` share it.
pub fn pickRow(alloc: Allocator, heading: []const u8, rows: []const []const u8, default_index: usize) !?usize {
    if (rows.len == 0) return null;
    var raw = try TeamPickerRawMode.enable();
    defer raw.disable();

    try writeStdout(heading);

    var selected = @min(default_index, rows.len - 1);
    // The terminal's width when the rows were last drawn, if they were.
    var drawn_cols: ?usize = null;
    try renderPickerRows(alloc, rows, selected, &drawn_cols);

    while (true) {
        switch (try readTeamPickerKey()) {
            .up => {
                selected = if (selected == 0) rows.len - 1 else selected - 1;
                try renderPickerRows(alloc, rows, selected, &drawn_cols);
            },
            .down => {
                selected = if (selected + 1 == rows.len) 0 else selected + 1;
                try renderPickerRows(alloc, rows, selected, &drawn_cols);
            },
            .enter => return selected,
            .cancel => return null,
            .number => |number| {
                if (number >= 1 and number <= rows.len) return number - 1;
            },
            .ignored => {},
        }
    }
}

fn renderPickerRows(
    alloc: Allocator,
    rows: []const []const u8,
    selected: usize,
    drawn_cols: *?usize,
) !void {
    const cols = terminal_env.stdoutColumns() orelse 80;
    const frame = try pickerFrame(alloc, rows, selected, drawn_cols.*, cols);
    defer alloc.free(frame);
    try writeStdout(frame);
    drawn_cols.* = cols;
}

/// The picker's numbered rows, with `selected` marked, each on one line of
/// `cols` columns (`pickerLine`). After the first frame, whose width
/// `drawn_cols` names, it starts by moving the cursor up over the rows drawn
/// and clearing them. The terminal counts that move in lines: rows drawn
/// wider than `cols` now take more lines each, because a terminal made
/// narrower wraps its lines again, as tmux, iTerm2, Ghostty, and
/// Terminal.app do. The caller owns the returned text.
fn pickerFrame(alloc: Allocator, rows: []const []const u8, selected: usize, drawn_cols: ?usize, cols: usize) Allocator.Error![]u8 {
    var out: std.Io.Writer.Allocating = .init(alloc);
    defer out.deinit();
    if (drawn_cols) |old_cols| {
        var lines: usize = 0;
        for (rows, 0..) |row, i| {
            var head_buf: [32]u8 = undefined;
            lines += pickerLine(&head_buf, row, i, false, old_cols).wrappedLines(cols);
        }
        out.writer.print("\x1b[{d}A\r\x1b[J", .{lines}) catch return error.OutOfMemory;
    }
    for (rows, 0..) |row, i| {
        var head_buf: [32]u8 = undefined;
        const line = pickerLine(&head_buf, row, i, i == selected, cols);
        out.writer.print("\x1b[2K{s}{s}{s}\n", .{ line.head, line.row, if (line.cut) "…" else "" }) catch return error.OutOfMemory;
    }
    return out.toOwnedSlice();
}

/// One picker row as drawn on a line: its number, with "›" on the row
/// picked, then the row's text.
const PickerLine = struct {
    head: []const u8,
    row: []const u8,
    /// Whether the line is cut, and "…" follows it.
    cut: bool,

    /// The lines the row takes on a terminal `cols` columns wide that wraps
    /// it. A character that does not fit in what is left of a line starts
    /// the next one, so a wide one, such as 漢 or an emoji, can leave the
    /// last column of a line empty. A mark that takes no column, such as a
    /// combining accent, stays with the character before it.
    fn wrappedLines(self: PickerLine, cols: usize) usize {
        if (cols == 0) return 1;
        var lines: usize = 1;
        var col: usize = 0;
        for ([_][]const u8{ self.head, self.row, if (self.cut) "…" else "" }) |part| {
            var index: usize = 0;
            while (index < part.len) {
                const unit = display_width.displayUnitAt(part, index);
                index += @max(unit.byte_len, 1);
                if (unit.cell_width == 0) continue;
                if (col > 0 and col + unit.cell_width > cols) {
                    lines += 1;
                    col = 0;
                }
                col += unit.cell_width;
            }
        }
        return lines;
    }
};

/// Row `index` of the picker on a line of `cols` columns, with its number
/// written to `head_buf`. A line too wide is cut, the number too on a
/// terminal only a few columns wide, and "…" ends it. The last column stays
/// empty: a line that fills it leaves the cursor waiting to wrap on some
/// terminals.
fn pickerLine(head_buf: *[32]u8, row: []const u8, index: usize, selected: bool, cols: usize) PickerLine {
    var head: std.Io.Writer = .fixed(head_buf);
    head.print("{s}{d}. ", .{ if (selected) "  › " else "    ", index + 1 }) catch unreachable;
    const full = head.buffered();
    const line_width = cols -| 1;
    if (display_width.visibleWidth(full) + display_width.visibleWidth(row) <= line_width) return .{ .head = full, .row = row, .cut = false };
    if (line_width == 0) return .{ .head = "", .row = "", .cut = false };
    // "…" takes the line's last column.
    const room = line_width - 1;
    const shown_head = display_width.prefixByWidth(full, room);
    return .{
        .head = shown_head,
        .row = display_width.prefixByWidth(row, room - display_width.visibleWidth(shown_head)),
        .cut = true,
    };
}

/// Feeds `frame` to `grid` as a terminal gets it: the tty turns each "\n"
/// into "\r\n".
fn feedPickerFrameForTest(alloc: Allocator, grid: *test_vt.Grid, frame: []const u8) !void {
    const bytes = try std.mem.replaceOwned(u8, alloc, frame, "\n", "\r\n");
    defer alloc.free(bytes);
    try grid.feed(bytes);
}

test "the row picker keeps each row on one line, so Down and Up draw it again in place" {
    const alloc = std.testing.allocator;
    const long = "Labs " ++ text_utils.repeat("x", 600) ++ " (labs)";
    // 315 bytes and 210 columns wide.
    const wide = text_utils.repeat("漢", 105);
    const rows = [_][]const u8{ long, "Beta (beta)", wide };
    var grid = try test_vt.Grid.init(alloc, 80, 10);
    defer grid.deinit();

    // The first frame, then Down, Up, and Up again to the last row.
    for ([_]struct { selected: usize, first: bool }{
        .{ .selected = 0, .first = true },
        .{ .selected = 1, .first = false },
        .{ .selected = 0, .first = false },
        .{ .selected = 2, .first = false },
    }) |step| {
        const frame = try pickerFrame(alloc, &rows, step.selected, if (step.first) null else 80, 80);
        defer alloc.free(frame);
        try feedPickerFrameForTest(alloc, &grid, frame);

        var lines: [4]std.ArrayList(u8) = @splat(.empty);
        defer {
            for (&lines) |*line| line.deinit(alloc);
        }
        for (&lines, 1..) |*line, row| try grid.rowTextTrimmed(@intCast(row), line);
        // One line for each row, with one marker, on the row picked.
        for (lines[0..3], 0..) |line, i| {
            const marker = if (i == step.selected) "  › " else "    ";
            try std.testing.expect(std.mem.startsWith(u8, line.items, marker));
            try std.testing.expect(display_width.visibleWidth(line.items) <= 79);
        }
        try std.testing.expect(std.mem.endsWith(u8, lines[0].items, " 1. Labs " ++ text_utils.repeat("x", 66) ++ "…"));
        try std.testing.expect(std.mem.endsWith(u8, lines[1].items, " 2. Beta (beta)"));
        try std.testing.expect(std.mem.endsWith(u8, lines[2].items, " 3. " ++ text_utils.repeat("漢", 35) ++ "…"));
        try std.testing.expectEqualStrings("", lines[3].items);
    }

    // A terminal wide enough shows the whole row, past 512 bytes.
    const whole = try pickerFrame(alloc, &rows, 0, null, 1000);
    defer alloc.free(whole);
    try std.testing.expect(std.mem.startsWith(u8, whole, "\x1b[2K  › 1. " ++ long ++ "\n"));
}

test "the row picker counts no line for a mark that takes no column, also on a 1-column terminal" {
    // A 2-column character overfills a 1-column line, and the accent after
    // it still belongs to that line.
    const accented: PickerLine = .{ .head = "", .row = "漢\u{0301}", .cut = false };
    try std.testing.expectEqual(@as(usize, 1), accented.wrappedLines(1));
    try std.testing.expectEqual(@as(usize, 1), accented.wrappedLines(2));
    // Each 2-column character takes its own line, with the accent after the
    // first one on the first line.
    const two: PickerLine = .{ .head = "", .row = "漢\u{0301}漢", .cut = false };
    try std.testing.expectEqual(@as(usize, 2), two.wrappedLines(1));
    try std.testing.expectEqual(@as(usize, 2), two.wrappedLines(2));
    // An accent on an ASCII letter at the end of a full line starts no line.
    const ascii: PickerLine = .{ .head = "1. ", .row = "ab\u{0301}", .cut = false };
    try std.testing.expectEqual(@as(usize, 1), ascii.wrappedLines(5));
    try std.testing.expectEqual(@as(usize, 5), ascii.wrappedLines(1));
}

test "the row picker shows a row that fits whole and cuts a row one column longer" {
    const alloc = std.testing.allocator;
    // 20 columns leave 19 for a line, and 12 for a row after "    2. ".
    const rows = [_][]const u8{ "first", "abcdefghijkl", "abcdefghijklm" };
    const frame = try pickerFrame(alloc, &rows, 0, null, 20);
    defer alloc.free(frame);
    try std.testing.expectEqualStrings("\x1b[2K  › 1. first\n\x1b[2K    2. abcdefghijkl\n\x1b[2K    3. abcdefghijk…\n", frame);

    // A terminal that says it has no columns gets empty lines, one a row.
    const none = try pickerFrame(alloc, rows[0..2], 1, 0, 0);
    defer alloc.free(none);
    try std.testing.expectEqualStrings("\x1b[2A\r\x1b[J\x1b[2K\n\x1b[2K\n", none);
}

test "the row picker keeps each row on one line on a terminal of 1 to 12 columns" {
    const alloc = std.testing.allocator;
    // Twelve rows, so the numbers reach two digits. At 1 column each line
    // is empty.
    const rows: [12][]const u8 = @splat("Team (team)");
    var cols: u16 = 1;
    while (cols <= 12) : (cols += 1) {
        var grid = try test_vt.Grid.init(alloc, cols, 20);
        defer grid.deinit();
        // The first frame, then Down.
        for ([_]?usize{ null, cols }, 0..) |drawn, selected| {
            const frame = try pickerFrame(alloc, &rows, selected, drawn, cols);
            defer alloc.free(frame);
            try feedPickerFrameForTest(alloc, &grid, frame);
            try std.testing.expectEqual(@as(u16, rows.len + 1), grid.cursor_row);
            for (1..rows.len + 1) |row| {
                var line: std.ArrayList(u8) = .empty;
                defer line.deinit(alloc);
                try grid.rowTextTrimmed(@intCast(row), &line);
                try std.testing.expect(display_width.visibleWidth(line.items) <= cols - 1);
            }
        }
    }
}

test "the row picker draws again in place after the terminal gets narrower and wraps its rows again" {
    const alloc = std.testing.allocator;
    const rows = [_][]const u8{ text_utils.repeat("A", 120), "Beta (beta)", "Other (other-team)" };
    var wide = try test_vt.Grid.init(alloc, 120, 10);
    defer wide.deinit();
    try wide.feed("Heading\r\n");
    const first = try pickerFrame(alloc, &rows, 0, null, 120);
    defer alloc.free(first);
    try feedPickerFrameForTest(alloc, &wide, first);

    // At 50 columns the terminal wraps the 119-column first row onto three
    // lines; the cursor stays after the rows.
    var narrow = try test_vt.Grid.init(alloc, 50, 10);
    defer narrow.deinit();
    for (1..rows.len + 2) |row| {
        var line: std.ArrayList(u8) = .empty;
        defer line.deinit(alloc);
        try wide.rowTextTrimmed(@intCast(row), &line);
        try narrow.feed(line.items);
        try narrow.feed("\r\n");
    }
    try std.testing.expectEqual(@as(u16, 7), narrow.cursor_row);

    // Down draws the rows again where they were, at 50 columns.
    const down = try pickerFrame(alloc, &rows, 1, 120, 50);
    defer alloc.free(down);
    try feedPickerFrameForTest(alloc, &narrow, down);
    var lines: [5]std.ArrayList(u8) = @splat(.empty);
    defer {
        for (&lines) |*line| line.deinit(alloc);
    }
    for (&lines, 1..) |*line, row| try narrow.rowTextTrimmed(@intCast(row), line);
    try std.testing.expectEqualStrings("Heading", lines[0].items);
    try std.testing.expectEqualStrings("    1. " ++ text_utils.repeat("A", 41) ++ "…", lines[1].items);
    try std.testing.expectEqualStrings("  › 2. Beta (beta)", lines[2].items);
    try std.testing.expectEqualStrings("    3. Other (other-team)", lines[3].items);
    try std.testing.expectEqualStrings("", lines[4].items);
    try std.testing.expectEqual(@as(u16, 5), narrow.cursor_row);
}

test "the row picker draws again in place after a resize when wide characters wrap a line early" {
    const alloc = std.testing.allocator;
    // A 2-column character with 1 column left on a line starts the next,
    // so these rows take a line more than their width divided by the new
    // width, and the last one gets wider.
    const kanji = text_utils.repeat("漢", 100);
    for ([_]struct { row: []const u8, old: u16, new: u16 }{
        .{ .row = kanji, .old = 102, .new = 50 },
        .{ .row = kanji, .old = 80, .new = 26 },
        .{ .row = "A" ++ kanji, .old = 100, .new = 33 },
        .{ .row = text_utils.repeat("🚀", 100), .old = 80, .new = 26 },
        .{ .row = kanji, .old = 50, .new = 100 },
    }) |case| {
        const rows = [_][]const u8{ case.row, "Other Team (other-team)" };
        var before = try test_vt.Grid.init(alloc, case.old, 12);
        defer before.deinit();
        try before.feed("Heading\r\n");
        const first = try pickerFrame(alloc, &rows, 0, null, case.old);
        defer alloc.free(first);
        try feedPickerFrameForTest(alloc, &before, first);

        // The resized terminal wraps the lines drawn before again.
        var after = try test_vt.Grid.init(alloc, case.new, 20);
        defer after.deinit();
        for (1..rows.len + 2) |row| {
            var line: std.ArrayList(u8) = .empty;
            defer line.deinit(alloc);
            try before.rowTextTrimmed(@intCast(row), &line);
            try after.feed(line.items);
            try after.feed("\r\n");
        }

        // Down draws the rows again where they were.
        const down = try pickerFrame(alloc, &rows, 1, case.old, case.new);
        defer alloc.free(down);
        try feedPickerFrameForTest(alloc, &after, down);
        var lines: [4]std.ArrayList(u8) = @splat(.empty);
        defer {
            for (&lines) |*line| line.deinit(alloc);
        }
        for (&lines, 1..) |*line, row| try after.rowTextTrimmed(@intCast(row), line);
        try std.testing.expectEqualStrings("Heading", lines[0].items);
        try std.testing.expect(std.mem.startsWith(u8, lines[1].items, "    1. "));
        try std.testing.expect(std.mem.startsWith(u8, lines[2].items, "  › 2. "));
        try std.testing.expectEqualStrings("", lines[3].items);
        try std.testing.expectEqual(@as(u16, 4), after.cursor_row);
    }
}

const TeamPickerKey = union(enum) {
    up,
    down,
    enter,
    cancel,
    number: usize,
    ignored,
};

fn readTeamPickerKey() !TeamPickerKey {
    return readTeamPickerKeyFromFd(std.posix.STDIN_FILENO);
}

fn readTeamPickerKeyFromFd(fd: std.posix.fd_t) !TeamPickerKey {
    var buf: [8]u8 = undefined;
    const first_read = std.posix.read(fd, buf[0..1]) catch |err| {
        if (terminal_hangup.terminalGone(fd, err)) return error.TerminalHungUp;
        return err;
    };
    if (first_read == 0) {
        if (terminal_hangup.terminalInputGone(fd)) return error.TerminalHungUp;
        return .ignored;
    }

    var len = first_read;
    if (buf[0] == 0x1b) {
        while (len < buf.len) {
            if (escapeSequenceComplete(buf[0..len])) break;
            var fds = [_]std.posix.pollfd{.{
                .fd = fd,
                .events = std.posix.POLL.IN,
                .revents = 0,
            }};
            const ready = std.posix.poll(&fds, 25) catch |err| {
                if (terminal_hangup.terminalGone(fd, err)) return error.TerminalHungUp;
                return err;
            };
            if (ready == 0) break;
            if ((fds[0].revents & (std.posix.POLL.ERR | std.posix.POLL.NVAL)) != 0 and
                terminal_hangup.terminalInputGone(fd))
            {
                return error.TerminalHungUp;
            }
            if ((fds[0].revents & std.posix.POLL.IN) == 0) break;
            const n = std.posix.read(fd, buf[len .. len + 1]) catch |err| {
                if (terminal_hangup.terminalGone(fd, err)) return error.TerminalHungUp;
                return err;
            };
            if (n == 0) {
                if (terminal_hangup.terminalInputGone(fd)) return error.TerminalHungUp;
                break;
            }
            len += n;
        }
    }

    return parseTeamPickerKey(buf[0..len]);
}

fn escapeSequenceComplete(bytes: []const u8) bool {
    if (bytes.len < 3 or bytes[0] != 0x1b) return false;
    if (bytes[1] != '[' and bytes[1] != 'O') return true;
    const final = bytes[bytes.len - 1];
    return (final >= 'A' and final <= 'Z') or final == '~';
}

fn parseTeamPickerKey(bytes: []const u8) TeamPickerKey {
    if (bytes.len == 0) return .ignored;
    return switch (bytes[0]) {
        '\r', '\n' => .enter,
        3, 4 => .cancel,
        '1'...'9' => .{ .number = @intCast(bytes[0] - '0') },
        0x1b => parseEscapeTeamPickerKey(bytes),
        else => .ignored,
    };
}

fn parseEscapeTeamPickerKey(bytes: []const u8) TeamPickerKey {
    if (bytes.len >= 3 and (bytes[1] == '[' or bytes[1] == 'O')) {
        return switch (bytes[2]) {
            'A' => .up,
            'B' => .down,
            else => .ignored,
        };
    }
    return .cancel;
}

const TeamPickerRawMode = struct {
    original: std.posix.termios = undefined,
    active: bool = false,

    fn enable() !TeamPickerRawMode {
        try terminal_hangup.requireTerminals(std.posix.STDIN_FILENO, std.posix.STDOUT_FILENO);

        var self = TeamPickerRawMode{};
        self.original = io_mod.tcgetattr(std.posix.STDIN_FILENO) catch |err| {
            if (terminal_hangup.terminalInputGone(std.posix.STDIN_FILENO)) return error.TerminalHungUp;
            return err;
        };
        var raw = self.original;

        raw.iflag.BRKINT = false;
        raw.iflag.ICRNL = false;
        raw.iflag.INPCK = false;
        raw.iflag.ISTRIP = false;
        raw.iflag.IXON = false;
        raw.iflag.IXOFF = false;

        raw.cflag.CSIZE = .CS8;

        raw.lflag.ECHO = false;
        raw.lflag.ICANON = false;
        raw.lflag.IEXTEN = false;
        raw.lflag.ISIG = false;

        const vmin_idx = vminIndex();
        const vtime_idx = vtimeIndex();
        if (vmin_idx < raw.cc.len and vtime_idx < raw.cc.len) {
            raw.cc[vmin_idx] = 1;
            raw.cc[vtime_idx] = 0;
        }

        try terminal_hangup.tcsetattrOrHangUp(std.posix.STDIN_FILENO, .FLUSH, raw);
        self.active = true;
        return self;
    }

    fn disable(self: *TeamPickerRawMode) void {
        if (!self.active) return;
        io_mod.tcsetattr(std.posix.STDIN_FILENO, .FLUSH, self.original) catch {};
        self.active = false;
    }
};

fn vminIndex() usize {
    return switch (builtin.target.os.tag) {
        .linux => 6,
        .macos, .ios, .tvos, .watchos, .visionos => 16,
        .freebsd, .netbsd, .dragonfly, .openbsd => 16,
        else => 16,
    };
}

fn vtimeIndex() usize {
    return switch (builtin.target.os.tag) {
        .linux => 5,
        .macos, .ios, .tvos, .watchos, .visionos => 17,
        .freebsd, .netbsd, .dragonfly, .openbsd => 17,
        else => 17,
    };
}

fn checkBrowserPreparedAllocationFailures(alloc: Allocator) !void {
    const token_endpoint = try alloc.dupe(u8, "https://issuer.test/token");
    var token_endpoint_owned = true;
    errdefer if (token_endpoint_owned) alloc.free(token_endpoint);
    const verification_uri = try alloc.dupe(u8, "https://issuer.test/authorize?state=state");
    var verification_uri_owned = true;
    errdefer if (verification_uri_owned) alloc.free(verification_uri);

    var prepared = try prepareBrowserLogin(alloc, .{
        .issuer = "https://issuer.test",
        .authorization_endpoint_suffix = "/authorize",
        .token_endpoint = token_endpoint,
        .verification_uri = verification_uri,
        .client_id = "client",
        .expires_in = 300,
    });
    token_endpoint_owned = false;
    verification_uri_owned = false;
    defer prepared.deinit(alloc);

    try std.testing.expectEqualStrings(
        "https://issuer.test/authorize",
        prepared.metadata.device_authorization_endpoint,
    );
    try std.testing.expectEqualStrings(
        "https://issuer.test/authorize?state=state",
        prepared.device.verification_uri,
    );
    try std.testing.expectEqualStrings("client", prepared.client_id);
}

test "browser login preparation cleans up allocation failures" {
    try std.testing.checkAllAllocationFailures(
        testing_allocator.no_resize,
        checkBrowserPreparedAllocationFailures,
        .{},
    );
}

fn writeStdout(text: []const u8) !void {
    std.Io.File.stdout().writeStreamingAll(io_mod.getIo(), text) catch |err| {
        if (err == error.BrokenPipe) return error.OutputReaderGone;
        if (terminal_hangup.terminalGone(std.posix.STDOUT_FILENO, err)) return error.TerminalHungUp;
        return err;
    };
}

const ScriptedPollResult = enum {
    pending,
    slow_down,
    success,
};

const LoginPollTestState = struct {
    alloc: Allocator,
    results: []const ScriptedPollResult,
    poll_index: usize = 0,
    sleep_calls: std.ArrayList(u64) = .empty,
    wait_calls: std.ArrayList(u64) = .empty,
    enter_on_wait: ?usize = null,
    open_count: usize = 0,
    opened_url: ?[]const u8 = null,
    open_available: bool = true,
    open_error: bool = false,
    now_ms: i64 = 0,
    /// A sleep or wait that could not be recorded; the next poll reports it.
    record_error: ?Allocator.Error = null,
    /// The terminal check (1-based call count) that reports a hang-up, if any.
    hang_up_at: ?usize = null,
    check_calls: usize = 0,

    fn init(alloc: Allocator, results: []const ScriptedPollResult) LoginPollTestState {
        return .{ .alloc = alloc, .results = results };
    }

    fn deinit(self: *LoginPollTestState) void {
        self.sleep_calls.deinit(self.alloc);
        self.wait_calls.deinit(self.alloc);
    }

    fn deps(self: *LoginPollTestState) LoginPollDeps {
        return .{
            .ctx = self,
            .now_ms = testNowMs,
            .poll_device_token = testPollDeviceToken,
            .sleep_ms = testSleepMs,
            .terminal_hung_up = testTerminalHungUp,
            .wait_for_enter = testWaitForEnter,
            .url_opener = .{
                .context = self,
                .open_fn = testOpenBrowser,
            },
        };
    }

    fn testNowMs(raw: ?*anyopaque) i64 {
        const self = testState(raw);
        return self.now_ms;
    }

    fn testPollDeviceToken(
        raw: ?*anyopaque,
        alloc: Allocator,
        _: oauth_transport.Provider,
        _: oauth.Metadata,
        _: []const u8,
        _: []const u8,
        _: *std.atomic.Value(bool),
        _: std.Io.Clock.Timestamp,
    ) !oauth.PollResult {
        const self = testState(raw);
        if (self.record_error) |err| return err;
        if (self.poll_index >= self.results.len) return error.TestUnexpectedDevicePoll;
        const result = self.results[self.poll_index];
        self.poll_index += 1;
        return switch (result) {
            .pending => .pending,
            .slow_down => .slow_down,
            .success => .{ .success = try testTokenSet(alloc) },
        };
    }

    fn testSleepMs(raw: ?*anyopaque, ms: u64) void {
        const self = testState(raw);
        self.sleep_calls.append(self.alloc, ms) catch |err| {
            self.record_error = err;
        };
        self.now_ms += @intCast(ms);
    }

    fn testWaitForEnter(raw: ?*anyopaque, timeout_ms: u64) error{TerminalHungUp}!bool {
        const self = testState(raw);
        self.wait_calls.append(self.alloc, timeout_ms) catch |err| {
            self.record_error = err;
        };
        self.now_ms += @intCast(timeout_ms);
        return if (self.enter_on_wait) |index| self.wait_calls.items.len == index else false;
    }

    fn testTerminalHungUp(raw: ?*anyopaque) error{TerminalHungUp}!void {
        const self = testState(raw);
        self.check_calls += 1;
        if (self.hang_up_at == self.check_calls) return error.TerminalHungUp;
    }

    fn testOpenBrowser(
        raw: ?*anyopaque,
        _: Allocator,
        url: []const u8,
    ) host.UrlOpenError!bool {
        const self = testState(raw);
        self.open_count += 1;
        self.opened_url = url;
        if (self.open_error) return error.OutOfMemory;
        return self.open_available;
    }

    fn testState(raw: ?*anyopaque) *LoginPollTestState {
        return @ptrCast(@alignCast(raw.?));
    }
};

fn testMetadata() oauth.Metadata {
    return .{
        .issuer = @constCast("https://issuer.test"),
        .device_authorization_endpoint = @constCast("https://issuer.test/device"),
        .token_endpoint = @constCast("https://issuer.test/token"),
    };
}

fn testDevice() oauth.DeviceAuthorization {
    return .{
        .device_code = @constCast("device"),
        .user_code = @constCast("USER-CODE"),
        .verification_uri = @constCast("https://issuer.test/oauth/device"),
        .expires_in = 60,
        .interval = 1,
    };
}

fn testTokenSet(alloc: Allocator) !oauth.TokenSet {
    return .{
        .access_token = try alloc.dupe(u8, "access"),
        .refresh_token = try alloc.dupe(u8, "refresh"),
        .expires_in = 3600,
        .scope = try alloc.dupe(u8, oauth.default_scope),
        .token_type = try alloc.dupe(u8, "Bearer"),
    };
}

/// A subscription session for a sign-in test, copied from the granted tokens.
fn testGrokSession(alloc: Allocator, token: *const oauth.TokenSet) !grok_session.Session {
    const access = try alloc.dupe(u8, token.access_token);
    errdefer secret.zeroAndFree(alloc, access);
    const refresh = try alloc.dupe(u8, token.refresh_token orelse "");
    errdefer secret.zeroAndFree(alloc, refresh);
    const account = try alloc.dupe(u8, "acct_test");
    errdefer alloc.free(account);
    return .{
        .access_token = access,
        .refresh_token = refresh,
        .expires_at_ms = 0,
        .account_id = account,
    };
}

const SignInTestPollMode = enum {
    pending_then_wait,
    in_flight,
    success,
};

const SignInTestState = struct {
    mode: SignInTestPollMode,
    poll_started: std.atomic.Value(bool) = .init(false),
    poll_count: std.atomic.Value(usize) = .init(0),
    complete_count: std.atomic.Value(usize) = .init(0),
    save_count: std.atomic.Value(usize) = .init(0),

    fn deps(self: *@This()) SignInRuntimeDeps {
        return .{
            .ctx = self,
            .poll = .{
                .ctx = self,
                .poll_device_token = poll,
            },
            .complete = complete,
            .save = save,
        };
    }

    fn poll(
        raw: ?*anyopaque,
        alloc: Allocator,
        _: oauth_transport.Provider,
        _: oauth.Metadata,
        _: []const u8,
        _: []const u8,
        cancel_flag: *std.atomic.Value(bool),
        _: std.Io.Clock.Timestamp,
    ) !oauth.PollResult {
        const self = state(raw);
        _ = self.poll_count.fetchAdd(1, .seq_cst);
        self.poll_started.store(true, .seq_cst);
        return switch (self.mode) {
            .pending_then_wait => .pending,
            .in_flight => {
                while (!cancel_flag.load(.seq_cst)) blockingSleep(1);
                return error.Cancelled;
            },
            .success => .{ .success = try testTokenSet(alloc) },
        };
    }

    fn complete(
        raw: ?*anyopaque,
        alloc: Allocator,
        _: oauth_transport.Provider,
        _: []const u8,
        _: []const u8,
        token: *oauth.TokenSet,
    ) !SignInCompletion {
        const self = state(raw);
        _ = self.complete_count.fetchAdd(1, .seq_cst);
        return .{ .grok = try testGrokSession(alloc, token) };
    }

    fn save(raw: ?*anyopaque, _: Allocator, _: SignInCompletion) !void {
        const self = state(raw);
        _ = self.save_count.fetchAdd(1, .seq_cst);
    }

    fn state(raw: ?*anyopaque) *@This() {
        return @ptrCast(@alignCast(raw.?));
    }
};

const CooperativeSignInTestState = struct {
    poll: LoginPollTestState,
    complete_count: usize = 0,
    save_count: usize = 0,
    fail_save: bool = false,
    finish_count: usize = 0,
    finished_saved: bool = false,
    saves_at_finish: usize = 0,

    fn init(alloc: Allocator, results: []const ScriptedPollResult) @This() {
        return .{ .poll = LoginPollTestState.init(alloc, results) };
    }

    fn deinit(self: *@This()) void {
        self.poll.deinit();
    }

    fn deps(self: *@This()) SignInRuntimeDeps {
        return .{
            .ctx = self,
            .poll = self.poll.deps(),
            .complete = complete,
            .save = save,
            .finish = finish,
        };
    }

    fn complete(
        raw: ?*anyopaque,
        alloc: Allocator,
        _: oauth_transport.Provider,
        _: []const u8,
        _: []const u8,
        token: *oauth.TokenSet,
    ) !SignInCompletion {
        const self = state(raw);
        self.complete_count += 1;
        return .{ .grok = try testGrokSession(alloc, token) };
    }

    fn save(raw: ?*anyopaque, _: Allocator, _: SignInCompletion) !void {
        const self = state(raw);
        self.save_count += 1;
        if (self.fail_save) return error.TestStoreCommitFailed;
    }

    fn finish(raw: ?*anyopaque, _: Allocator, saved: bool) void {
        const self = state(raw);
        self.finish_count += 1;
        self.finished_saved = saved;
        self.saves_at_finish = self.save_count;
    }

    fn state(raw: ?*anyopaque) *@This() {
        return @ptrCast(@alignCast(raw.?));
    }
};

test "sign-in notifies once after persistence succeeds or fails" {
    const alloc = std.testing.allocator;
    for ([_]bool{ false, true }) |fail_save| {
        var runtime: SignInRuntime = .{};
        defer runtime.deinit(alloc);
        var state = CooperativeSignInTestState.init(alloc, &.{.success});
        defer state.deinit();
        state.fail_save = fail_save;
        try std.testing.expect(try runtime.startPreparedCooperative(alloc, try makeTestPreparedLogin(alloc), state.deps()));
        try std.testing.expectEqual(@as(usize, 0), state.finish_count);
        runtime.pulseCooperative(alloc);
        try std.testing.expectEqual(@as(usize, 1), state.finish_count);
        try std.testing.expectEqual(@as(usize, 1), state.saves_at_finish);
        try std.testing.expectEqual(!fail_save, state.finished_saved);
        var transition = runtime.pollTransition(alloc);
        switch (transition) {
            .succeeded => |*completion| completion.deinit(alloc),
            .failed => try std.testing.expect(fail_save),
            else => return error.TestExpectedTerminalSignIn,
        }
        _ = runtime.cancel(alloc);
        try std.testing.expectEqual(@as(usize, 1), state.finish_count);
    }
}

test "a sign-in remembers the access token it saved, and only once it is saved" {
    const alloc = std.testing.allocator;
    for ([_]bool{ false, true }) |fail_save| {
        var runtime: SignInRuntime = .{};
        defer runtime.deinit(alloc);
        var state = CooperativeSignInTestState.init(alloc, &.{.success});
        defer state.deinit();
        state.fail_save = fail_save;
        try std.testing.expect(try runtime.startPreparedCooperative(alloc, try makeTestPreparedLogin(alloc), state.deps()));
        try std.testing.expect(!runtime.savedToken("access"));
        runtime.pulseCooperative(alloc);
        try std.testing.expectEqual(!fail_save, runtime.savedToken("access"));
        try std.testing.expect(!runtime.savedToken("another-fx-token"));
        var transition = runtime.pollTransition(alloc);
        switch (transition) {
            .succeeded => |*completion| completion.deinit(alloc),
            .failed => try std.testing.expect(fail_save),
            else => return error.TestExpectedTerminalSignIn,
        }
        // Taking the result keeps it, so a later request can match the token it saved.
        try std.testing.expectEqual(!fail_save, runtime.savedToken("access"));
    }
}

test "waitTransitionForTest times out on an idle or still polling runtime instead of spinning" {
    const alloc = std.testing.allocator;
    var runtime: SignInRuntime = .{};
    defer runtime.deinit(alloc);
    for ([_]SignInState{ .idle, .polling }) |state| {
        runtime.state = state;
        const started = io_mod.awakeMilliTimestamp();
        try std.testing.expectError(error.TimedOut, runtime.waitTransitionForTest(alloc, 50));
        try std.testing.expect(io_mod.awakeMilliTimestamp() - started < 2_000);
    }
    runtime.state = .idle;
}

test "sign-in cancellation notifies failure without saving" {
    const alloc = std.testing.allocator;
    var runtime: SignInRuntime = .{};
    defer runtime.deinit(alloc);
    var state = CooperativeSignInTestState.init(alloc, &.{.success});
    defer state.deinit();
    try std.testing.expect(try runtime.startPreparedCooperative(alloc, try makeTestPreparedLogin(alloc), state.deps()));
    try std.testing.expect(runtime.cancel(alloc));
    try std.testing.expectEqual(@as(usize, 1), state.finish_count);
    try std.testing.expectEqual(@as(usize, 0), state.saves_at_finish);
    try std.testing.expect(!state.finished_saved);
    _ = runtime.pollTransition(alloc);
    try std.testing.expectEqual(@as(usize, 1), state.finish_count);
}

fn makeTestPreparedLogin(alloc: Allocator) !PreparedLogin {
    var metadata = try oauth.parseMetadata(
        alloc,
        "{\"issuer\":\"https://issuer.test\",\"device_authorization_endpoint\":\"https://issuer.test/device\",\"token_endpoint\":\"https://issuer.test/token\"}",
    );
    errdefer metadata.deinit(alloc);
    var device = try oauth.parseDeviceAuthorization(
        alloc,
        "{\"device_code\":\"device\",\"user_code\":\"USER-CODE\",\"verification_uri\":\"https://issuer.test/oauth/device\",\"verification_uri_complete\":\"https://issuer.test/oauth/device?code=USER-CODE\",\"expires_in\":60,\"interval\":1}",
    );
    errdefer device.deinit(alloc);
    return .{
        .metadata = metadata,
        .device = device,
        .client_id = try alloc.dupe(u8, "client"),
    };
}

fn blockingSleep(milliseconds: u64) void {
    var threaded: std.Io.Threaded = .init_single_threaded;
    threaded.io().sleep(.fromMilliseconds(@intCast(milliseconds)), .real) catch {};
}

fn waitForAtomic(flag: *std.atomic.Value(bool), timeout_ms: u64) bool {
    var remaining_ms = timeout_ms;
    while (remaining_ms > 0) : (remaining_ms -= 1) {
        if (flag.load(.seq_cst)) return true;
        blockingSleep(1);
    }
    return flag.load(.seq_cst);
}

fn waitForSignInTransition(
    runtime: *SignInRuntime,
    alloc: Allocator,
    timeout_ms: u64,
) SignInTransition {
    var remaining_ms = timeout_ms;
    while (remaining_ms > 0) : (remaining_ms -= 1) {
        const transition = runtime.pollTransition(alloc);
        if (transition != .none) return transition;
        blockingSleep(1);
    }
    return runtime.pollTransition(alloc);
}

test "sign-in runtime releases an owned provider context exactly once" {
    const Cleanup = struct {
        fn run(raw: ?*anyopaque, _: Allocator) void {
            const count: *usize = @ptrCast(@alignCast(raw.?));
            count.* += 1;
        }
    };

    const alloc = std.testing.allocator;
    var cleanup_count: usize = 0;
    var runtime: SignInRuntime = .{};
    try std.testing.expect(try runtime.startPreparedCooperative(
        alloc,
        try makeTestPreparedLogin(alloc),
        .{
            .ctx = &cleanup_count,
            .deinit_ctx = Cleanup.run,
        },
    ));
    try std.testing.expect(runtime.cancel(alloc));
    runtime.deinit(alloc);
    try std.testing.expectEqual(@as(usize, 1), cleanup_count);
}

test "sign-in snapshot reports preparing only until the device code exists" {
    const alloc = std.testing.allocator;
    var runtime: SignInRuntime = .{};
    try std.testing.expect(!runtime.snapshot().preparing);

    // `start` on a native host polls before its worker has the device code.
    runtime.state = .polling;
    try std.testing.expect(runtime.snapshot().preparing);
    try std.testing.expect(!runtime.takeBrowserPending());
    runtime.state = .idle;

    try std.testing.expect(try runtime.startPreparedCooperative(alloc, try makeTestPreparedLogin(alloc), .{}));
    const prepared = runtime.snapshot();
    try std.testing.expectEqual(SignInState.polling, prepared.state);
    try std.testing.expect(!prepared.preparing);
    try std.testing.expect(prepared.verification_uri.len > 0);
    try std.testing.expect(runtime.cancel(alloc));
    runtime.deinit(alloc);
}

const WithholdingTokenFixture = struct {
    io_backend: std.Io.Threaded = .init_single_threaded,
    server: std.Io.net.Server,
    thread: ?std.Thread = null,
    server_open: bool = true,
    stopping: std.atomic.Value(bool) = .init(false),
    accepted: std.atomic.Value(bool) = .init(false),
    failure: ?anyerror = null,

    fn init() !@This() {
        var fixture: @This() = .{ .server = undefined };
        var address = try std.Io.net.IpAddress.parse("127.0.0.1", 0);
        fixture.server = try address.listen(fixture.io(), .{ .reuse_address = true });
        return fixture;
    }

    fn start(self: *@This()) !void {
        self.thread = try std.Thread.spawn(.{}, run, .{self});
    }

    fn deinit(self: *@This()) void {
        if (!self.server_open) return;
        self.stopping.store(true, .seq_cst);
        if (self.thread) |thread| {
            thread.join();
            self.thread = null;
        }
        self.server.deinit(self.io());
        self.server_open = false;
    }

    fn tokenEndpoint(self: *@This(), alloc: Allocator) ![]u8 {
        return alloc.print("http://127.0.0.1:{d}/oauth/token", .{
            self.server.socket.address.getPort(),
        });
    }

    fn io(self: *@This()) std.Io {
        return self.io_backend.io();
    }

    fn run(self: *@This()) void {
        self.runFallible() catch |err| {
            self.failure = err;
        };
    }

    fn runFallible(self: *@This()) !void {
        const zio = self.io();
        var stream = (try testing_listener.acceptUnlessStopping(&self.server, zio, &self.stopping)) orelse return;
        defer stream.close(zio);
        if (self.stopping.load(.seq_cst)) return;
        self.accepted.store(true, .seq_cst);
        while (!self.stopping.load(.seq_cst)) blockingSleep(10);
    }
};

fn makeLoopbackPreparedLogin(alloc: Allocator, token_endpoint: []const u8) !PreparedLogin {
    const issuer = try alloc.dupe(u8, token_endpoint[0..std.mem.findScalarLast(u8, token_endpoint, '/').?]);
    errdefer alloc.free(issuer);
    const device_endpoint = try alloc.print("{s}/device", .{issuer});
    errdefer alloc.free(device_endpoint);
    const owned_token_endpoint = try alloc.dupe(u8, token_endpoint);
    errdefer alloc.free(owned_token_endpoint);
    var device = try oauth.parseDeviceAuthorization(
        alloc,
        "{\"device_code\":\"device\",\"user_code\":\"USER-CODE\",\"verification_uri\":\"https://issuer.test/oauth/device\",\"expires_in\":60,\"interval\":1}",
    );
    errdefer device.deinit(alloc);
    return .{
        .metadata = .{
            .issuer = issuer,
            .device_authorization_endpoint = device_endpoint,
            .token_endpoint = owned_token_endpoint,
        },
        .device = device,
        .client_id = try alloc.dupe(u8, "client"),
    };
}

fn elapsedAwakeMs(started: std.Io.Clock.Timestamp) i64 {
    return started.durationTo(std.Io.Clock.Timestamp.now(io_mod.getIo(), .awake)).raw.toMilliseconds();
}

test "cooperative sign-in polls once per pulse and shares pending and slow_down timing" {
    const alloc = std.testing.allocator;
    var runtime: SignInRuntime = .{};
    defer runtime.deinit(alloc);
    var state = CooperativeSignInTestState.init(alloc, &.{ .pending, .slow_down, .success });
    defer state.deinit();
    try std.testing.expect(try runtime.startPreparedCooperative(
        alloc,
        try makeTestPreparedLogin(alloc),
        state.deps(),
    ));

    runtime.pulseCooperative(alloc);
    try std.testing.expectEqual(@as(usize, 1), state.poll.poll_index);
    try std.testing.expectEqual(@as(i64, 1000), runtime.poll_state.?.next_poll_at_ms);
    runtime.pulseCooperative(alloc);
    try std.testing.expectEqual(@as(usize, 1), state.poll.poll_index);

    state.poll.now_ms = 1000;
    runtime.pulseCooperative(alloc);
    try std.testing.expectEqual(@as(usize, 2), state.poll.poll_index);
    try std.testing.expectEqual(@as(u64, 6000), runtime.poll_state.?.interval_ms);
    try std.testing.expectEqual(@as(i64, 7000), runtime.poll_state.?.next_poll_at_ms);
    state.poll.now_ms = 6999;
    runtime.pulseCooperative(alloc);
    try std.testing.expectEqual(@as(usize, 2), state.poll.poll_index);

    state.poll.now_ms = 7000;
    runtime.pulseCooperative(alloc);
    var transition = runtime.pollTransition(alloc);
    switch (transition) {
        .succeeded => |*selection| selection.deinit(alloc),
        else => return error.TestExpectedSuccessfulSignIn,
    }
    try std.testing.expectEqual(@as(usize, 1), state.complete_count);
    try std.testing.expectEqual(@as(usize, 1), state.save_count);
}

test "cooperative sign-in cancellation publishes no session" {
    const alloc = std.testing.allocator;
    var runtime: SignInRuntime = .{};
    defer runtime.deinit(alloc);
    var state = CooperativeSignInTestState.init(alloc, &.{.pending});
    defer state.deinit();
    try std.testing.expect(try runtime.startPreparedCooperative(
        alloc,
        try makeTestPreparedLogin(alloc),
        state.deps(),
    ));
    runtime.pulseCooperative(alloc);

    try std.testing.expect(runtime.cancel(alloc));
    try std.testing.expectEqual(SignInTransition.cancelled, runtime.pollTransition(alloc));
    try std.testing.expectEqual(@as(usize, 0), state.complete_count);
    try std.testing.expectEqual(@as(usize, 0), state.save_count);
}

test "cooperative sign-in reports device-code expiry without another poll" {
    const alloc = std.testing.allocator;
    var runtime: SignInRuntime = .{};
    defer runtime.deinit(alloc);
    var state = CooperativeSignInTestState.init(alloc, &.{.success});
    defer state.deinit();
    var prepared = try makeTestPreparedLogin(alloc);
    prepared.device.expires_in = 1;
    try std.testing.expect(try runtime.startPreparedCooperative(alloc, prepared, state.deps()));
    state.poll.now_ms = 1000;
    runtime.pulseCooperative(alloc);

    switch (runtime.pollTransition(alloc)) {
        .failed => |err| try std.testing.expectEqual(LoginError.LoginTimedOut, err),
        else => return error.TestExpectedExpiredSignIn,
    }
    try std.testing.expectEqual(@as(usize, 0), state.poll.poll_index);
    try std.testing.expectEqual(@as(usize, 0), state.save_count);
}

test "cooperative sign-in store failure is traced and becomes a recoverable transition" {
    const alloc = std.testing.allocator;
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const root = try io_mod.dirRealpathAlloc(alloc, tmp.dir, ".");
    defer alloc.free(root);
    const trace_path = try std.Io.Dir.path.join(alloc, &.{ root, "sign-in-store-failure.log" });
    defer alloc.free(trace_path);
    debug_trace.resetForTest();
    defer debug_trace.resetForTest();
    try debug_trace.configureForTestWithScopes(alloc, trace_path, "auth");

    var runtime: SignInRuntime = .{};
    defer runtime.deinit(alloc);
    var state = CooperativeSignInTestState.init(alloc, &.{.success});
    defer state.deinit();
    state.fail_save = true;
    try std.testing.expect(try runtime.startPreparedCooperative(
        alloc,
        try makeTestPreparedLogin(alloc),
        state.deps(),
    ));
    runtime.pulseCooperative(alloc);

    switch (runtime.pollTransition(alloc)) {
        .failed => |err| try std.testing.expectEqual(error.CredentialPersistenceFailed, err),
        else => return error.TestExpectedStoreFailure,
    }
    debug_trace.shutdown();
    var trace_file = try std.Io.Dir.openFileAbsolute(std.testing.io, trace_path, .{});
    defer trace_file.close(std.testing.io);
    const trace = try io_mod.readFileToEnd(alloc, &trace_file, 4096);
    defer alloc.free(trace);
    try std.testing.expect(std.mem.find(u8, trace, "sign-in session save failed err=TestStoreCommitFailed") != null);
    try std.testing.expect(std.mem.find(u8, trace, "access") == null);
    try std.testing.expect(std.mem.find(u8, trace, "refresh") == null);
}

test "VT-8(b) cancelling sign-in during the inter-poll wait publishes and saves nothing" {
    const alloc = std.testing.allocator;
    var runtime: SignInRuntime = .{};
    defer runtime.deinit(alloc);
    var state = SignInTestState{ .mode = .pending_then_wait };

    try std.testing.expect(try runtime.startPrepared(
        alloc,
        try makeTestPreparedLogin(alloc),
        state.deps(),
    ));
    try std.testing.expect(waitForAtomic(&state.poll_started, 500));
    try std.testing.expect(runtime.cancel(alloc));

    try std.testing.expectEqual(SignInTransition.cancelled, runtime.pollTransition(alloc));
    try std.testing.expectEqual(@as(usize, 0), state.complete_count.load(.seq_cst));
    try std.testing.expectEqual(@as(usize, 0), state.save_count.load(.seq_cst));
    try std.testing.expect(runtime.thread == null);
    try std.testing.expect(runtime.flow == null);
}

test "VT-8(b) cancelling sign-in during an in-flight poll publishes and saves nothing" {
    const alloc = std.testing.allocator;
    var runtime: SignInRuntime = .{};
    defer runtime.deinit(alloc);
    var state = SignInTestState{ .mode = .in_flight };

    try std.testing.expect(try runtime.startPrepared(
        alloc,
        try makeTestPreparedLogin(alloc),
        state.deps(),
    ));
    try std.testing.expect(waitForAtomic(&state.poll_started, 500));
    try std.testing.expect(runtime.cancel(alloc));

    try std.testing.expectEqual(SignInTransition.cancelled, runtime.pollTransition(alloc));
    try std.testing.expectEqual(@as(usize, 0), state.complete_count.load(.seq_cst));
    try std.testing.expectEqual(@as(usize, 0), state.save_count.load(.seq_cst));
    try std.testing.expect(runtime.thread == null);
    try std.testing.expect(runtime.flow == null);
}

test "a sign-in cancelled after the provider granted its tokens hands them over to revoke" {
    const alloc = std.testing.allocator;
    const Where = enum { poll, completion_stopped, after_completion };
    const Cancels = struct {
        where: Where,
        cancel: *std.atomic.Value(bool),
        done: std.atomic.Value(bool) = .init(false),
        save_count: std.atomic.Value(usize) = .init(0),

        fn of(raw: ?*anyopaque) *@This() {
            return @ptrCast(@alignCast(raw.?));
        }

        fn poll(raw: ?*anyopaque, poll_alloc: Allocator, _: oauth_transport.Provider, _: oauth.Metadata, _: []const u8, _: []const u8, _: *std.atomic.Value(bool), _: std.Io.Clock.Timestamp) !oauth.PollResult {
            const self = of(raw);
            // The person presses Esc while the provider grants the tokens.
            if (self.where == .poll) {
                self.cancel.store(true, .seq_cst);
                self.done.store(true, .seq_cst);
            }
            return .{ .success = try testTokenSet(poll_alloc) };
        }

        fn complete(raw: ?*anyopaque, complete_alloc: Allocator, _: oauth_transport.Provider, _: []const u8, _: []const u8, token: *oauth.TokenSet) !SignInCompletion {
            const self = of(raw);
            defer self.done.store(true, .seq_cst);
            self.cancel.store(true, .seq_cst);
            if (self.where == .completion_stopped) return error.Cancelled;
            return .{ .grok = try testGrokSession(complete_alloc, token) };
        }

        fn save(raw: ?*anyopaque, _: Allocator, _: SignInCompletion) !void {
            _ = of(raw).save_count.fetchAdd(1, .seq_cst);
        }
    };
    for ([_]Where{ .poll, .completion_stopped, .after_completion }) |where| {
        var runtime: SignInRuntime = .{};
        defer runtime.deinit(alloc);
        var cancels: Cancels = .{ .where = where, .cancel = &runtime.cancel_requested };
        try std.testing.expect(try runtime.startPrepared(alloc, try makeTestPreparedLogin(alloc), .{
            .ctx = &cancels,
            .poll = .{ .ctx = &cancels, .poll_device_token = Cancels.poll },
            .complete = Cancels.complete,
            .save = Cancels.save,
        }));
        try std.testing.expect(waitForAtomic(&cancels.done, 2000));
        _ = runtime.cancel(alloc);

        var discarded = runtime.takeDiscarded() orelse return error.TestExpectedDiscardedTokens;
        defer discarded.deinit(alloc);
        try std.testing.expectEqualStrings("access", discarded.access_token);
        try std.testing.expectEqualStrings("refresh", discarded.refresh_token.?);
        // The poll and stopped-completion paths keep the raw grant, which the
        // flow can still describe. A completion that already took the tokens
        // into a provider session keeps only what that session stores, and a
        // Grok session has no issuer or client id.
        try std.testing.expectEqualStrings(
            if (where == .after_completion) "" else "https://issuer.test",
            discarded.issuer,
        );
        try std.testing.expectEqualStrings(
            if (where == .after_completion) "" else "client",
            discarded.client_id,
        );
        try std.testing.expect(runtime.takeDiscarded() == null);
        try std.testing.expectEqual(@as(usize, 0), cancels.save_count.load(.seq_cst));
    }
}

test "a sign-in whose completion fails after the provider granted its tokens hands them over to revoke" {
    const alloc = std.testing.allocator;
    const Failing = struct {
        save_count: std.atomic.Value(usize) = .init(0),

        fn of(raw: ?*anyopaque) *@This() {
            return @ptrCast(@alignCast(raw.?));
        }

        fn poll(_: ?*anyopaque, poll_alloc: Allocator, _: oauth_transport.Provider, _: oauth.Metadata, _: []const u8, _: []const u8, _: *std.atomic.Value(bool), _: std.Io.Clock.Timestamp) !oauth.PollResult {
            return .{ .success = try testTokenSet(poll_alloc) };
        }

        fn complete(_: ?*anyopaque, _: Allocator, _: oauth_transport.Provider, _: []const u8, _: []const u8, _: *oauth.TokenSet) !SignInCompletion {
            // The account lookup fails after the grant.
            return error.TestCompletionFailed;
        }

        fn save(raw: ?*anyopaque, _: Allocator, _: SignInCompletion) !void {
            _ = of(raw).save_count.fetchAdd(1, .seq_cst);
        }
    };
    var runtime: SignInRuntime = .{};
    defer runtime.deinit(alloc);
    var failing: Failing = .{};
    try std.testing.expect(try runtime.startPrepared(alloc, try makeTestPreparedLogin(alloc), .{
        .ctx = &failing,
        .poll = .{ .ctx = &failing, .poll_device_token = Failing.poll },
        .complete = Failing.complete,
        .save = Failing.save,
    }));
    switch (waitForSignInTransition(&runtime, alloc, 2000)) {
        .failed => |err| try std.testing.expect(err == error.TestCompletionFailed),
        else => return error.TestExpectedFailedSignIn,
    }

    var discarded = runtime.takeDiscarded() orelse return error.TestExpectedDiscardedTokens;
    defer discarded.deinit(alloc);
    try std.testing.expectEqualStrings("access", discarded.access_token);
    try std.testing.expectEqualStrings("refresh", discarded.refresh_token.?);
    try std.testing.expectEqualStrings("https://issuer.test", discarded.issuer);
    try std.testing.expectEqualStrings("client", discarded.client_id);
    try std.testing.expectEqual(@as(usize, 0), failing.save_count.load(.seq_cst));
}

test "VT-8(c) cancelled sign-in is reaped before a second flow completes" {
    const alloc = std.testing.allocator;
    var runtime: SignInRuntime = .{};
    defer runtime.deinit(alloc);
    var state = SignInTestState{ .mode = .in_flight };

    try std.testing.expect(try runtime.startPrepared(
        alloc,
        try makeTestPreparedLogin(alloc),
        state.deps(),
    ));
    try std.testing.expect(waitForAtomic(&state.poll_started, 500));
    try std.testing.expect(runtime.cancel(alloc));
    try std.testing.expectEqual(SignInTransition.cancelled, runtime.pollTransition(alloc));
    try std.testing.expect(runtime.thread == null);

    state.mode = .success;
    state.poll_started.store(false, .seq_cst);
    try std.testing.expect(try runtime.startPrepared(
        alloc,
        try makeTestPreparedLogin(alloc),
        state.deps(),
    ));
    const transition = waitForSignInTransition(&runtime, alloc, 500);
    switch (transition) {
        .succeeded => |completed| {
            var selection = completed;
            defer selection.deinit(alloc);
        },
        else => try std.testing.expect(false),
    }
    try std.testing.expectEqual(@as(usize, 1), state.complete_count.load(.seq_cst));
    try std.testing.expectEqual(@as(usize, 1), state.save_count.load(.seq_cst));
    try std.testing.expect(runtime.thread == null);
}

test "VT-8(d) sign-in deinit cancels and joins a live worker" {
    const alloc = std.testing.allocator;
    var runtime: SignInRuntime = .{};
    var state = SignInTestState{ .mode = .in_flight };

    try std.testing.expect(try runtime.startPrepared(
        alloc,
        try makeTestPreparedLogin(alloc),
        state.deps(),
    ));
    try std.testing.expect(waitForAtomic(&state.poll_started, 500));
    runtime.deinit(alloc);

    try std.testing.expect(runtime.thread == null);
    try std.testing.expect(runtime.flow == null);
    try std.testing.expectEqual(SignInState.idle, runtime.state);
    try std.testing.expectEqual(@as(usize, 0), state.complete_count.load(.seq_cst));
    try std.testing.expectEqual(@as(usize, 0), state.save_count.load(.seq_cst));
}

test "VT-8(e) withheld token HTTP poll has bounded timeout cancel restart and deinit" {
    const alloc = std.testing.allocator;

    var timeout_fixture = try WithholdingTokenFixture.init();
    defer timeout_fixture.deinit();
    try timeout_fixture.start();
    const timeout_endpoint = try timeout_fixture.tokenEndpoint(alloc);
    defer alloc.free(timeout_endpoint);
    var timeout_runtime: SignInRuntime = .{};
    defer timeout_runtime.deinit(alloc);
    const timeout_started = std.Io.Clock.Timestamp.now(io_mod.getIo(), .awake);
    try std.testing.expect(try timeout_runtime.startPrepared(
        alloc,
        try makeLoopbackPreparedLogin(alloc, timeout_endpoint),
        .{
            .oauth_transport = fake_gateway.oauth_transport_provider,
            .poll = .{ .request_timeout_ms = 40 },
        },
    ));
    const timeout_transition = waitForSignInTransition(&timeout_runtime, alloc, 1000);
    switch (timeout_transition) {
        .failed => |err| try std.testing.expect(err == error.Timeout),
        else => try std.testing.expect(false),
    }
    try std.testing.expect(waitForAtomic(&timeout_fixture.accepted, 500));
    try std.testing.expect(elapsedAwakeMs(timeout_started) < 500);
    timeout_fixture.deinit();
    if (timeout_fixture.failure) |err| return err;

    var cancel_fixture = try WithholdingTokenFixture.init();
    defer cancel_fixture.deinit();
    try cancel_fixture.start();
    const cancel_endpoint = try cancel_fixture.tokenEndpoint(alloc);
    defer alloc.free(cancel_endpoint);
    var cancel_runtime: SignInRuntime = .{};
    defer cancel_runtime.deinit(alloc);
    try std.testing.expect(try cancel_runtime.startPrepared(
        alloc,
        try makeLoopbackPreparedLogin(alloc, cancel_endpoint),
        .{
            .oauth_transport = fake_gateway.oauth_transport_provider,
            .poll = .{ .request_timeout_ms = 1000 },
        },
    ));
    try std.testing.expect(waitForAtomic(&cancel_fixture.accepted, 500));
    const cancel_started = std.Io.Clock.Timestamp.now(io_mod.getIo(), .awake);
    try std.testing.expect(cancel_runtime.cancel(alloc));
    try std.testing.expect(elapsedAwakeMs(cancel_started) < 500);
    try std.testing.expectEqual(SignInTransition.cancelled, cancel_runtime.pollTransition(alloc));

    var restart_state = SignInTestState{ .mode = .success };
    try std.testing.expect(try cancel_runtime.startPrepared(
        alloc,
        try makeTestPreparedLogin(alloc),
        restart_state.deps(),
    ));
    const restart_transition = waitForSignInTransition(&cancel_runtime, alloc, 500);
    switch (restart_transition) {
        .succeeded => |completed| {
            var selection = completed;
            defer selection.deinit(alloc);
        },
        else => try std.testing.expect(false),
    }
    cancel_fixture.deinit();
    if (cancel_fixture.failure) |err| return err;

    var deinit_fixture = try WithholdingTokenFixture.init();
    defer deinit_fixture.deinit();
    try deinit_fixture.start();
    const deinit_endpoint = try deinit_fixture.tokenEndpoint(alloc);
    defer alloc.free(deinit_endpoint);
    var deinit_runtime: SignInRuntime = .{};
    try std.testing.expect(try deinit_runtime.startPrepared(
        alloc,
        try makeLoopbackPreparedLogin(alloc, deinit_endpoint),
        .{
            .oauth_transport = fake_gateway.oauth_transport_provider,
            .poll = .{ .request_timeout_ms = 1000 },
        },
    ));
    try std.testing.expect(waitForAtomic(&deinit_fixture.accepted, 500));
    const deinit_started = std.Io.Clock.Timestamp.now(io_mod.getIo(), .awake);
    deinit_runtime.deinit(alloc);
    try std.testing.expect(elapsedAwakeMs(deinit_started) < 500);
    try std.testing.expect(deinit_runtime.thread == null);
    try std.testing.expect(deinit_runtime.flow == null);
    deinit_fixture.deinit();
    if (deinit_fixture.failure) |err| return err;
}

test "FXC-2532: a login wait checks the terminal before each slice while the browser prompt is off" {
    const alloc = std.testing.allocator;
    var state = LoginPollTestState.init(alloc, &.{});
    state.hang_up_at = 2;
    defer state.deinit();
    var prompt = BrowserOpenPrompt{ .url = "https://issuer.test/oauth/device", .enabled = false };

    try std.testing.expectError(error.TerminalHungUp, waitBetweenPolls(alloc, &prompt, state.deps(), 1000));
    try std.testing.expectEqual(@as(usize, 2), state.check_calls);
    try std.testing.expectEqual(@as(usize, 1), state.sleep_calls.items.len);
    try std.testing.expectEqual(@as(usize, 0), state.wait_calls.items.len);
}

test "FXC-2532: a login wait checks the terminal before each slice after the browser prompt opened" {
    const alloc = std.testing.allocator;
    var state = LoginPollTestState.init(alloc, &.{});
    state.hang_up_at = 2;
    defer state.deinit();
    var prompt = BrowserOpenPrompt{ .url = "https://issuer.test/oauth/device", .enabled = true, .opened = true };

    try std.testing.expectError(error.TerminalHungUp, waitBetweenPolls(alloc, &prompt, state.deps(), 1000));
    try std.testing.expectEqual(@as(usize, 2), state.check_calls);
    try std.testing.expectEqual(@as(usize, 1), state.sleep_calls.items.len);
    try std.testing.expectEqual(@as(usize, 0), state.wait_calls.items.len);
}

test "FXC-2532: a login wait checks the terminal before each slice while it waits for Enter" {
    const alloc = std.testing.allocator;
    var state = LoginPollTestState.init(alloc, &.{});
    state.hang_up_at = 2;
    defer state.deinit();
    var prompt = BrowserOpenPrompt{ .url = "https://issuer.test/oauth/device", .enabled = true };

    try std.testing.expectError(error.TerminalHungUp, waitBetweenPolls(alloc, &prompt, state.deps(), 1000));
    try std.testing.expectEqual(@as(usize, 2), state.check_calls);
    try std.testing.expectEqual(@as(usize, 1), state.wait_calls.items.len);
    try std.testing.expectEqual(@as(usize, 0), state.sleep_calls.items.len);
    try std.testing.expectEqual(@as(usize, 0), state.open_count);
}

test "FXC-2568: a login poll checks process stdio for a hang-up only when the CLI asks for it" {
    const defaults: LoginPollDeps = .{};
    try std.testing.expect(defaults.terminal_hung_up == &unavailableTerminalHungUp);
}

test "FXC-2595: a login poll reads process stdin for Enter only when the CLI asks for it" {
    const defaults: LoginPollDeps = .{};
    try std.testing.expect(defaults.wait_for_enter == &unavailableWaitForEnter);
}

test "FXC-2615: an unavailable Enter wait sleeps its timeout before it reports no Enter" {
    const started = std.Io.Clock.Timestamp.now(io_mod.getIo(), .awake);
    try std.testing.expect(!(try unavailableWaitForEnter(null, 25)));
    // The sleep runs on the real clock and this reads the awake clock in whole
    // milliseconds, so the check leaves a margin. An instant return gives 0.
    try std.testing.expect(elapsedAwakeMs(started) >= 15);
}

test "FXC-2532: failIfTerminalHungUp reports a hang-up only on a checked descriptor that hung up" {
    const test_pty = @import("../shared/test_pty.zig");
    if (!test_pty.supports_test_pty) return error.SkipZigTest;

    const pty = try test_pty.TestPty.open();
    defer _ = std.c.close(pty.slave);
    var master_open = true;
    defer if (master_open) {
        _ = std.c.close(pty.master);
    };
    const pipe = try std.Io.Threaded.pipe2(.{ .CLOEXEC = true });
    defer _ = std.c.close(pipe[0]);
    defer _ = std.c.close(pipe[1]);
    const null_file = try std.Io.Dir.openFileAbsolute(io_mod.getIo(), "/dev/null", .{ .mode = .read_write });
    defer null_file.close(io_mod.getIo());

    try failIfTerminalHungUp(pipe[0], pipe[1]);
    try failIfTerminalHungUp(null_file.handle, pipe[1]);
    try failIfTerminalHungUp(null, pty.slave);
    _ = std.c.close(pty.master);
    master_open = false;
    try std.testing.expectError(error.TerminalHungUp, failIfTerminalHungUp(null, pty.slave));
    try std.testing.expectError(error.TerminalHungUp, failIfTerminalHungUp(pipe[0], pty.slave));
    try std.testing.expectError(error.TerminalHungUp, failIfTerminalHungUp(pty.slave, pipe[1]));
    try failIfTerminalHungUp(null_file.handle, pipe[1]);
}

test "login polling starts before waiting for browser input" {
    const alloc = std.testing.allocator;
    var state = LoginPollTestState.init(alloc, &.{.success});
    defer state.deinit();
    var prompt = BrowserOpenPrompt{ .url = "https://issuer.test/oauth/device", .enabled = true };

    var token = try pollForTokenWithDeps(alloc, oauth_transport.unavailable_provider, testMetadata(), "client", testDevice(), &prompt, state.deps());
    defer token.deinit(alloc);

    try std.testing.expectEqual(@as(usize, 1), state.poll_index);
    try std.testing.expectEqual(@as(usize, 0), state.wait_calls.items.len);
    try std.testing.expectEqual(@as(usize, 0), state.sleep_calls.items.len);
    try std.testing.expectEqual(@as(usize, 0), state.open_count);
}

test "login polling opens browser once when enter arrives while waiting" {
    const alloc = std.testing.allocator;
    var state = LoginPollTestState.init(alloc, &.{ .pending, .pending, .success });
    state.enter_on_wait = 1;
    defer state.deinit();
    var prompt = BrowserOpenPrompt{ .url = "https://issuer.test/oauth/device", .enabled = true };

    var token = try pollForTokenWithDeps(alloc, oauth_transport.unavailable_provider, testMetadata(), "client", testDevice(), &prompt, state.deps());
    defer token.deinit(alloc);

    try std.testing.expectEqual(@as(usize, 3), state.poll_index);
    try std.testing.expectEqual(@as(usize, 1), state.open_count);
    try std.testing.expectEqualStrings("https://issuer.test/oauth/device", state.opened_url.?);
    try std.testing.expectEqual(@as(usize, 1), state.wait_calls.items.len);
    try std.testing.expectEqual(@as(usize, 19), state.sleep_calls.items.len);
    for (state.sleep_calls.items) |sleep_ms| {
        try std.testing.expectEqual(@as(u64, 100), sleep_ms);
    }
}

test "login polling continues when the URL opener is unavailable" {
    const alloc = std.testing.allocator;
    var state = LoginPollTestState.init(alloc, &.{ .pending, .pending, .success });
    state.enter_on_wait = 1;
    state.open_available = false;
    defer state.deinit();
    var prompt = BrowserOpenPrompt{ .url = "https://issuer.test/oauth/device", .enabled = true };

    var token = try pollForTokenWithDeps(alloc, oauth_transport.unavailable_provider, testMetadata(), "client", testDevice(), &prompt, state.deps());
    defer token.deinit(alloc);

    try std.testing.expectEqual(@as(usize, 3), state.poll_index);
    try std.testing.expectEqual(@as(usize, 1), state.open_count);
    try std.testing.expect(prompt.opened);
}

test "login polling continues when the URL opener fails" {
    const alloc = std.testing.allocator;
    var state = LoginPollTestState.init(alloc, &.{ .pending, .pending, .success });
    state.enter_on_wait = 1;
    state.open_error = true;
    defer state.deinit();
    var prompt = BrowserOpenPrompt{ .url = "https://issuer.test/oauth/device", .enabled = true };

    var token = try pollForTokenWithDeps(alloc, oauth_transport.unavailable_provider, testMetadata(), "client", testDevice(), &prompt, state.deps());
    defer token.deinit(alloc);

    try std.testing.expectEqual(@as(usize, 3), state.poll_index);
    try std.testing.expectEqual(@as(usize, 1), state.open_count);
    try std.testing.expect(prompt.opened);
}

test "login polling slow_down increases the next interval" {
    const alloc = std.testing.allocator;
    var state = LoginPollTestState.init(alloc, &.{ .slow_down, .success });
    defer state.deinit();
    var prompt = BrowserOpenPrompt{ .url = "https://issuer.test/oauth/device" };

    var token = try pollForTokenWithDeps(alloc, oauth_transport.unavailable_provider, testMetadata(), "client", testDevice(), &prompt, state.deps());
    defer token.deinit(alloc);

    try std.testing.expectEqual(@as(usize, 2), state.poll_index);
    try std.testing.expectEqual(@as(usize, 60), state.sleep_calls.items.len);
    for (state.sleep_calls.items) |sleep_ms| {
        try std.testing.expectEqual(@as(u64, 100), sleep_ms);
    }
}

test "login polling disabled browser prompt still polls immediately" {
    const alloc = std.testing.allocator;
    var state = LoginPollTestState.init(alloc, &.{ .pending, .success });
    state.enter_on_wait = 1;
    defer state.deinit();
    var prompt = BrowserOpenPrompt{ .url = "https://issuer.test/oauth/device", .enabled = false };

    var token = try pollForTokenWithDeps(alloc, oauth_transport.unavailable_provider, testMetadata(), "client", testDevice(), &prompt, state.deps());
    defer token.deinit(alloc);

    try std.testing.expectEqual(@as(usize, 2), state.poll_index);
    try std.testing.expectEqual(@as(usize, 0), state.wait_calls.items.len);
    try std.testing.expectEqual(@as(usize, 0), state.open_count);
    try std.testing.expectEqual(@as(usize, 10), state.sleep_calls.items.len);
    for (state.sleep_calls.items) |sleep_ms| {
        try std.testing.expectEqual(@as(u64, 100), sleep_ms);
    }
}

test "login polling rejects invalid provider timing values" {
    const alloc = std.testing.allocator;
    var state = LoginPollTestState.init(alloc, &.{});
    defer state.deinit();
    var prompt = BrowserOpenPrompt{ .url = "https://issuer.test/oauth/device" };

    var device = testDevice();
    device.expires_in = -1;
    try std.testing.expectError(
        oauth.OAuthError.InvalidOAuthResponse,
        pollForTokenWithDeps(alloc, oauth_transport.unavailable_provider, testMetadata(), "client", device, &prompt, state.deps()),
    );

    device = testDevice();
    device.interval = @intCast(max_poll_interval_ms / std.time.ms_per_s + 1);
    try std.testing.expectError(
        oauth.OAuthError.InvalidOAuthResponse,
        pollForTokenWithDeps(alloc, oauth_transport.unavailable_provider, testMetadata(), "client", device, &prompt, state.deps()),
    );
    try std.testing.expectEqual(@as(usize, 0), state.poll_index);
}

test "login browser opener respects environment tty and platform gates" {
    try std.testing.expect(!browserOpenEnabled(true, true, host.nativeForOs(.macos)));
    try std.testing.expect(!browserOpenEnabled(false, false, host.nativeForOs(.macos)));
    try std.testing.expect(!browserOpenEnabled(false, true, host.nativeForOs(.linux)));
    try std.testing.expect(browserOpenEnabled(false, true, host.nativeForOs(.macos)));
}

/// Scripted stdin for `waitForEnterFrom`: each call counts, and a test sets what it answers.
const FakeEnterInput = struct {
    var ready: usize = 0;
    var revents: i16 = 0;
    var read_error = false;
    var read_bytes: []const u8 = "";
    var gone = false;
    var reads: usize = 0;
    var sleeps: usize = 0;

    fn reset() void {
        ready = 0;
        revents = 0;
        read_error = false;
        read_bytes = "";
        gone = false;
        reads = 0;
        sleeps = 0;
    }

    fn poll(fds: []std.posix.pollfd, _: i32) std.posix.PollError!usize {
        fds[0].revents = revents;
        return ready;
    }

    fn read(_: std.posix.fd_t, buffer: []u8) std.posix.ReadError!usize {
        reads += 1;
        if (read_error) return error.InputOutput;
        const n = @min(read_bytes.len, buffer.len);
        @memcpy(buffer[0..n], read_bytes[0..n]);
        return n;
    }

    fn isGone(_: std.posix.fd_t, _: anyerror) bool {
        return gone;
    }

    fn inputGone(_: std.posix.fd_t) bool {
        return gone;
    }

    fn sleep(_: u64) void {
        sleeps += 1;
    }

    fn waitForEnter(timeout_ms: u64) error{TerminalHungUp}!bool {
        return waitForEnterFrom(std.posix.STDIN_FILENO, timeout_ms, poll, read, isGone, inputGone, sleep);
    }
};

test "waiting for Enter with a huge timeout does not overflow its slice" {
    FakeEnterInput.reset();
    try std.testing.expectEqual(false, try FakeEnterInput.waitForEnter(std.math.maxInt(u64)));
    try std.testing.expectEqual(@as(usize, 0), FakeEnterInput.reads);
}

test "a gone terminal that reads EIO ends the wait for Enter with TerminalHungUp, without a browser" {
    FakeEnterInput.reset();
    FakeEnterInput.ready = 1;
    FakeEnterInput.revents = std.posix.POLL.IN;
    FakeEnterInput.read_error = true;
    FakeEnterInput.gone = true;
    try std.testing.expectError(error.TerminalHungUp, FakeEnterInput.waitForEnter(100));
    try std.testing.expectEqual(@as(usize, 0), FakeEnterInput.sleeps);
}

test "a live terminal that reads EIO waits out its slice and reports no Enter" {
    FakeEnterInput.reset();
    FakeEnterInput.ready = 1;
    FakeEnterInput.revents = std.posix.POLL.IN;
    FakeEnterInput.read_error = true;
    try std.testing.expectEqual(false, try FakeEnterInput.waitForEnter(100));
    try std.testing.expectEqual(@as(usize, 1), FakeEnterInput.sleeps);
}

test "a hang-up on a gone terminal with no input ends the wait with TerminalHungUp, without reading" {
    FakeEnterInput.reset();
    FakeEnterInput.ready = 1;
    FakeEnterInput.revents = std.posix.POLL.HUP;
    FakeEnterInput.gone = true;
    try std.testing.expectError(error.TerminalHungUp, FakeEnterInput.waitForEnter(100));
    try std.testing.expectEqual(@as(usize, 0), FakeEnterInput.reads);
    try std.testing.expectEqual(@as(usize, 0), FakeEnterInput.sleeps);
}

test "a hang-up on a live terminal with no input waits out its slice instead of spinning" {
    FakeEnterInput.reset();
    FakeEnterInput.ready = 1;
    FakeEnterInput.revents = std.posix.POLL.HUP;
    try std.testing.expectEqual(false, try FakeEnterInput.waitForEnter(100));
    try std.testing.expectEqual(@as(usize, 0), FakeEnterInput.reads);
    try std.testing.expectEqual(@as(usize, 1), FakeEnterInput.sleeps);
}

test "a typed line is Enter" {
    FakeEnterInput.reset();
    FakeEnterInput.ready = 1;
    FakeEnterInput.revents = std.posix.POLL.IN;
    FakeEnterInput.read_bytes = "ok\n";
    try std.testing.expectEqual(true, try FakeEnterInput.waitForEnter(100));
    try std.testing.expectEqual(@as(usize, 0), FakeEnterInput.sleeps);
}

test "a wait that times out reads nothing and sleeps nothing more" {
    FakeEnterInput.reset();
    FakeEnterInput.ready = 0;
    try std.testing.expectEqual(false, try FakeEnterInput.waitForEnter(100));
    try std.testing.expectEqual(@as(usize, 0), FakeEnterInput.reads);
    try std.testing.expectEqual(@as(usize, 0), FakeEnterInput.sleeps);
}

test "end of input on a gone terminal ends the wait with TerminalHungUp" {
    FakeEnterInput.reset();
    FakeEnterInput.ready = 1;
    FakeEnterInput.revents = std.posix.POLL.IN;
    FakeEnterInput.gone = true;
    try std.testing.expectError(error.TerminalHungUp, FakeEnterInput.waitForEnter(100));
}

test "end of input on a live terminal still counts as Enter, as before" {
    FakeEnterInput.reset();
    FakeEnterInput.ready = 1;
    FakeEnterInput.revents = std.posix.POLL.IN;
    try std.testing.expectEqual(true, try FakeEnterInput.waitForEnter(100));
}
