import AppKit
import Foundation

/// The same display used by Pilot Bridge, without installing an effect on a
/// track. This window lives for one MCP job, never becomes key and is not an
/// audio host. No global input hook, accessibility actions or disk mailbox.
private final class NonKeyPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

enum ProgressPanel {
    static func shouldShow(
        _ data: Obj, front: Bool, hidden: Bool, sameProject: Bool,
        codexFront: Bool = false
    ) -> Bool {
        !data.isEmpty && !data.flag("finished") && !hidden && sameProject
            && (front || (codexFront && data.flag("automaticWindow") && !data.str("project").isEmpty))
    }
    static func run() {
        let app = NSApplication.shared
        let origin = NSWorkspace.shared.frontmostApplication?.processIdentifier
        app.setActivationPolicy(.accessory)
        let view = LPPilotTaskView()
        let panel = NonKeyPanel(
            contentRect: NSRect(origin: .zero, size: view.frame.size),
            styleMask: [.titled, .closable, .nonactivatingPanel, .utilityWindow],
            backing: .buffered, defer: false)
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.isMovableByWindowBackground = true
        panel.level = .floating
        panel.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle, .transient]
        panel.contentView = view
        var latest = Obj()
        var targetPID: pid_t?
        var last = ProcessInfo.processInfo.systemUptime
        var sequence = 0
        var placed = false
        var visibility: String?
        var ending = false
        func send(_ event: String, _ data: Obj = [:]) {
            var msg = data
            msg["event"] = event
            msg["job"] = latest.str("id")
            guard let line = try? JSONSerialization.data(withJSONObject: msg) else { return }
            FileHandle.standardOutput.write(line + Data([10]))
        }
        func quit() {
            if ending { return }
            ending = true
            panel.orderOut(nil)
            app.terminate(nil)
        }
        func report(_ reason: String, force: Bool = false) {
            guard force || reason != visibility else { return }
            visibility = reason
            send(
                "window",
                [
                    "visible": panel.isVisible, "reason": reason, "key": panel.isKeyWindow,
                    "pid": getpid(), "windowNumber": panel.windowNumber,
                    "frontUnchanged": NSWorkspace.shared.frontmostApplication?.processIdentifier == origin,
                ])
        }
        func refresh(force: Bool = false) {
            if ending || latest.isEmpty { return }
            if latest.flag("finished") || ProcessInfo.processInfo.systemUptime - last > 3600 {
                quit()
                return
            }
            let apps = Session.running
            if let old = targetPID, !apps.contains(where: { $0.processIdentifier == old }) {
                quit()
                return
            }
            guard apps.count == 1, let logic = apps.first else {
                panel.orderOut(nil)
                report("no_logic", force: force)
                return
            }
            targetPID = logic.processIdentifier
            let front = NSWorkspace.shared.frontmostApplication
            let actualFront = logic.isActive && front?.processIdentifier == logic.processIdentifier
            let project = latest.str("project")
            let permit = shouldShow(
                latest, front: actualFront, hidden: logic.isHidden, sameProject: true,
                codexFront: front?.bundleIdentifier == "com.openai.codex")
            guard permit else {
                panel.orderOut(nil)
                report("background", force: force)
                return
            }
            var document = "Logic Pro"
            if !project.isEmpty {
                guard let current = try? Session(), current.pid == logic.processIdentifier,
                    current.projectKey == project,
                    current.windowsAccessible, current.modalWindow == nil, let w = current.arrange,
                    current.soleSurfaceProject(w)
                else {
                    panel.orderOut(nil)
                    report("project_unavailable", force: force)
                    return
                }
                if let file = w.file { document = file.deletingPathExtension().lastPathComponent }
                // Honor an AU editor the user already has open in Logic.
                if actualFront && latest.flag("bridgeBound")
                    && current.winList.contains(where: {
                        !$0.isTracks && $0.pluginName == "Pilot Bridge" && $0.element.bool("AXMinimized") != true
                    })
                {
                    panel.orderOut(nil)
                    report("bridge_editor", force: force)
                    return
                }
            }
            if !placed, let screen = NSScreen.main?.visibleFrame {
                panel.setFrameOrigin(
                    NSPoint(
                        x: max(screen.minX + 8, screen.maxX - panel.frame.width - 20),
                        y: max(screen.minY + 8, screen.maxY - panel.frame.height - 34)))
                placed = true
            }
            panel.title = document + " · 协作"
            if !panel.isVisible { panel.orderFrontRegardless() }
            report("shown", force: force)
        }
        view.commandHandler = { command in
            guard !ending, panel.isVisible, (1...5).contains(command), !latest.str("id").isEmpty,
                !latest.flag("finished")
            else { return false }
            sequence += 1
            send("request", ["command": command, "sequence": sequence])
            return true
        }
        let closed = NotificationCenter.default.addObserver(
            forName: NSWindow.willCloseNotification, object: panel, queue: .main
        ) { _ in
            if !ending {
                send("dismissed")
                DispatchQueue.main.async { quit() }
            }
        }
        let changed = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
        ) { _ in refresh() }
        let pulse = Timer.scheduledTimer(withTimeInterval: 0.9, repeats: true) { _ in refresh() }
        DispatchQueue.global(qos: .utility).async {
            while let line = readLine() {
                guard line.utf8.count < 524288,
                    let obj = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? Obj
                else { break }
                DispatchQueue.main.async {
                    let first = latest.isEmpty
                    last = ProcessInfo.processInfo.systemUptime
                    latest = obj
                    view.presentTask(obj, interactive: true)
                    if first || obj.flag("finished") { refresh(force: true) }
                }
            }
            DispatchQueue.main.async { quit() }
        }
        print("ready")
        fflush(stdout)
        app.run()
        pulse.invalidate()
        NotificationCenter.default.removeObserver(closed)
        NSWorkspace.shared.notificationCenter.removeObserver(changed)
    }
}
