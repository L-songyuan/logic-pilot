import AppKit
import Foundation

/// The status window has no controls and never becomes key. Its only input
/// is a pipe from the current MCP server. No log or launch agent is installed.
final class PilotStatusView: NSView {
    override var isFlipped: Bool { true }
    var info: Obj = [:] { didSet { needsDisplay = true } }
    static let size = NSSize(width: 314, height: 160)
    static func color(_ rgb: Int) -> NSColor {
        NSColor(
            srgbRed: CGFloat((rgb >> 16) & 255) / 255, green: CGFloat((rgb >> 8) & 255) / 255,
            blue: CGFloat(rgb & 255) / 255, alpha: 1)
    }
    override func draw(_ dirtyRect: NSRect) {
        let dark = Self.color(0x222429)
        let edge = Self.color(0x55575b)
        let pale = Self.color(0xe9ebef)
        let muted = Self.color(0xb2b6bf)
        let green = Self.color(0x77db86)
        let blue = Self.color(0x64b7ff)
        let amber = Self.color(0xffc763)
        func box(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ r: CGFloat, _ paint: NSColor) {
            let p = NSBezierPath(roundedRect: NSRect(x: x, y: y, width: w, height: h), xRadius: r, yRadius: r)
            paint.setFill()
            p.fill()
        }
        func label(
            _ s: String, _ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ size: CGFloat, _ paint: NSColor,
            _ weight: NSFont.Weight = .regular, _ mono: Bool = false, right: Bool = false
        ) {
            let style = NSMutableParagraphStyle()
            style.lineBreakMode = .byTruncatingTail
            style.alignment = right ? .right : .left
            let f =
                mono
                ? NSFont.monospacedDigitSystemFont(ofSize: size, weight: weight)
                : NSFont.systemFont(ofSize: size, weight: weight)
            let attributes: [NSAttributedString.Key: Any] = [
                .font: f, .foregroundColor: paint, .paragraphStyle: style,
            ]
            let name = String(s.prefix(140)).components(separatedBy: .newlines).joined(separator: " ")
            (name as NSString).draw(in: NSRect(x: x, y: y, width: w, height: 23), withAttributes: attributes)
        }
        box(0, 0, 314, 160, 12, edge)
        box(1, 1, 312, 158, 11, dark)
        box(1, 1, 312, 29, 11, Self.color(0x37393f))
        box(1, 17, 312, 14, 0, Self.color(0x37393f))
        box(1, 31, 312, 1, 0, Self.color(0x101215))
        let paused = !info.str("paused").isEmpty
        let mode = info.str("mode") == "project"
        let tag = paused ? "写入已暂停" : mode ? "协作保护" : "离线制作"
        let running = info.str("running")
        let color = paused ? amber : mode ? green : blue
        for (i, h) in [6, 12, 16, 10, 6].enumerated() {
            box(14 + CGFloat(i) * 4, 16 - CGFloat(h) * 0.5, 2.6, CGFloat(h), 1.2, color)
        }
        label("Logic Pilot", 42, 8, 135, 12, pale, .semibold)
        label(tag, 176, 8, 122, 11, color, .medium, false, right: true)
        let done = info.int("done")
        let total = max(1, info.int("total"))
        label(info.str("title"), 14, 41, 202, 15, pale, .semibold)
        label("\(done) / \(total)", 217, 42, 81, 14, color, .medium, true, right: true)
        box(14, 65, 284, 5, 2.5, Self.color(0x121419))
        let fraction = min(1, max(0, CGFloat(done) / CGFloat(total)))
        if fraction > 0 { box(14, 65, 284 * fraction, 5, 2.5, color) }
        box(14, 82, 284, 40, 5, Self.color(0x15191d))
        let events = info["recent"] as? [Obj] ?? []
        let last = events.last
        let failed = ["refused", "partial", "uncertain", "unverified"].contains(last?.str("result") ?? "")
        let primary =
            running.isEmpty ? (paused ? "请先核对工程变化" : info.str("note").isEmpty ? "等待下一步" : info.str("note")) : running
        let secondary = !running.isEmpty ? info.str("note") : (last?.str("action") ?? "")
        label(primary, 23, 86, 258, 12, pale, .medium)
        label(secondary.isEmpty ? "等待任务更新" : secondary, 23, 103, 260, 11, failed ? amber : muted)
        let evidence = [
            "staged": "分轨已就绪 · 待导入", "visible": "已核对可见轨道和片段", "pending": "工程尚未核对", "offline": "已离线生成 · 未导入",
        ]
        label(evidence[info.str("evidence")] ?? "等待核对", 14, 132, 226, 11, muted, .medium)
        let update = info.str("updated")
        if let date = ISO8601DateFormatter.withFractions.date(from: update) {
            let formatter = DateFormatter()
            formatter.dateFormat = "HH:mm:ss"
            label(formatter.string(from: date), 222, 132, 76, 11, muted, .medium, true, right: true)
        }
    }
}
extension ISO8601DateFormatter {
    fileprivate static var withFractions: ISO8601DateFormatter {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }
}
private final class NonKeyPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

enum ProgressPanel {
    static func shouldShow(_ data: Obj, front: Bool, hidden: Bool, sameProject: Bool) -> Bool {
        !data.isEmpty && !data.flag("finished") && front && !hidden && sameProject
    }
    static func run() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let size = PilotStatusView.size
        let panel = NonKeyPanel(
            contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered, defer: false)
        panel.hidesOnDeactivate = false
        panel.ignoresMouseEvents = true
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .floating
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .transient]
        let view = PilotStatusView(frame: NSRect(origin: .zero, size: size))
        panel.contentView = view
        var last = ProcessInfo.processInfo.systemUptime
        var targetPID: pid_t?
        var latest = Obj()
        func quit() {
            panel.orderOut(nil)
            app.terminate(nil)
        }
        func update() {
            let running = Session.running
            if ProcessInfo.processInfo.systemUptime - last > 3600 {
                quit()
                return
            }
            if let old = targetPID, !running.contains(where: { $0.processIdentifier == old }) {
                quit()
                return
            }
            guard running.count == 1, let logic = running.first else {
                panel.orderOut(nil)
                return
            }
            targetPID = logic.processIdentifier
            guard logic.isActive, !logic.isHidden,
                NSWorkspace.shared.frontmostApplication?.processIdentifier == logic.processIdentifier
            else {
                panel.orderOut(nil)
                return
            }
            let project = latest.str("project")
            var target = NSWorkspace.shared.frontmostApplication?.processIdentifier == logic.processIdentifier
            if !project.isEmpty {
                let s = try? Session()
                target = s?.projectKey == project && s?.modalWindow == nil && s?.windowsAccessible == true
            }
            guard shouldShow(latest, front: logic.isActive, hidden: logic.isHidden, sameProject: target),
                let screen = NSScreen.main?.visibleFrame
            else {
                panel.orderOut(nil)
                return
            }
            panel.setFrameOrigin(NSPoint(x: screen.maxX - size.width - 20, y: screen.minY + 22))
            if !panel.isVisible && logic.isActive { panel.orderFrontRegardless() }
        }
        let notification = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didDeactivateApplicationNotification, object: nil, queue: .main
        ) { n in
            if (n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication)?.bundleIdentifier
                == logicBundle
            {
                panel.orderOut(nil)
            }
        }
        _ = Timer.scheduledTimer(withTimeInterval: 0.65, repeats: true) { _ in update() }
        DispatchQueue.global(qos: .utility).async {
            while let line = readLine() {
                guard line.utf8.count < 65536,
                    let obj = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? Obj
                else { break }
                DispatchQueue.main.async {
                    last = ProcessInfo.processInfo.systemUptime
                    latest = obj
                    view.info = obj
                    update()
                }
            }
            DispatchQueue.main.async { quit() }
        }
        print("ready")
        fflush(stdout)
        app.run()
        NSWorkspace.shared.notificationCenter.removeObserver(notification)
    }
}
