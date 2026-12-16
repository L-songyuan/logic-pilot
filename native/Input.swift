import AppKit
import CoreGraphics

let keyMap: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13,
    "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24,
    "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
    "return": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46,
    ".": 47, "tab": 48, "space": 49, "grave": 50, "delete": 51, "backspace": 51, "escape": 53,
    "f17": 64, "pad.": 65, "pad*": 67, "pad+": 69, "padclear": 71, "pad/": 75, "enter": 76, "pad-": 78,
    "f18": 79, "f19": 80, "pad=": 81, "pad0": 82, "pad1": 83, "pad2": 84, "pad3": 85, "pad4": 86,
    "pad5": 87, "pad6": 88, "pad7": 89, "f20": 90, "pad8": 91, "pad9": 92, "f5": 96, "f6": 97, "f7": 98,
    "f3": 99, "f8": 100, "f9": 101, "f11": 103, "f13": 105, "f16": 106, "f14": 107, "f10": 109, "f12": 111,
    "f15": 113, "help": 114, "home": 115, "pageup": 116, "forwarddelete": 117, "f4": 118, "end": 119,
    "f2": 120, "pagedown": 121, "f1": 122, "left": 123, "right": 124, "down": 125, "up": 126,
]
func eventFlags(_ names: [String]) throws -> CGEventFlags {
    var flags: CGEventFlags = []
    for name in names {
        switch name.lowercased() {
        case "command", "cmd", "⌘": flags.insert(.maskCommand)
        case "option", "alt", "⌥": flags.insert(.maskAlternate)
        case "control", "ctrl", "⌃": flags.insert(.maskControl)
        case "shift", "⇧": flags.insert(.maskShift)
        case "fn": flags.insert(.maskSecondaryFn)
        default: throw Problem("modifier", "Unknown modifier \(name).")
        }
    }
    return flags
}

extension Session {
    func sendKey(_ key: CGKeyCode, flags: CGEventFlags = [], times: Int = 1) throws {
        try ControlMode.requireInteractive("Keyboard input")
        guard CGPreflightPostEventAccess() else {
            throw Problem("events_permission", "Enable Accessibility for event posting.")
        }
        guard times > 0, times <= 32 else { throw Problem("repeat_range", "Maximum 32 repetitions.") }
        guard let down = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: true),
            let up = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false)
        else { throw Problem("keyboard_event", "Could not create a keyboard event.") }
        down.flags = flags
        up.flags = flags
        if let w = front, ["open-panel", "save-panel"].contains(w.element.identifier) {
            throw Problem("file_panel", "Use logic_files or a directly inspected panel control.")
        }
        for _ in 0..<times {
            try checkAccess()
            Dispatch.mark("key \(key)")
            down.postToPid(pid)
            ms(14)
            up.postToPid(pid)
            if times > 1 { ms(32) }
        }
    }
    func key(_ args: Obj) throws -> Obj {
        guard args.flag("confirm") else {
            throw Problem("confirmation_required", "Use confirm=true after checking current window and binding.")
        }
        let w = try window(args.require("window"))
        try assertWindow(w, allowDialog: true)
        if projectKey != nil { _ = try checkProject(args) }
        let flags = try eventFlags(args.strings("modifiers"))
        let key = args.str("key").lowercased()
        let code: CGKeyCode
        if let c = keyMap[key] {
            code = c
        } else if key.isEmpty, (0...126).contains(args.int("code", -1)) {
            code = CGKeyCode(args.int("code"))
        } else {
            throw Problem(
                "key_unknown", "Use a physical US key name, function key, arrow, or virtual key code.",
                ["keys": keyMap.keys.sorted()])
        }
        if flags.contains(.maskCommand) && [12, 13, 31, 45, 48, 4, 46, 49].contains(code)
            && flags.subtracting([.maskCommand, .maskAlternate, .maskShift]).isEmpty
        {
            throw Problem(
                "reserved",
                "Use project controls or an inspected menu for application and project lifecycle shortcuts.")
        }
        if let f = focus, f.subrole == "AXSecureTextField" {
            throw Problem("protected_field", "Secure field has focus.")
        }
        if let f = focus, ["AXTextArea", "AXComboBox", "AXTextField"].contains(f.role), f.canSet(),
            !args.flag("inField"),
            ![36, 53, 76, 48].contains(code)
        {
            throw Problem("text_editing", "Editable field has focus. Explicitly set inField for an editing key.")
        }
        if args.int("times", 1) > 1
            && (![123, 124, 125, 126, 115, 119, 116, 121].contains(code)
                || !flags.intersection([.maskCommand, .maskControl]).isEmpty)
        {
            throw Problem("unsafe_repeat", "Only navigation keys can repeat.")
        }
        try sendKey(code, flags: flags, times: args.int("times", 1))
        ms(115)
        refresh()
        return sent(
            ["code": Int(code), "after": overview()],
            "Sent to the Logic process only. Inspect the resulting state before relying on this shortcut.")
    }
    func hit(_ p: CGPoint, window: Window) throws {
        guard let id = window.cgID else { throw Problem("window_uncertain", "Cannot match a visible Logic window.") }
        var axHit: AXUIElement?
        var hitPID: pid_t = 0
        guard
            AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(p.x), Float(p.y), &axHit)
                == .success,
            let target = axHit, AXUIElementGetPid(target, &hitPID) == .success, hitPID == pid
        else {
            throw Problem("point_obscured", "The macOS hit test does not belong to Logic.")
        }
        let rows =
            CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [Obj]
            ?? []
        guard
            let row = rows.first(where: { o in
                // macOS can report a screen-size Dock layer that has no hit surface.
                if o.int("kCGWindowLayer") == 20,
                    NSRunningApplication(processIdentifier: pid_t(o.int("kCGWindowOwnerPID")))?.bundleIdentifier
                        == "com.apple.dock"
                {
                    return false
                }
                guard let b = o["kCGWindowBounds"] as? Obj, (o.number("kCGWindowAlpha") ?? 1) > 0.05 else {
                    return false
                }
                return CGRect(
                    x: b.number("X") ?? 0, y: b.number("Y") ?? 0, width: b.number("Width") ?? 0,
                    height: b.number("Height") ?? 0
                ).contains(p)
            }), row.int("kCGWindowOwnerPID") == Int(pid), row.int("kCGWindowNumber") == Int(id)
        else {
            throw Problem("point_obscured", "Point covered, offscreen or outside the chosen Logic window.")
        }
    }
    func mouse(
        window w: Window, start: CGPoint, end: CGPoint?, kind: String,
        flags: CGEventFlags, duration: Int, dx: Int = 0, dy: Int = 0
    ) throws {
        try ControlMode.requireInteractive("Mouse input")
        try assertWindow(w, allowDialog: true)
        guard CGPreflightPostEventAccess(), let f = w.element.frame, f.contains(start), f.contains(end ?? start),
            focus?.subrole != "AXSecureTextField"
        else { throw Problem("bad_point", "Use a point inside the indicated window. Check event permission.") }
        if let sheet = w.sheets.last,
            sheet.frame?.contains(start) != true || sheet.frame?.contains(end ?? start) != true
        {
            throw Problem("sheet_open", "Use points inside the current sheet only.")
        }
        try hit(start, window: w)
        if let end = end { try hit(end, window: w) }
        let button: CGMouseButton = kind == "right" ? .right : .left
        func post(_ type: CGEventType, _ pt: CGPoint, _ count: Int = 1, _ previous: CGPoint? = nil) throws {
            guard
                let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: pt, mouseButton: button)
            else {
                throw Problem("event_create", "Cannot create this gesture.")
            }
            ev.flags = flags
            ev.setIntegerValueField(.mouseEventClickState, value: Int64(count))
            if let prev = previous {
                ev.setIntegerValueField(.mouseEventDeltaX, value: Int64((pt.x - prev.x).rounded()))
                ev.setIntegerValueField(.mouseEventDeltaY, value: Int64((pt.y - prev.y).rounded()))
            }
            ev.post(tap: .cghidEventTap)
        }
        try checkAccess()
        Dispatch.mark("gesture \(kind)")
        try post(.mouseMoved, start, 0)
        ms(24)
        if kind == "hover" { return }
        try checkAccess()
        if kind == "scroll" {
            guard
                let ev = CGEvent(
                    scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: Int32(dy), wheel2: Int32(dx),
                    wheel3: 0)
            else { throw Problem("wheel", "Cannot scroll.") }
            ev.location = start
            ev.flags = flags
            ev.post(tap: .cghidEventTap)
            return
        }
        let repeats = kind == "double" ? 2 : kind == "triple" ? 3 : 1
        for i in 1...repeats {
            try checkAccess()
            try hit(start, window: w)
            try post(button == .right ? .rightMouseDown : .leftMouseDown, start, i)
            var last = start
            do {
                if let end = end {
                    let steps = max(5, min(140, duration / 12))
                    ms(65)
                    for j in 1...steps {
                        try checkAccess()
                        if j % 6 == 0, w.element.frame != f {
                            throw Problem("moved_window", "Window moved during drag.")
                        }
                        let t = Double(j) / Double(steps)
                        let q = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
                        try post(.leftMouseDragged, q, 1, last)
                        last = q
                        ms(max(2, duration / steps))
                    }
                } else {
                    ms(kind == "hold" ? duration : 32)
                }
                try post(button == .right ? .rightMouseUp : .leftMouseUp, last, i)
            } catch {
                try? post(button == .right ? .rightMouseUp : .leftMouseUp, last, i)
                throw error
            }
            if repeats > 1 { ms(40) }
        }
    }
    func gesture(_ args: Obj) throws -> Obj {
        guard args.flag("confirm") else {
            throw Problem("confirmation_required", "Specify confirm=true and fresh window evidence.")
        }
        if projectKey != nil { _ = try checkProject(args) }
        let w = try window(args.require("window"))
        guard let frame = w.element.frame else { throw Problem("missing_frame", "Select a visible Logic window.") }
        let point: CGPoint
        if !args.str("ref").isEmpty {
            let (ew, el) = try resolve(args.str("ref"))
            guard ew.key == w.key, let box = el.frame, el.subrole != "AXSecureTextField", el.enabled else {
                throw Problem("target_invalid", "The target is not in the intended window.")
            }
            point = CGPoint(
                x: box.minX + box.width * (args.number("fractionX") ?? 0.5),
                y: box.minY + box.height * (args.number("fractionY") ?? 0.5))
        } else {
            guard w.geometry == args.str("geometry"), let x = args.number("x"), let y = args.number("y") else {
                throw Problem("stale_geometry", "Use geometry and window-relative x/y from a fresh logic_screen.")
            }
            point = CGPoint(x: frame.minX + x, y: frame.minY + y)
        }
        if ["open-panel", "save-panel"].contains(w.element.identifier) {
            throw Problem("file_panel", "Use logic_files in the system file panel.")
        }
        if w.isTracks, let close = w.element.ref("AXCloseButton")?.frame,
            close.insetBy(dx: -3, dy: -3).contains(point)
        {
            throw Problem("use_project_tool", "Use logic_project close to protect the current project.")
        }
        let action = try args.require("action")
        guard ["click", "double", "triple", "right", "hover", "hold", "drag", "scroll"].contains(action) else {
            throw Problem("unknown_gesture", "Choose a supported gesture.")
        }
        var end: CGPoint?
        if action == "drag" {
            guard let x = args.number("toX"), let y = args.number("toY") else {
                throw Problem("missing_end", "Provide toX and toY in window points.")
            }
            end = CGPoint(x: frame.minX + x, y: frame.minY + y)
        }
        let flags = try eventFlags(args.strings("modifiers"))
        try mouse(
            window: w, start: point, end: end, kind: action, flags: flags,
            duration: max(80, min(3000, args.int("durationMs", 370))), dx: args.int("dx"), dy: args.int("dy"))
        ms(140)
        refresh()
        return sent(
            ["gesture": action, "window": w.key, "after": overview()],
            "Input sent. Check with logic_screen or an AX read before proceeding.")
    }
}
