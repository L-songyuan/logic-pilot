import AppKit
import Foundation

extension Session {
    /// Menus in custom Logic controls temporarily appear as AXMenu at the focused
    /// element's ancestor, a window child or a CoreGraphics menu window (level 101).
    func popupRoot() -> Element? {
        func ancestor(_ start: Element?) -> Element? {
            var c = start
            var menu: Element?
            for _ in 0...14 {
                guard let e = c else { break }
                if e.role == "AXMenuBar" { return nil }
                if e.role == "AXMenu", (e.frame?.width ?? 0) > 0 { menu = e }
                c = e.ref("AXParent")
            }
            return menu
        }
        if let x = ancestor(focus) { return x }
        let rows =
            CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [Obj]
            ?? []
        for o in rows where o.int("kCGWindowOwnerPID") == Int(pid) && o.int("kCGWindowLayer") >= 100 {
            guard let b = o["kCGWindowBounds"] as? Obj else { continue }
            let x = Float((b.number("X") ?? 0) + (b.number("Width") ?? 0) / 2)
            let y = Float((b.number("Y") ?? 0) + (b.number("Height") ?? 0) / 2)
            var a: AXUIElement?
            if AXUIElementCopyElementAtPosition(root.ax, x, y, &a) == .success, let ax = a,
                let m = ancestor(Element(ax))
            {
                return m
            }
        }
        return nil
    }
    func triggerPopup(_ e: Element, context: Bool) throws -> Element {
        try ControlMode.requireInteractive("Popup tracking")
        try checkAccess()
        guard popupRoot() == nil else {
            throw Problem("menu_open", "Dismiss or inspect the existing menu before opening another.")
        }
        let key = context ? "AXShowMenu" : "AXPress"
        guard e.enabled, e.actions.contains(key) else {
            throw Problem("no_popup", "Requested popup action unavailable.")
        }
        Dispatch.mark("popup \(key)")
        AXUIElementSetMessagingTimeout(e.ax, 0.28)
        let err = AXUIElementPerformAction(e.ax, key as CFString)
        AXUIElementSetMessagingTimeout(e.ax, 1.8)
        // Logic often enters a nested AppKit tracking loop here. Never tap again on timeout.
        guard let menu = waitFor(1.3, step: 60, { self.popupRoot() }) else {
            throw Problem(
                "popup_unconfirmed", "No accessible menu appeared. Inspect state before retrying.",
                ["axResult": err.rawValue])
        }
        return menu
    }
    func popupEntries(_ menu: Element, prefix: [String] = [], query: String = "", limit: Int = 3000) -> [MenuItem] {
        var found = [MenuItem]()
        var remaining = limit
        let filter = norm(query)
        func walk(_ root: Element, _ current: [String]) {
            guard current.count < 10 else { return }
            for el in root.children {
                guard remaining > 0 else { return }
                remaining -= 1
                let a = el.batch(["AXTitle", "AXDescription", "AXMenuItemMarkChar", "AXEnabled", "AXMenuItemCmdChar"])
                let label = a.str("AXTitle").isEmpty ? a.str("AXDescription") : a.str("AXTitle")
                if label.isEmpty || (current.count < prefix.count && norm(prefix[current.count]) != norm(label)) {
                    continue
                }
                let path = current + [label]
                let children = el.children.filter { $0.role == "AXMenu" }
                if children.isEmpty, path.count >= prefix.count,
                    filter.isEmpty || norm(path.joined(separator: "/")).contains(filter)
                {
                    found.append(MenuItem(element: el, path: path, info: a, branch: false))
                }
                for child in children { walk(child, path) }
            }
        }
        walk(menu, [])
        return found
    }
    func choose(_ menu: Element, path: [String]) throws -> MenuItem {
        guard !path.isEmpty else { throw Problem("menu_path", "Provide a full menu path.") }
        let hits = popupEntries(menu, prefix: path).filter { $0.path.count == path.count }
        guard hits.count == 1, let item = hits.first, item.element.enabled else {
            throw Problem(
                "popup_no_match", "This exact option is missing, disabled or ambiguous. Inspect the menu.",
                ["path": path, "count": hits.count])
        }
        try checkAccess()
        try item.element.action()
        return item
    }
    func optionList(_ menu: Element, _ args: Obj) -> Obj {
        let items = popupEntries(menu, prefix: args.strings("path"), query: args.str("query"))
        let offset = max(0, args.int("offset"))
        let limit = max(1, min(200, args.int("limit", 35)))
        return observed([
            "matched": items.count, "offset": offset, "options": items.dropFirst(offset).prefix(limit).map(\.detail),
            "scope": "Current menu, up to 3000 elements. Open a specific branch for dynamic choices.",
        ])
    }
    func options(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        try checkAccess()
        let w = try window(args.require("window"))
        try assertWindow(w, allowDialog: true)
        if projectKey != nil { _ = try checkProject(args) }
        let menu: Element
        let fromRef = !args.str("ref").isEmpty
        if fromRef {
            guard args.flag("confirm"), action != "cancel" else {
                throw Problem(
                    "confirmation_required",
                    "Opening a menu invokes the supplied control. Confirm it is a menu control.")
            }
            let (ew, el) = try resolve(args.str("ref"))
            guard ew.key == w.key else { throw Problem("stale_window", "Control belongs to a different window.") }
            if let sheet = w.sheets.last, !el.isInside(sheet) {
                throw Problem("sheet_open", "Use controls in the active sheet.")
            }
            menu = try triggerPopup(el, context: args.flag("context"))
        } else {
            guard let current = popupRoot() else {
                throw Problem("no_menu", "Open a contextual or popup menu first, or specify a menu control ref.")
            }
            menu = current
        }
        var closeIfUnused = fromRef
        defer { if closeIfUnused { try? menu.action("AXCancel") } }
        switch action {
        case "list": return optionList(menu, args)
        case "cancel":
            try menu.action("AXCancel")
            ms(80)
            return popupRoot() == nil ? verified([:], "Menu dismissed.") : sent([:], "Check open menus.")
        case "choose":
            guard args.flag("confirm") else {
                throw Problem("confirmation_required", "Use confirm=true with a precise path.")
            }
            let picked = try choose(menu, path: args.strings("path"))
            closeIfUnused = false
            ms(150)
            refresh()
            return sent(
                ["chosen": picked.path, "after": overview()], "Menu selection sent. Check the affected setting.")
        default: throw Problem("unknown_action", "Unsupported menu action.")
        }
    }
}
