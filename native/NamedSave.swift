import AppKit
import ApplicationServices
import Foundation

// Only master.prepare can request this operation. Resolve the leaf on Logic's
// own menu bar, with the application already in front. Never post a keystroke,
// open a menu, choose Save As or direct an action at an arbitrary menu path.
enum NamedSave {
    static func matches(path: [String], key: String, modifiers: Int, enabled: Bool, branch: Bool) -> Bool {
        let localized = [["File", "Save"], ["文件", "保存"], ["檔案", "儲存"]]
        return localized.contains(path) && key.uppercased() == "S" && modifiers == 0 && enabled && !branch
    }

    static func run(_ s: Session, _ a: Obj, grant: () throws -> Void) throws -> Obj {
        func current() throws -> Window {
            s.refresh()
            try s.verifyPID()
            let w = try s.allowProjectWrite(a, stopRequired: true)
            guard !ControlMode.interactive, a.flag("confirm"), a.int("expectedPID") == Int(s.pid),
                s.windowsAccessible, s.app.isActive,
                NSWorkspace.shared.frontmostApplication?.processIdentifier == s.pid,
                s.soleSurfaceProject(w), let focused = s.root.ref("AXFocusedWindow"), focused.same(w.element),
                w.element.bool("AXMinimized") == false,
                !w.temporaryProject, w.element.ref("AXCloseButton")?.bool("AXEdited") == true,
                let url = w.file, url.pathExtension.lowercased() == "logicx",
                try Archive.source(w) == url, FileManager.default.isWritableFile(atPath: url.path),
                a.str("path").isEmpty, a.str("session").isEmpty
            else {
                throw Problem(
                    "save_front_target", "Use the focused named Tracks document or a paired surface.",
                    compact([
                        "front": s.app.isActive, "main": w.main,
                        "focusedWindow": s.root.ref("AXFocusedWindow")?.same(w.element),
                        "axFocused": w.element.bool("AXFocused"), "minimized": w.element.bool("AXMinimized"),
                        "edited": w.element.ref("AXCloseButton")?.bool("AXEdited"),
                        "pidMatched": a.int("expectedPID") == Int(s.pid), "sole": s.soleSurfaceProject(w),
                        "temporary": w.temporaryProject,
                        "writable": w.file.map { FileManager.default.isWritableFile(atPath: $0.path) },
                    ]))
            }
            return w
        }
        let w = try current()
        let url = try Archive.source(w)
        let digest = try SurfaceProjectFile.digest(url)
        guard try Archive.matches(a.require("checkpoint"), w) else {
            throw Problem("checkpoint_changed", "Refresh the checkpoint before saving.")
        }
        let candidates = try [["文件", "保存"], ["File", "Save"], ["檔案", "儲存"]].flatMap {
            try s.menuItems($0, leavesOnly: true)
        }.filter { item in
            matches(
                path: item.path, key: item.info.str("AXMenuItemCmdChar"),
                modifiers: item.info.int("AXMenuItemCmdModifiers", -1), enabled: item.element.enabled,
                branch: item.branch)
        }
        guard candidates.count == 1, let command = candidates.first else {
            throw Problem(
                "save_front_command", "Check the enabled File Save command or use the paired control surface.")
        }
        let fresh = try current()
        guard fresh.key == w.key, fresh.file == url, try SurfaceProjectFile.digest(url) == digest else {
            throw Problem("save_front_changed", "Refresh the document before saving.")
        }
        try grant()
        try ControlMode.checkCooperation(force: true)
        let final = try current()
        let leaf = try s.resolveMenu(command.path)
        let info = leaf.info
        guard final.key == w.key, final.file == url, leaf.element.role == "AXMenuItem",
            CFEqual(leaf.element.ax, command.element.ax),
            matches(
                path: leaf.path, key: info.str("AXMenuItemCmdChar"),
                modifiers: info.int("AXMenuItemCmdModifiers", -1), enabled: leaf.element.enabled, branch: leaf.branch),
            s.app.isActive, s.inputIssue == nil
        else { throw Problem("save_front_changed", "The active document or command changed.") }
        Dispatch.mark("save foreground named Logic project")
        let pressed = AXUIElementPerformAction(leaf.element.ax, kAXPressAction as CFString)
        let checked = waitFor(6.0, step: 110) { () -> String? in
            s.refresh()
            guard s.windowsAccessible, s.modalWindow == nil, s.projectKey == a.str("project"),
                let actual = s.arrange, actual.key == w.key, actual.file == url,
                actual.element.ref("AXCloseButton")?.bool("AXEdited") == false,
                let after = try? SurfaceProjectFile.digest(url), after != digest
            else { return nil }
            return after
        }
        guard let after = checked else {
            return [
                "status": "uncertain", "code": "save_front_readback", "saveSent": true,
                "acknowledged": pressed == .success, "retryWithoutInspection": false,
                "message": "Inspect the named project's saved state and alerts.",
            ]
        }
        return verified(
            [
                "saveSent": true, "method": "foreground_document", "project": a.str("project"), "savedBefore": digest,
                "savedAfter": after, "edited": false,
            ],
            "Logic cleared its edited indicator and the document content changed.")
    }
}
