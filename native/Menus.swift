import AppKit
import Foundation

struct MenuItem {
    let element: Element
    let path: [String]
    let info: Obj
    let branch: Bool
    var detail: Obj {
        compact([
            "path": path, "enabled": info["AXEnabled"], "submenu": branch,
            "key": info["AXMenuItemCmdChar"], "modifiers": info["AXMenuItemCmdModifiers"],
            "virtualKey": info["AXMenuItemCmdVirtualKey"], "mark": info["AXMenuItemMarkChar"],
        ])
    }
}

extension Session {
    func menuItems(_ scope: [String] = [], query: String = "", leavesOnly: Bool = true) throws -> [MenuItem] {
        guard let bar = root.ref("AXMenuBar") else { throw Problem("no_menu", "Logic's menu bar is unavailable.") }
        var out = [MenuItem]()
        let needle = norm(query)
        var visited = 0
        func walk(_ items: [Element], _ parent: [String]) throws {
            guard parent.count < 14 else { return }
            for item in items {
                visited += 1
                guard visited <= 6000 else { throw Problem("menu_limit", "Use a narrower menu path.") }
                let a = item.batch([
                    "AXTitle", "AXEnabled", "AXMenuItemCmdChar", "AXMenuItemCmdModifiers", "AXMenuItemCmdVirtualKey",
                    "AXMenuItemMarkChar", "AXIdentifier",
                ])
                let name = a.str("AXTitle")
                if name.isEmpty { continue }
                if parent.isEmpty && (name == "Apple" || name == "") { continue }
                if parent.count < scope.count && norm(name) != norm(scope[parent.count]) { continue }
                let path = parent + [name]
                let submenus = item.children.filter { $0.role == "AXMenu" }
                let nested = !submenus.isEmpty
                if path.count >= scope.count && (!leavesOnly || !nested)
                    && (needle.isEmpty || norm(path.joined(separator: "/")).contains(needle))
                {
                    out.append(MenuItem(element: item, path: path, info: a, branch: nested))
                }
                for sub in submenus where path.count < scope.count || scope.isEmpty || !leavesOnly || nested {
                    try walk(sub.children, path)
                }
            }
        }
        // Apple's menu is never a Logic command even on a localized system.
        try walk(Array(bar.children.dropFirst()), [])
        return out
    }
    func resolveMenu(_ path: [String]) throws -> MenuItem {
        guard path.count >= 2 else { throw Problem("menu_path", "Provide every title in the menu path.") }
        let matches = try menuItems(path, leavesOnly: false).filter { $0.path.count == path.count && !$0.branch }
        guard matches.count == 1, let m = matches.first else {
            throw Problem(
                "menu_not_unique", "Refresh the exact menu path. The item is missing, ambiguous or has a submenu.",
                ["path": path, "count": matches.count])
        }
        guard m.element.enabled else {
            throw Problem("menu_disabled", "The item is disabled in this context.", m.detail)
        }
        return m
    }
    func menuNamed(_ titles: [[String]]) throws -> MenuItem {
        let local = root.ref("AXMenuBar")?.children.dropFirst(2).first?.title == "文件"
        let labels = titles.map { group -> String in
            if local { return group[0] }
            return group.count > 1 ? group[1] : group[0]
        }
        return try resolveMenu(labels)
    }
    func runMenu(_ item: MenuItem) throws {
        try ControlMode.requireInteractive("Menu dispatch")
        try checkAccess()
        try item.element.action()
    }
    func menu(_ args: Obj) throws -> Obj {
        switch try args.require("action") {
        case "list":
            let items = try menuItems(
                args.strings("path"), query: args.str("query"), leavesOnly: !args.flag("includeBranches"))
            let limit = max(1, min(args.int("limit", 40), 250))
            let offset = max(0, args.int("offset"))
            return observed([
                "count": items.count, "offset": offset, "items": items.dropFirst(offset).prefix(limit).map(\.detail),
                "context":
                    "Current Logic menu hierarchy. Modifiers: 1 Shift, 2 Option, 4 Control, 8 no Command. Lazy menus may require opening the parent.",
            ])
        case "invoke":
            guard args.flag("confirm") else {
                throw Problem(
                    "confirmation_required",
                    "Preview with list and specify confirm=true to invoke this exact command.")
            }
            let w = try window(args.require("window"))
            try assertWindow(w)
            if projectKey != nil { _ = try checkProject(args) }
            let item = try resolveMenu(args.strings("path"))
            if item.path.count > 1 && matches(item.path[0], ["文件", "File"])
                && matches(
                    item.path[1],
                    [
                        "新建", "New", "从模板新建", "New from Template", "打开", "Open", "打开最近使用", "Open Recent", "关闭",
                        "Close", "关闭项目", "Close Project", "复原到", "Revert To",
                    ])
            {
                throw Problem(
                    "use_project_tool", "Use logic_project to protect the current project before switching.")
            }
            let forbidden = ["services", "服务", "share", "共享", "hideothers", "隐藏其他", "quitlogicpro", "退出logicpro"]
            guard !item.path.contains(where: { forbidden.contains(norm($0)) }) else {
                throw Problem(
                    "outside_logic",
                    "Sharing, services, application quit and hiding other apps are outside this tool.")
            }
            try runMenu(item)
            ms(160)
            refresh()
            return sent(
                ["path": item.path, "after": overview()],
                "Logic accepted AXPress. Verify the intended result separately.")
        default: throw Problem("unknown_action", "Unknown menu action.")
        }
    }
}
