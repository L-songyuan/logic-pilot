import AppKit
import CryptoKit
import Foundation

struct CommandCatalog {
    static func stamp(_ session: Session) -> String {
        let prefs = CFPreferencesCopyAppValue("KeyCommands" as CFString, logicBundle as CFString) as? Obj ?? [:]
        let data = (try? JSONSerialization.data(withJSONObject: prefs, options: .sortedKeys)) ?? Data()
        return hashKey(
            session.processStamp, Data(SHA256.hash(data: data)).base64EncodedString(),
            session.root.ref("AXMenuBar")?.children.dropFirst(2).first?.title ?? "")
    }
    static func location() throws -> URL {
        let dir = try fm.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("local.logicpilot")
        return dir.appendingPathComponent("commands-v1.json")
    }
    static func isEditor(_ w: Window) -> Bool {
        let n = norm(w.title)
        return ["键盘命令分配", "Key Command Assignments", "Key Commands", "按鍵指令"].contains { n.hasPrefix(norm($0)) }
    }
    static func capture(_ w: Window, session: Session) throws -> Obj {
        guard let table = w.element.find(3, limit: 110, { $0.role == "AXOutline" }) else {
            throw Problem("no_key_table", "Logic Key Commands list unavailable.")
        }
        if let search = w.element.children.first(where: { $0.subrole == "AXSearchField" }),
            !search.string("AXValue").isEmpty
        {
            throw Problem("key_filter", "Clear the existing command search before indexing.")
        }
        let rows = table.elements("AXRows")
        guard rows.count > 0 && rows.count < 16000 else {
            throw Problem("key_empty", "Show all groups in Logic's Key Commands window.")
        }
        let stamp = stamp(session)
        var entries = [Obj]()
        var group = ""
        var groups = 0
        var unreadable = 0
        var collapsed = 0
        for (i, row) in rows.enumerated() {
            let cells = row.children
            guard let first = cells.first?.children.first?.string("AXValue"), !first.isEmpty else {
                unreadable += 1
                continue
            }
            if cells.count == 1 {
                group = first
                groups += 1
                if row.bool("AXDisclosing") == false { collapsed += 1 }
                continue
            }
            let key = cells[1].children.compactMap { $0.raw("AXValue") as? String }.joined()
            let title = first.hasSuffix(" *") ? String(first.dropLast(2)) : first
            entries.append([
                "row": i, "group": group, "name": title, "binding": key, "keyOnly": title != first,
                "command": "kc_" + hashKey(stamp, String(i), group, title, key),
            ])
        }
        guard entries.count > 0, table.elements("AXRows").count == rows.count, stamp == self.stamp(session) else {
            throw Problem("index_changed", "The Key Commands table changed while being indexed. Please re-read it.")
        }
        let cat: Obj = [
            "entries": entries, "version": stamp, "groups": groups, "unreadable": unreadable, "rows": rows.count,
            "bound": entries.filter { !$0.str("binding").isEmpty }.count, "collapsed": collapsed, "source": w.title,
            "captured": ISO8601DateFormatter().string(from: Date()),
        ]
        let path = try location()
        try JSONSerialization.data(withJSONObject: cat).write(to: path, options: .atomic)
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path.path)
        return cat
    }
    static func cached(_ args: Obj) throws -> Obj {
        let file = try location()
        guard let data = try? Data(contentsOf: file),
            let o = try? JSONSerialization.jsonObject(with: data) as? Obj
        else {
            throw Problem("refresh_required", "No local key command index. Use refresh with Logic active.")
        }
        var d = search(o, args: args)
        d["live"] = false
        d["warning"] =
            "Last observed key map, not validated against the current process. Invoke always requires a matching live map."
        return d
    }
    static func load(_ s: Session) throws -> Obj {
        let url = try location()
        guard let data = try? Data(contentsOf: url), let o = try? JSONSerialization.jsonObject(with: data) as? Obj,
            o.str("version") == stamp(s)
        else {
            throw Problem(
                "refresh_required",
                "Run logic_commands refresh. Cache is missing or the Logic process, language or key bindings changed."
            )
        }
        return o
    }
    static func search(_ catalog: Obj, args: Obj) -> Obj {
        var metadata = catalog
        let all = metadata.removeValue(forKey: "entries") as? [Obj] ?? []
        let q = norm(args.str("query"))
        let g = norm(args.str("group"))
        let list = all.filter { row in
            (q.isEmpty || norm(row.str("name")).contains(q) || norm(row.str("binding")) == q)
                && (g.isEmpty || norm(row.str("group")).contains(g))
                && (!args.flag("boundOnly") || !row.str("binding").isEmpty)
        }
        let offset = max(0, args.int("offset"))
        let limit = min(200, max(1, args.int("limit", 25)))
        metadata["commands"] = all.count
        metadata["matched"] = list.count
        metadata["offset"] = offset
        var counts = [String: Int]()
        for row in all {
            if let binding = KeyBinding(row.str("binding")) { counts[binding.chord, default: 0] += 1 }
        }
        metadata["items"] = list.dropFirst(offset).prefix(limit).map { item -> Obj in
            var entry = item
            if let b = KeyBinding(item.str("binding")) {
                entry["chord"] = b.chord
                entry["sharedBy"] = counts[b.chord]
                entry["keypadCheck"] = b.ambiguousKeypad
            }
            return entry
        }
        metadata["scope"] =
            "Logic's expanded Key Commands rows. Context and selection matter. An unbound item requires a menu or control."
        return observed(metadata)
    }
}
extension Session {
    func commands(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        if action == "refresh" {
            try checkAccess()
            if projectKey != nil { _ = try checkProject(args) }
            guard modalWindow == nil else { throw Problem("dialog_open", "Finish the current dialog first.") }
            var existing = winList.first(where: CommandCatalog.isEditor)
            let wasOpen = existing != nil
            if existing == nil {
                let item = try menuNamed([["Logic Pro"], ["键盘命令", "Key Commands"], ["编辑分配", "Edit Assignments"]])
                try runMenu(item)
                existing = waitFor(2) {
                    self.refresh()
                    return self.winList.first(where: CommandCatalog.isEditor)
                }
            }
            guard let w = existing else {
                throw Problem("editor_missing", "Open Logic Pro → Key Commands → Edit Assignments.")
            }
            defer {
                if !wasOpen, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid,
                    CommandCatalog.isEditor(w)
                {
                    try? w.element.ref("AXCloseButton")?.action()
                }
            }
            let catalog = try CommandCatalog.capture(w, session: self)
            var d = CommandCatalog.search(catalog, args: args)
            d["previouslyOpen"] = wasOpen
            return d
        }
        let catalog = try CommandCatalog.load(self)
        if action == "search" { return CommandCatalog.search(catalog, args: args) }
        if action == "invoke" {
            let rows = catalog["entries"] as? [Obj] ?? []
            guard let e = rows.first(where: { $0.str("command") == args.str("command") }) else {
                throw Problem("command_missing", "Search the current command catalog first.")
            }
            guard let binding = KeyBinding(e.str("binding")) else {
                throw Problem(
                    "no_binding",
                    "Unbound or unreadable command. Look for the corresponding menu entry or UI control.")
            }
            let targets = rows.filter { KeyBinding($0.str("binding"))?.chord == binding.chord }
            if targets.count > 1 || !["全局命令", "Global Commands"].contains(e.str("group")),
                args.str("group") != e.str("group")
            {
                throw Problem(
                    "context_required",
                    "Confirm the command group and focused editor. The same binding may run another command.",
                    ["matches": targets])
            }
            var keyName = binding.key
            if binding.ambiguousKeypad {
                guard ["main", "pad"].contains(args.str("keyboard")) else {
                    throw Problem(
                        "keypad_ambiguous",
                        "Specify keyboard=main or pad. Verify Logic's keypad icon for this command.")
                }
                if args.str("keyboard") == "pad" { keyName = "pad" + keyName }
            }
            let denied = [
                "关闭项目", "closeproject", "退出logic", "quitlogic", "新建项目", "newproject", "打开项目", "openproject", "不保存",
                "withoutsaving", "共享", "share",
            ]
            guard !denied.contains(where: { norm(e.str("name")).contains($0) }) else {
                throw Problem("project_command", "Use a guarded project action instead.")
            }
            var request = args
            request["key"] = keyName
            request["modifiers"] = binding.modifiers
            var d = try key(request)
            d["command"] = e
            return d
        }
        throw Problem("unknown_action", "Unknown key command action.")
    }
}

struct KeyBinding {
    let key: String
    let modifiers: [String]
    var chord: String { (modifiers + [key]).joined(separator: "+") }
    init?(_ glyph: String) {
        let table = ["⌘": "command", "⇧": "shift", "⌥": "option", "⌃": "control"]
        let keys = [
            "↑": "up", "↓": "down", "←": "left", "→": "right", "⌫": "delete", "⌦": "forwarddelete",
            "↩": "return", "⌅": "enter", "⇥": "tab", "⇞": "pageup", "⇟": "pagedown", "⤒": "home", "⤓": "end",
            "˽": "space", "空格键": "space", "Space": "space", "。": ".", "，": ",", "、": "\\", "【": "[", "】": "]",
            "；": ";", "·": "grave", "`": "grave", "*": "pad*",
        ]
        let chars = glyph.map(String.init)
        let mods = chars.prefix(while: { table[$0] != nil }).compactMap { table[$0] }
        let raw = chars.dropFirst(mods.count).joined()
        guard !raw.isEmpty else { return nil }
        let k = keys[raw] ?? raw.lowercased()
        guard keyMap[k] != nil else { return nil }
        key = k
        modifiers = mods.sorted()
    }
    var ambiguousKeypad: Bool {
        ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "/", "-", "=", "."].contains(key)
    }
}
