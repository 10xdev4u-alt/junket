//! `junket completion bash|zsh|fish`: prints a completion script built from the
//! same command specs help and parsing read, and from the settings list.
//!
//! Every script walks the command line the same way. Words that name a
//! subcommand move down the command tree, flags are skipped along with the
//! value a flag takes, and any other word is an argument. At the cursor it
//! offers, in order: a flag's fixed values, the flags of the current command
//! when the word starts with `-`, setting keys after `junket config get|set|unset`,
//! and otherwise the command's subcommands. It never runs junket, so Tab works
//! offline and without touching the session store.

const std = @import("std");
const fmt_rt = @import("../shared/fmt_rt.zig");
const cold_blob = @import("../shared/cold_blob.zig");
const command_specs = @import("../slash_commands/command_specs.zig");
const cli_config = @import("cli_config.zig");
const cli_flags = @import("cli_flags.zig");
const settings_keys = @import("../config/settings_keys.zig");

const Allocator = std.mem.Allocator;
const Writer = std.Io.Writer;
const OptionDoc = command_specs.OptionDoc;
const PackedOptionList = command_specs.PackedOptionList;
const PackedSubcommand = command_specs.PackedSubcommand;

pub const Shell = enum { bash, zsh, fish };

pub fn parseShell(name: []const u8) ?Shell {
    return std.meta.stringToEnum(Shell, name);
}

const Entry = struct {
    name: []const u8,
    description: []const u8,
};

/// One place in the command tree: `config set` has `path` "config set".
const Node = struct {
    path: []const u8,
    words: std.ArrayList(Entry) = .empty,
    flags: std.ArrayList(Entry) = .empty,
    keys: KeyList = .none,
};

/// Which setting keys a word's `<key>` takes: every key for `config get`,
/// only the ones `junket config set` changes for `set` and `unset`.
const KeyList = enum { none, all, settable };

const ValueList = struct {
    flag: []const u8,
    values: []const []const u8,
};

/// What every script needs, read once from the registries.
const Model = struct {
    nodes: std.ArrayList(Node) = .empty,
    /// Flags that take a value, so the walk skips the word after them.
    value_flags: std.ArrayList([]const u8) = .empty,
    /// Fixed values by flag. The first list seen for a flag wins.
    values: std.ArrayList(ValueList) = .empty,
    setting_keys: std.ArrayList([]const u8) = .empty,
    settable_keys: std.ArrayList([]const u8) = .empty,

    fn addSettingKey(self: *Model, arena: Allocator, key: []const u8) !void {
        try self.setting_keys.append(arena, key);
        if (cli_config.settable(key)) try self.settable_keys.append(arena, key);
    }

    fn node(self: *Model, arena: Allocator, path: []const u8) !*Node {
        for (self.nodes.items) |*existing| {
            if (std.mem.eql(u8, existing.path, path)) return existing;
        }
        try self.nodes.append(arena, .{ .path = path });
        return &self.nodes.items[self.nodes.items.len - 1];
    }

    fn noteFlag(self: *Model, arena: Allocator, name: []const u8, takes_value: bool, values: []const []const u8) !void {
        if (takes_value and !contains(self.value_flags.items, name)) try self.value_flags.append(arena, name);
        if (values.len == 0) return;
        for (self.values.items) |entry| {
            if (std.mem.eql(u8, entry.flag, name)) return;
        }
        try self.values.append(arena, .{ .flag = name, .values = values });
    }
};

fn contains(list: []const []const u8, item: []const u8) bool {
    for (list) |existing| {
        if (std.mem.eql(u8, existing, item)) return true;
    }
    return false;
}

fn addEntry(arena: Allocator, list: *std.ArrayList(Entry), entry: Entry) !void {
    for (list.items) |existing| {
        if (std.mem.eql(u8, existing.name, entry.name)) return;
    }
    try list.append(arena, entry);
}

/// A flag's fixed values: its `values` list, or the alternatives written in
/// its placeholder, such as `today`, `7d`, and `month` in `--period <today|7d|month>`.
/// The caller owns the result when it isn't `doc.values`.
pub fn fixedValues(arena: Allocator, doc: OptionDoc) ![]const []const u8 {
    if (doc.values.len > 0) return doc.values;
    return placeholderValues(arena, doc.flag);
}

fn placeholderValues(arena: Allocator, usage: []const u8) ![]const []const u8 {
    const space = std.mem.findScalarLast(u8, usage, ' ') orelse return &.{};
    var placeholder = usage[space + 1 ..];
    if (placeholder.len < 2) return &.{};
    const open = placeholder[0];
    const close = placeholder[placeholder.len - 1];
    if (!((open == '<' and close == '>') or (open == '[' and close == ']'))) return &.{};
    placeholder = placeholder[1 .. placeholder.len - 1];
    if (std.mem.findScalar(u8, placeholder, '|') == null) return &.{};
    var list: std.ArrayList([]const u8) = .empty;
    var it = std.mem.splitScalar(u8, placeholder, '|');
    while (it.next()) |alternative| {
        if (alternative.len == 0 or std.mem.findAny(u8, alternative, "<>[] ") != null) continue;
        try list.append(arena, alternative);
    }
    return list.items;
}

fn packedOptionValues(arena: Allocator, options: PackedOptionList, index: usize) ![]const []const u8 {
    const packed_values = options.valuesBytes(index);
    if (packed_values.len > 0) {
        var list: std.ArrayList([]const u8) = .empty;
        var iter: command_specs.PackedWordIter = .{ .bytes = packed_values };
        while (iter.next()) |word| try list.append(arena, word);
        return list.items;
    }
    return placeholderValues(arena, options.flag(index));
}

fn addOptions(model: *Model, arena: Allocator, target: *Node, options: PackedOptionList) !void {
    for (0..options.len()) |index| {
        if (options.replacement(index) != null or options.hidden(index)) continue;
        const flag = options.flag(index);
        const name = cli_flags.flagName(flag);
        if (!std.mem.startsWith(u8, name, "-") or std.mem.eql(u8, name, "--")) continue;
        try addEntry(arena, &target.flags, .{ .name = name, .description = options.description(index) });
        try model.noteFlag(arena, name, cli_flags.takesValue(flag), try packedOptionValues(arena, options, index));
    }
}

const help_flag: Entry = .{ .name = "--help", .description = "Show help for this command" };

/// A word offers only the flags it declares, plus `--help`: a parent's flags
/// may not apply, as `--api-key` doesn't after `junket login codex`.
fn addSubcommands(
    model: *Model,
    arena: Allocator,
    registry: command_specs.TopLevelRegistry,
    parent_path: []const u8,
    subcommands: []const PackedSubcommand,
) !void {
    for (subcommands) |sub| {
        const name = sub.name(registry.blob);
        {
            const parent = try model.node(arena, parent_path);
            try addEntry(arena, &parent.words, .{ .name = name, .description = sub.description.slice(registry.blob) });
        }
        const path = try fmt_rt.allocPrint(arena, "{s} {s}", .{ parent_path, name });
        const child = try model.node(arena, path);
        try addOptions(model, arena, child, registry.subcommandOptions(sub));
        try addEntry(arena, &child.flags, help_flag);
        if (sub.takesSettingKey(registry.blob)) child.keys = if (sub.settable_key) .settable else .all;
        try addSubcommands(model, arena, registry, path, registry.subcommandChildren(sub));
    }
}

/// The spellings in a top-level flag's usage: `--fast` and `--no-fast` in
/// `--fast, --no-fast`, and `--resume` in `-r, --resume [last|<id>]`.
/// The placeholder after the last spelling belongs to every spelling, so `-r`
/// takes a value too. Only long spellings are offered; a short one is still
/// read, so the value after it is skipped and completed.
fn addTopLevelFlag(model: *Model, arena: Allocator, root: *Node, blob: []const u8, flag: command_specs.PackedFlag, values_by_flag: []const ValueList) !void {
    const usage = flag.usage.slice(blob);
    const description = flag.description.slice(blob);
    const takes_value = std.mem.findScalarLast(u8, usage, ' ') != null and
        std.mem.findAny(u8, usage, "<[") != null;
    var values = try placeholderValues(arena, usage);
    var parts = std.mem.splitSequence(u8, usage, ", ");
    while (parts.next()) |part| {
        const end = std.mem.findScalar(u8, part, ' ') orelse part.len;
        const name = part[0..end];
        if (!std.mem.startsWith(u8, name, "-")) continue;
        for (values_by_flag) |entry| {
            if (values.len == 0 and std.mem.eql(u8, entry.flag, name)) values = entry.values;
        }
        if (std.mem.startsWith(u8, name, "--")) {
            try addEntry(arena, &root.flags, .{ .name = name, .description = description });
        }
        try model.noteFlag(arena, name, takes_value, values);
    }
}

fn buildModel(arena: Allocator, registry: command_specs.TopLevelRegistry, launch_options: PackedOptionList) !Model {
    var model: Model = .{};
    _ = try model.node(arena, "");

    for (registry.specs) |spec| {
        if (registry.skipsKind(spec.kind) or spec.hidden_from_top_level_help) continue;
        const token = spec.token.slice(registry.blob);
        {
            const root = try model.node(arena, "");
            try addEntry(arena, &root.words, .{ .name = token, .description = spec.summary.slice(registry.blob) });
        }
        const command = try model.node(arena, token);
        try addOptions(&model, arena, command, registry.specOptions(spec));
        try addEntry(arena, &command.flags, help_flag);
        try addSubcommands(&model, arena, registry, token, registry.specSubcommands(spec));
    }

    // The launch flags' values, such as `--permission-mode`'s, also complete
    // the same flags written before the command.
    var launch_model: Model = .{};
    var scratch: Node = .{ .path = "" };
    try addOptions(&launch_model, arena, &scratch, launch_options);
    const root = try model.node(arena, "");
    for (registry.flags) |flag| try addTopLevelFlag(&model, arena, root, registry.blob, flag, launch_model.values.items);

    for (settings_keys.keys) |key| {
        // Old names, maps, a key junket refuses, and `$schema`, which is for
        // editors, are not settings to offer.
        if (key.deprecated() or key.map or key.kind == .refused or key.where == .editor) continue;
        if (key.children().len == 0) {
            try model.addSettingKey(arena, key.name);
            continue;
        }
        for (key.children()) |child| {
            try model.addSettingKey(arena, try fmt_rt.allocPrint(arena, "{s}.{s}", .{ key.name, child }));
        }
    }
    return model;
}

/// Writes the completion script for `shell`.
pub fn writeScript(
    alloc: Allocator,
    writer: *Writer,
    shell: Shell,
    registry: command_specs.TopLevelRegistry,
    launch_options: PackedOptionList,
) !void {
    var arena_state = std.heap.ArenaAllocator.init(alloc);
    defer arena_state.deinit();
    const model = try buildModel(arena_state.allocator(), registry, launch_options);
    try writeTemplated(writer, shell, &model);
}

const Slot = enum {
    words,
    flags,
    values,
    takes_value,
    takes_key,
    keys,
    takes_settable_key,
    settable_keys,
};

const slot_markers = [_]struct { marker: []const u8, slot: Slot }{
    .{ .marker = "@@WORDS@@", .slot = .words },
    .{ .marker = "@@FLAGS@@", .slot = .flags },
    .{ .marker = "@@VALUES@@", .slot = .values },
    .{ .marker = "@@TAKES_VALUE@@", .slot = .takes_value },
    .{ .marker = "@@TAKES_KEY@@", .slot = .takes_key },
    .{ .marker = "@@KEYS@@", .slot = .keys },
    .{ .marker = "@@TAKES_SETTABLE_KEY@@", .slot = .takes_settable_key },
    .{ .marker = "@@SETTABLE_KEYS@@", .slot = .settable_keys },
};

fn writeTemplated(w: *Writer, shell: Shell, model: *const Model) !void {
    var rest = cold_blob.completion_scripts.slice(@backingInt(shell));
    for (slot_markers) |entry| {
        const at = std.mem.find(u8, rest, entry.marker) orelse unreachable;
        try w.writeAll(rest[0..at]);
        try writeSlot(w, shell, model, entry.slot);
        rest = rest[at + entry.marker.len ..];
    }
    try w.writeAll(rest);
}

fn writeSlot(w: *Writer, shell: Shell, model: *const Model, slot: Slot) !void {
    switch (slot) {
        .words => for (model.nodes.items) |n| {
            if (n.words.items.len == 0) continue;
            try writeEntryCase(w, shell, n.path, n.words.items);
        },
        .flags => for (model.nodes.items) |n| {
            if (n.flags.items.len == 0) continue;
            try writeEntryCase(w, shell, n.path, n.flags.items);
        },
        .values => for (model.values.items) |entry| {
            switch (shell) {
                .bash => {
                    try fmt_rt.print(w, "        {s}) echo '", .{entry.flag});
                    try writeWords(w, entry.values);
                    try w.writeAll("' ;;\n");
                },
                .zsh => {
                    try fmt_rt.print(w, "        {s}) reply=(", .{entry.flag});
                    try writeWords(w, entry.values);
                    try w.writeAll(") ;;\n");
                },
                .fish => {
                    try fmt_rt.print(w, "        case {s}\n            printf '%s\\n' ", .{entry.flag});
                    try writeWords(w, entry.values);
                    try w.writeByte('\n');
                },
            }
        },
        .takes_value => switch (shell) {
            .bash, .zsh => try writeAlternatives(w, model.value_flags.items, false),
            .fish => try writeWords(w, model.value_flags.items),
        },
        .takes_key => switch (shell) {
            .bash, .zsh => try writeKeyPaths(w, model, true, .all),
            .fish => try writeFishKeyPaths(w, model, .all),
        },
        .keys => try writeWords(w, model.setting_keys.items),
        .takes_settable_key => switch (shell) {
            .bash, .zsh => try writeKeyPaths(w, model, true, .settable),
            .fish => try writeFishKeyPaths(w, model, .settable),
        },
        .settable_keys => try writeWords(w, model.settable_keys.items),
    }
}

fn writeEntryCase(w: *Writer, shell: Shell, path: []const u8, entries: []const Entry) !void {
    switch (shell) {
        .bash => {
            try fmt_rt.print(w, "        '{s}') echo '", .{path});
            try writeNames(w, entries);
            try w.writeAll("' ;;\n");
        },
        .zsh => {
            try fmt_rt.print(w, "        '{s}') reply=(", .{path});
            try writeZshEntries(w, entries);
            try w.writeAll(") ;;\n");
        },
        .fish => {
            try fmt_rt.print(w, "        case '{s}'\n            printf '%s\\t%s\\n'", .{path});
            try writeFishEntries(w, entries);
            try w.writeByte('\n');
        },
    }
}

fn writeNames(w: *Writer, entries: []const Entry) !void {
    for (entries, 0..) |entry, i| {
        if (i > 0) try w.writeByte(' ');
        try w.writeAll(entry.name);
    }
}

fn writeWords(w: *Writer, words: []const []const u8) !void {
    for (words, 0..) |word, i| {
        if (i > 0) try w.writeByte(' ');
        try w.writeAll(word);
    }
}

/// `a|b|c` for a shell `case` pattern, each quoted when `quote` is set.
fn writeAlternatives(w: *Writer, words: []const []const u8, quote: bool) !void {
    if (words.len == 0) return w.writeAll("''");
    for (words, 0..) |word, i| {
        if (i > 0) try w.writeByte('|');
        if (quote) try fmt_rt.print(w, "'{s}'", .{word}) else try w.writeAll(word);
    }
}

fn writeFishKeyPaths(w: *Writer, model: *const Model, list: KeyList) !void {
    var first = true;
    for (model.nodes.items) |n| {
        if (n.keys != list) continue;
        if (!first) try w.writeByte(' ');
        first = false;
        try fmt_rt.print(w, "'{s}'", .{n.path});
    }
}

fn writeKeyPaths(w: *Writer, model: *const Model, quote: bool, list: KeyList) !void {
    var first = true;
    for (model.nodes.items) |n| {
        if (n.keys != list) continue;
        if (!first) try w.writeByte('|');
        first = false;
        if (quote) try fmt_rt.print(w, "'{s}'", .{n.path}) else try w.writeAll(n.path);
    }
    if (first) try w.writeAll("''");
}

/// `'name:description'` items for `_describe`, quoted for zsh.
fn writeZshEntries(w: *Writer, entries: []const Entry) !void {
    for (entries, 0..) |entry, i| {
        if (i > 0) try w.writeByte(' ');
        try w.writeByte('\'');
        try writeEscaped(w, entry.name, .zsh_name);
        if (entry.description.len > 0) {
            try w.writeByte(':');
            try writeEscaped(w, entry.description, .zsh);
        }
        try w.writeByte('\'');
    }
}

/// ` name 'description'` pairs for `printf '%s\t%s\n'`, quoted for fish.
fn writeFishEntries(w: *Writer, entries: []const Entry) !void {
    for (entries) |entry| {
        try w.writeAll(" '");
        try writeEscaped(w, entry.name, .fish);
        try w.writeAll("' '");
        try writeEscaped(w, entry.description, .fish);
        try w.writeByte('\'');
    }
}

const Quoting = enum { zsh, zsh_name, fish };

/// Writes `text` for the inside of a single-quoted string.
fn writeEscaped(w: *Writer, text: []const u8, quoting: Quoting) !void {
    for (text) |byte| switch (quoting) {
        .zsh, .zsh_name => switch (byte) {
            '\'' => try w.writeAll("'\\''"),
            ':' => if (quoting == .zsh_name) try w.writeAll("\\:") else try w.writeByte(':'),
            else => try w.writeByte(byte),
        },
        .fish => switch (byte) {
            '\'' => try w.writeAll("\\'"),
            '\\' => try w.writeAll("\\\\"),
            else => try w.writeByte(byte),
        },
    };
}

test "a flag's fixed values come from its list or its placeholder" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const period = try fixedValues(arena, .{ .flag = "--period <today|7d|month>", .description = "" });
    try std.testing.expectEqual(@as(usize, 3), period.len);
    try std.testing.expectEqualStrings("7d", period[1]);
    const listed = try fixedValues(arena, .{ .flag = "--permission-mode <mode>", .description = "", .values = &.{ "ask", "auto" } });
    try std.testing.expectEqualStrings("auto", listed[1]);
    try std.testing.expectEqual(@as(usize, 0), (try fixedValues(arena, .{ .flag = "--limit <1-100>", .description = "" })).len);
    try std.testing.expectEqual(@as(usize, 0), (try fixedValues(arena, .{ .flag = "--model <id>", .description = "" })).len);
    const resume_values = try placeholderValues(arena, "--resume [last|<id>|<folder>]");
    try std.testing.expectEqual(@as(usize, 1), resume_values.len);
    try std.testing.expectEqualStrings("last", resume_values[0]);
}

test "the model follows subcommands, keeps parent flags, and marks setting-key paths" {
    var arena_state = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena_state.deinit();
    const arena = arena_state.allocator();
    const specs = [_]command_specs.TopLevelSpec{.{
        .kind = .config,
        .token = "config",
        .usage = "config",
        .summary = "Show and change junket settings",
        .options = &.{.{ .flag = "--global", .description = "Only the profile" }},
        .subcommands = &.{
            .{ .usage = "get <key>", .description = "Print a value" },
            .{ .usage = "trust", .description = "", .subcommands = &.{.{ .usage = "reset", .description = "Forget" }} },
        },
    }};
    const registry = command_specs.TopLevelRegistry.fromSpec(.{
        .specs = &specs,
        .description = "",
        .interactive_hint = "",
        .flags = &.{.{ .usage = "--permission-mode <mode>", .description = "Set the mode" }},
    });
    const launch = command_specs.packOptions(&.{.{ .flag = "--permission-mode <mode>", .description = "", .values = &.{ "ask", "auto" } }});
    const model = try buildModel(arena, registry, launch);

    var get: ?Node = null;
    var reset: ?Node = null;
    for (model.nodes.items) |n| {
        if (std.mem.eql(u8, n.path, "config get")) get = n;
        if (std.mem.eql(u8, n.path, "config trust reset")) reset = n;
    }
    try std.testing.expectEqual(KeyList.all, get.?.keys);
    // A word offers its own flags and --help, not its parent's.
    try std.testing.expectEqual(@as(usize, 1), get.?.flags.items.len);
    try std.testing.expectEqualStrings("--help", reset.?.flags.items[0].name);
    try std.testing.expect(contains(model.value_flags.items, "--permission-mode"));
    try std.testing.expectEqualStrings("auto", model.values.items[0].values[1]);
    try std.testing.expect(contains(model.setting_keys.items, "status_line.context"));
    try std.testing.expect(!contains(model.setting_keys.items, "notifications.turn_end"));
    try std.testing.expect(!contains(model.setting_keys.items, "models"));
    try std.testing.expect(contains(model.settable_keys.items, "fast_mode"));
    try std.testing.expect(contains(model.setting_keys.items, "permission_mode"));
    try std.testing.expect(!contains(model.settable_keys.items, "permission_mode"));
}

test "descriptions are quoted for each shell" {
    var buffer: [64]u8 = undefined;
    var w: Writer = .fixed(&buffer);
    try writeEscaped(&w, "it's: here", .zsh);
    try std.testing.expectEqualStrings("it'\\''s: here", w.buffered());
    w = .fixed(&buffer);
    try writeEscaped(&w, "a:b", .zsh_name);
    try std.testing.expectEqualStrings("a\\:b", w.buffered());
    w = .fixed(&buffer);
    try writeEscaped(&w, "it's \\n", .fish);
    try std.testing.expectEqualStrings("it\\'s \\\\n", w.buffered());
}

test "completion script templates inflate byte for byte with pinned SHA-256" {
    const Sha256 = std.crypto.hash.sha2.Sha256;
    const cases = [_]struct {
        shell: Shell,
        expected: []const u8,
        digest: [Sha256.digest_length]u8,
    }{
        .{
            .shell = .bash,
            .expected = @embedFile("completion_bash_template.txt"),
            .digest = .{
                0xb9, 0x51, 0x5b, 0xee, 0x91, 0x6a, 0x51, 0x9e,
                0xc2, 0x25, 0x93, 0x7b, 0xf9, 0xa8, 0x11, 0x57,
                0xa2, 0xc0, 0x8b, 0xec, 0xe9, 0x2b, 0x6f, 0xfc,
                0x03, 0xcf, 0x55, 0x4e, 0x80, 0x34, 0x38, 0x32,
            },
        },
        .{
            .shell = .zsh,
            .expected = @embedFile("completion_zsh_template.txt"),
            .digest = .{
                0xe6, 0xe6, 0x4d, 0x19, 0x64, 0xfa, 0xa1, 0x53,
                0x54, 0xb1, 0x48, 0x00, 0x55, 0xf4, 0x91, 0xfc,
                0x41, 0x78, 0x26, 0xf5, 0xef, 0x67, 0x5b, 0x35,
                0xf8, 0x6f, 0x79, 0x3d, 0x08, 0x4f, 0xb8, 0xd6,
            },
        },
        .{
            .shell = .fish,
            .expected = @embedFile("completion_fish_template.txt"),
            .digest = .{
                0x2a, 0xe1, 0x89, 0xbd, 0x86, 0x3f, 0x4a, 0x64,
                0x45, 0x96, 0xa8, 0x95, 0x54, 0x98, 0xa0, 0xa1,
                0x73, 0xc6, 0xa0, 0x2a, 0x43, 0xba, 0x9b, 0x80,
                0x4c, 0x6f, 0x31, 0xf6, 0x36, 0x1f, 0xc1, 0x8a,
            },
        },
    };
    for (cases) |c| {
        const inflated = cold_blob.completion_scripts.slice(@backingInt(c.shell));
        try std.testing.expectEqualStrings(c.expected, inflated);
        var actual: [Sha256.digest_length]u8 = undefined;
        Sha256.hash(inflated, &actual, .{});
        try std.testing.expectEqualSlices(u8, &c.digest, &actual);
    }
}
