import AppKit
import ApplicationServices

struct Window {
    let element: Element, key: String, document: String, title: String
    let main: Bool, modal: Bool, isTracks: Bool, cgID: CGWindowID?
    var summary: Obj {
        compact([
            "window": key, "title": title, "document": document.isEmpty ? nil : document,
            "main": main, "edited": element.ref("AXCloseButton")?.bool("AXEdited"),
            "focused": element.bool("AXFocused"), "modal": modal && pluginName == nil, "plugin": pluginName,
            "subrole": element.subrole, "frame": element.frame?.json, "arrange": isTracks,
            "minimized": element.bool("AXMinimized"), "sheets": sheets.count,
        ])
    }
    var sheets: [Element] { element.children.filter { $0.role == "AXSheet" } }
}

// A system sharing indicator can appear in the AX window list as an
// AXDialog. Never ignore a real sheet, modal, focused or document window.
func sharingIndicator(
    _ subrole: String, title: String, frame: CGRect?, modal: Bool, main: Bool, focused: Bool, document: String,
    controls: [(String, String)]
) -> Bool {
    guard let f = frame, !modal, !main, !focused, document.isEmpty, subrole == "AXDialog",
        title == "Window" || title == "窗口" || title.isEmpty, f.width > 0, f.height > 0, f.width <= 130,
        f.height <= 40,
        controls.count == 1
    else { return false }
    return controls[0].0 == "AXButton" && controls[0].1 == "WindowSharingSessionButton"
}

final class Session {
    let app: NSRunningApplication
    let root: Element
    let pid: Int32
    let processStamp: String
    var winList: [Window] = []
    var responsive = false
    private(set) var unresolved = 0
    var windowsAccessible: Bool { responsive && unresolved == 0 }
    private var windowProblem: Problem {
        Problem(
            "windows_inaccessible",
            "Logic reports windows but currently exposes application placeholders instead of usable window controls. A hidden dialog may need attention. The project is not known to be closed. No automatic activation.",
            ["hidden": app.isHidden, "unresolved": unresolved])
    }
    private func describeAvailability(_ d: inout Obj) {
        d["windowsAccessible"] = windowsAccessible
        if unresolved > 0 {
            d["guiIssue"] = windowProblem.code
            d["hint"] = windowProblem.message
            d["unresolvedWindowCount"] = unresolved
        }
    }
    static var running: [NSRunningApplication] {
        NSRunningApplication.runningApplications(withBundleIdentifier: logicBundle).filter { !$0.isTerminated }
    }
    static var appURL: URL? {
        running.first?.bundleURL ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: logicBundle)
    }
    static func doctor() -> Obj {
        let a = running.first
        let url = appURL
        let info = url.flatMap { Bundle(url: $0)?.infoDictionary }
        var d: Obj = compact([
            "mode": ControlMode.name, "bundle": logicBundle, "installed": url != nil, "path": url?.path,
            "version": info?["CFBundleShortVersionString"], "build": info?["CFBundleVersion"],
            "os": ProcessInfo.processInfo.operatingSystemVersionString, "instances": running.count,
            "pid": a?.processIdentifier, "active": a?.isActive, "accessibility": AXIsProcessTrusted(),
            "postEvents": CGPreflightPostEventAccess(), "screenCapture": CGPreflightScreenCaptureAccess(),
        ])
        do {
            let s = try Session()
            d["guiResponding"] = true
            d["windows"] = s.winList.count
            s.describeAvailability(&d)
            d["project"] = s.projectKey
            d["menuBar"] = s.root.ref("AXMenuBar") != nil
            d["languageSample"] = s.root.ref("AXMenuBar")?.children.dropFirst(2).first?.title
        } catch let p as Problem {
            d["guiResponding"] = false
            d["guiIssue"] = p.code
            d["hint"] = p.message
        } catch { d["guiResponding"] = false }
        return observed(d)
    }
    init() throws {
        let apps = Self.running
        guard apps.count == 1, let a = apps.first else {
            throw Problem(
                apps.isEmpty ? "not_running" : "multiple_instances", "Start one desktop Logic Pro instance.",
                ["instances": apps.count])
        }
        guard AXIsProcessTrusted() else {
            throw Problem(
                "accessibility_required",
                "Enable Accessibility for the launching app in System Settings → Privacy & Security. No permissions were changed."
            )
        }
        app = a
        pid = a.processIdentifier
        processStamp = "\(pid)/\(a.launchDate?.timeIntervalSince1970 ?? 0)"
        root = Element(AXUIElementCreateApplication(a.processIdentifier))
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 1.5)
        AXUIElementSetMessagingTimeout(root.ax, 1.5)
        refresh()
        guard responsive else {
            throw Problem(
                "gui_unavailable",
                "Logic is not responding to AX. Check for a system permission prompt, plug-in scan or render. No UI command was sent."
            )
        }
    }
    func refresh() {
        let cg = (CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [Obj] ?? [])
            .filter { $0.int("kCGWindowOwnerPID") == Int(pid) }
        var value: CFTypeRef?
        let error = AXUIElementCopyAttributeValue(root.ax, "AXWindows" as CFString, &value)
        guard error == .success, let list = value as? [AXUIElement] else {
            responsive = false
            winList = []
            return
        }
        responsive = true
        let candidates = list.map { Element($0) }
        unresolved = candidates.filter { $0.same(root) || $0.role == "AXApplication" }.count
        winList = candidates.filter { $0.role == "AXWindow" }.map { entry in
            let e = Element(entry.ax)
            let title = e.title
            let doc = e.string("AXDocument")
            let frame = e.frame
            let hit = cg.filter { row in
                guard let f = frame, let b = row["kCGWindowBounds"] as? Obj else { return false }
                let actual = [b.number("X"), b.number("Y"), b.number("Width"), b.number("Height")]
                return zip(f.json, actual).allSatisfy { abs($0 - ($1 ?? .infinity)) <= 1.2 }
            }
            let named = hit.filter { $0.str("kCGWindowName") == title }
            let byTitle = cg.filter { !title.isEmpty && $0.str("kCGWindowName") == title }
            let row =
                (named.count == 1
                    ? named.first : hit.count == 1 ? hit.first : byTitle.count == 1 ? byTitle.first : nil)
            let id = (row?["kCGWindowNumber"] as? NSNumber)?.uint32Value
            let key = "w_" + hashKey(processStamp, doc, title, id.map(String.init) ?? "ax")
            let children = e.children
            let tracks = children.contains {
                $0.role == "AXToolbar" && ($0.find(3, limit: 120) { $0.identifier.hasPrefix("controlBar/") } != nil)
            }
            let main = e.bool("AXMain") == true
            let modal = e.bool("AXModal") == true
            let role = e.subrole
            let indicator =
                role == "AXDialog" && children.count == 1
                && sharingIndicator(
                    role, title: title, frame: frame, modal: modal, main: main, focused: e.bool("AXFocused") == true,
                    document: doc, controls: [(children[0].role, children[0].title)])
            return Window(
                element: e, key: key, document: doc, title: title, main: main,
                modal: !indicator && (modal || ["AXDialog", "AXSystemDialog"].contains(role)),
                isTracks: tracks, cgID: id)
        }
    }
    var arrange: Window? {
        let list = winList.filter { $0.isTracks }
        if let main = list.first(where: { $0.main }) { return main }
        if let doc = winList.first(where: { $0.main })?.document, !doc.isEmpty,
            let found = list.first(where: { $0.document == doc })
        {
            return found
        }
        return list.count == 1 ? list.first : nil
    }
    var projectKey: String? { arrange?.projectRef }
    var focus: Element? { responsive ? root.ref("AXFocusedUIElement") : nil }
    var inputIssue: String? { app.isActive ? ControlMode.inputIssue(focus: focus) : nil }
    var modalWindow: Window? { winList.first { ($0.modal && $0.pluginName == nil) || !$0.sheets.isEmpty } }
    var front: Window? {
        guard responsive else { return nil }
        if let f = root.ref("AXFocusedWindow"), let w = winList.first(where: { $0.element.same(f) }) { return w }
        return winList.first(where: { $0.main }) ?? winList.first
    }
    func overview() -> Obj {
        var d: Obj = [
            "mode": ControlMode.name, "hidden": app.isHidden, "pid": pid, "active": app.isActive,
            "guiResponding": responsive, "windows": winList.map(\.summary),
        ]
        describeAvailability(&d)
        d["project"] = projectKey
        d["temporaryProject"] = arrange?.temporaryProject
        d["arrangeWindow"] = arrange?.key
        d["frontWindow"] = front?.key
        d["blockingWindow"] = modalWindow?.key
        d["inputBusy"] = inputIssue
        if let f = focus { d["focus"] = ["role": f.role, "description": f.desc, "identifier": f.identifier] }
        return d
    }
    func window(_ ref: String = "") throws -> Window {
        if unresolved > 0 { throw windowProblem }
        if ref.isEmpty, let w = front { return w }
        let hits = winList.filter { $0.key == ref }
        guard hits.count == 1, let w = hits.first else {
            throw Problem("stale_window", "Fetch fresh windows with logic_state.", ["window": ref])
        }
        return w
    }
    func tracksWindow() throws -> Window {
        if unresolved > 0 { throw windowProblem }
        guard let w = arrange else {
            throw Problem(
                "no_arrange",
                "Open a project and its Main Window in Logic. If several projects are open, focus the intended one.")
        }
        return w
    }
    func checkProject(_ args: Obj) throws -> Window {
        let w = try tracksWindow()
        guard let id = projectKey, !id.isEmpty, args.str("project") == id else {
            throw Problem(
                "stale_project", "Supply the exact current project token from logic_state. No automatic retargeting.",
                ["current": projectKey ?? "none"])
        }
        return w
    }
    func verifyPID() throws {
        guard !app.isTerminated, Self.running.count == 1, Self.running.first?.processIdentifier == pid else {
            throw Problem("instance_changed", "Logic restarted or another instance appeared.")
        }
    }
    func checkAccess() throws {
        try verifyPID()
        if unresolved > 0 { throw windowProblem }
        guard responsive else {
            throw Problem("gui_unavailable", "Cannot verify the current window. Check Logic and system prompts.")
        }
        if ControlMode.interactive && NSWorkspace.shared.frontmostApplication?.processIdentifier != pid {
            throw Problem("focus_lost", "Interactive mode requires Logic in front. Its focus has changed.")
        }
    }
    func allowProjectWrite(_ args: Obj, stopRequired: Bool = false, main: Bool = true, allowTransport: Bool = false)
        throws -> Window
    {
        try checkAccess()
        if !ControlMode.interactive && !allowTransport && args.str("action") != "checkpoint", let issue = inputIssue {
            throw Problem(
                "user_input", "Finish the current Logic gesture or text edit, then check the target.",
                ["reason": issue])
        }
        let w = try checkProject(args)
        guard modalWindow == nil else {
            throw Problem("dialog_open", "Inspect or finish the open Logic dialog first.")
        }
        if main && (!w.main || front?.key != w.key) {
            throw Problem("focus_mismatch", "Focus the intended Tracks window.", ["window": w.key])
        }
        if !allowTransport, let f = focus, ["AXTextArea", "AXComboBox", "AXTextField"].contains(f.role), f.canSet() {
            throw Problem("text_editing", "An editable field has focus. Finish the edit first.")
        }
        if !allowTransport {
            let toolbar = try Toolbar(w)
            if toolbar.toggle("record") != false {
                throw Problem("recording", "Confirm that Logic is not recording before editing.")
            }
            if stopRequired && toolbar.toggle("play") != false {
                throw Problem("transport_not_stopped", "Stop playback first. A visible Play control is required.")
            }
        }
        return w
    }
    func assertWindow(_ w: Window, allowDialog: Bool = false) throws {
        try checkAccess()
        guard front?.key == w.key else {
            throw Problem("focus_mismatch", "Re-read the front Logic window before acting.")
        }
        if let modal = modalWindow, !allowDialog || modal.key != w.key {
            throw Problem("dialog_open", "A separate Logic dialog is open.")
        }
    }
}
