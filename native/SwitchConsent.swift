import AppKit
import Foundation

// A dedicated child of one MCP connection. No IPC files, stored grants,
// shell callbacks or generic UI commands. Closing its pipe ends the grant.
private final class PermissionPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class DecisionButton: NSButton {
    var pressing = false
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        guard event.type == .leftMouseDown, event.window === window, event.clickCount == 1 else { return }
        pressing = true
        defer { pressing = false }
        super.mouseDown(with: event)
    }
    // An AXPress or performClick must not act as a user grant.
    override func accessibilityPerformPress() -> Bool { false }
}

private final class ConsentContent: NSView {
    override var isFlipped: Bool { true }
}

// Only a task-scoped grant may outlive its original AX window key. Compare
// the canonical path even while a different application is in front.
struct ReloadPresence {
    private var missingSince: Date?
    mutating func permits(source: String, documents: [String], now: Date) -> Bool {
        if let missingSince, now.timeIntervalSince(missingSince) >= 35 { return false }
        guard documents.allSatisfy({ $0 == source }) else { return false }
        missingSince = documents.isEmpty ? (missingSince ?? now) : nil
        return true
    }
}

final class SwitchConsent: NSObject, NSWindowDelegate {
    private let id: String
    private let project: String
    private let source: String
    private let target: String
    private let digest: String
    private let pid: pid_t
    private let launchDate: Date?
    private var presence = ReloadPresence()
    private let reload: Bool
    private var approved: String?
    private var deadline = Date().addingTimeInterval(120)
    private var ending = false
    private var shownAt = TimeInterval(0)
    private var lastReason = ""
    private let width: CGFloat = 500
    private let panel = PermissionPanel(
        contentRect: NSRect(x: 0, y: 0, width: 500, height: 225),
        styleMask: [.titled, .closable, .nonactivatingPanel, .utilityWindow],
        backing: .buffered, defer: false)

    private init(_ a: Obj) {
        id = a.str("id")
        project = a.str("project")
        source = a.str("source")
        target = a.str("target")
        digest = a.str("digest")
        pid = pid_t(clamping: a.int("pid"))
        launchDate = NSRunningApplication(processIdentifier: pid)?.launchDate
        reload = a.str("kind") == "reload"
        super.init()
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.title = "Logic Pilot · 工程授权"
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.isMovableByWindowBackground = true
        panel.level = .floating
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle, .transient]
        panel.delegate = self
    }

    private func report(_ event: String, _ fields: Obj = [:]) {
        var message = fields
        message["event"] = event
        message["id"] = id
        message["pid"] = getpid()
        if let data = try? JSONSerialization.data(withJSONObject: message) {
            FileHandle.standardOutput.write(data + Data([10]))
        }
    }

    private func finish(_ event: String) {
        if ending { return }
        ending = true
        report(event)
        panel.orderOut(nil)
        NSApp.terminate(nil)
    }

    func windowWillClose(_ notification: Notification) { finish("dismissed") }

    // Foundation shortens /private/var to /var. Compare the same canonical
    // file-system spelling as Node realpath and the native exchange guard.
    private func path(of window: Window) -> String? {
        guard let file = window.file else { return nil }
        return try? MasterReload.canonical(file.path).path
    }

    private static func package(_ raw: String) -> URL? {
        guard let checked = try? TemplatePackage.check(raw),
            let canonical = try? MasterReload.canonical(checked.path), canonical.path == raw
        else { return nil }
        return canonical
    }

    private func current(_ s: Session) -> Bool {
        guard s.pid == pid, s.app.launchDate == launchDate, !s.app.isHidden,
            s.windowsAccessible, s.modalWindow == nil, let w = s.arrange,
            !w.temporaryProject, s.soleSurfaceProject(w),
            path(of: w) == source
        else { return false }
        if approved == "task" { return true }
        return s.projectKey == project && w.element.ref("AXCloseButton")?.bool("AXEdited") == false
            && (try? Toolbar(w).toggle("play")) == false && (try? Toolbar(w).toggle("record")) == false
    }

    private var relevantApp: Bool {
        let front = NSWorkspace.shared.frontmostApplication
        return front?.processIdentifier == pid || front?.bundleIdentifier == "com.openai.codex"
    }

    private func refresh() {
        if ending { return }
        if deadline <= Date() {
            finish("expired")
            return
        }
        let apps = Session.running
        guard apps.count == 1, apps[0].processIdentifier == pid, apps[0].launchDate == launchDate else {
            finish("unavailable")
            return
        }
        let s = try? Session()
        let documents: [String] = (s?.winList ?? []).compactMap { w in
            guard w.isTracks || w.file?.pathExtension.lowercased() == "logicx" else { return nil }
            return path(of: w) ?? ""
        }
        let ready = s.map(current) == true
        if approved == "task" {
            guard presence.permits(source: source, documents: documents, now: Date()) else {
                finish("revoked")
                return
            }
        } else if !ready {
            finish("unavailable")
            return
        }
        let reason = !relevantApp ? "background" : (ready ? "shown" : "project_unavailable")
        if reason == "shown" && !panel.isVisible {
            shownAt = ProcessInfo.processInfo.systemUptime
            panel.orderFrontRegardless()
        }
        if reason != "shown" && panel.isVisible { panel.orderOut(nil) }
        if lastReason != reason {
            lastReason = reason
            report("window", ["visible": panel.isVisible, "key": panel.isKeyWindow, "reason": reason])
        }
    }

    @objc private func cancel(_ sender: NSButton) {
        finish(approved == nil ? "denied" : "revoked")
    }
    @objc private func allow(_ sender: DecisionButton) {
        guard !ending, sender.pressing, approved == nil, panel.isVisible, !panel.isKeyWindow,
            ProcessInfo.processInfo.systemUptime - shownAt > 0.4, relevantApp, deadline > Date(),
            sender.window === panel, sender.tag == 1 || (reload && sender.tag == 2)
        else { return }
        guard let s = try? Session(), current(s), relevantApp, deadline > Date() else {
            finish("unavailable")
            return
        }
        let mode = sender.tag == 2 ? "task" : "once"
        approved = mode
        deadline = Date().addingTimeInterval(mode == "task" ? 43200 : 120)
        guard layout() else {
            finish("unavailable")
            return
        }
        report("approved", ["mode": mode])
    }

    private func layout() -> Bool {
        let view = ConsentContent()
        var y: CGFloat = 14
        func label(_ text: String, title: Bool = false, secondary: Bool = false) {
            let field = NSTextField(wrappingLabelWithString: text)
            field.font = .systemFont(ofSize: title ? 16 : 13, weight: title ? .semibold : .regular)
            field.textColor = secondary ? .secondaryLabelColor : .labelColor
            field.lineBreakMode = .byCharWrapping
            field.maximumNumberOfLines = 0
            field.preferredMaxLayoutWidth = width - 40
            let height = ceil(field.intrinsicContentSize.height) + 3
            field.frame = NSRect(x: 20, y: y, width: width - 40, height: height)
            view.addSubview(field)
            y += height + 6
        }
        // Show exact canonical paths rather than untrusted names or client
        // descriptions. Refuse an oversized request instead of truncating it.
        let task = approved == "task"
        if approved == nil {
            label(reload ? "允许更新并重新载入同一工程？" : "允许切换到另一个工程？", title: true)
            label(reload ? "主工程" : "当前工程", secondary: true)
            label(source)
            if !reload {
                label("将要打开", secondary: true)
                label(target)
            }
            label("核对摘要  " + digest.prefix(16), secondary: true)
            label(
                reload
                    ? "仅授权同一路径的重载。任务授权最长 12 小时，可随时撤销。"
                    : "仅此一次。当前工程将关闭，目标工程将打开。", secondary: true)
        } else {
            label(task ? "已允许本任务重载主工程" : (reload ? "已允许一次重载" : "已允许一次切换"), title: true)
            label(target)
            label(task ? "关闭本窗口可撤销后续重载。" : "2 分钟内有效。关闭本窗口可撤销。", secondary: true)
        }
        y += 6
        func button(_ title: String, tag: Int, right: CGFloat) {
            let b: NSButton
            if tag == 0 {
                b = NSButton(title: title, target: self, action: #selector(cancel(_:)))
            } else {
                b = DecisionButton(title: title, target: self, action: #selector(allow(_:)))
            }
            b.tag = tag
            b.frame = NSRect(x: width - right - 124, y: y, width: 124, height: 32)
            b.bezelStyle = .rounded
            view.addSubview(b)
        }
        if approved == nil {
            button("不允许", tag: 0, right: width - 139)
            button("仅此一次", tag: 1, right: reload ? 143 : 15)
            if reload { button("本任务内允许", tag: 2, right: 15) }
        } else {
            button("撤销授权", tag: 0, right: 15)
        }
        let size = NSSize(width: width, height: y + 46)
        guard let screen = panel.screen ?? NSScreen.main,
            size.height + 50 <= screen.visibleFrame.height,
            size.width + 20 <= screen.visibleFrame.width
        else { return false }
        view.frame = NSRect(origin: .zero, size: size)
        panel.setContentSize(size)
        panel.contentView = view
        if approved == nil {
            let frame = screen.visibleFrame
            panel.setFrameTopLeftPoint(NSPoint(x: frame.minX + 18, y: frame.maxY - 34))
        }
        return true
    }

    static func run() {
        guard let line = readLine(), line.utf8.count <= 32768,
            let args = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? Obj,
            UUID(uuidString: args.str("id")) != nil,
            ["reload", "switch"].contains(args.str("kind")),
            args.str("digest").count == 64, !args.str("project").isEmpty,
            let source = package(args.str("source")),
            let target = package(args.str("target")),
            (source == target) == (args.str("kind") == "reload")
        else { return }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let gate = SwitchConsent(args)
        guard gate.layout() else {
            gate.report("unavailable")
            return
        }
        let changes = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { _ in gate.refresh() }
        let timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in gate.refresh() }
        DispatchQueue.global(qos: .utility).async {
            // Only the first line is a request. No input message can grant it.
            _ = readLine()
            DispatchQueue.main.async { gate.finish("revoked") }
        }
        DispatchQueue.main.async { gate.refresh() }
        app.run()
        timer.invalidate()
        NSWorkspace.shared.notificationCenter.removeObserver(changes)
    }
}
