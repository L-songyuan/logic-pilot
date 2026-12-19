import AppKit
import Foundation

extension Session {
    /// Explicit, opt-in project replacement. Never import foreign document types
    /// or reply to Logic's questions. Keep the old document intact on disk.
    func loadVersion(_ a: Obj, authorize: () throws -> Void) throws -> Obj {
        guard !ControlMode.interactive, a.flag("confirm"), a.flag("allowSwitch"),
            !a.str("expectedDigest").isEmpty, let appURL = app.bundleURL
        else {
            throw Problem("version_consent", "Require a verified local package digest and explicit project switch.")
        }
        // A visible Logic window can already be frontmost. Never activate it
        // ourselves, and recheck real user input before opening the target.
        let alreadyActive = app.isActive
        func current() throws -> Window {
            refresh()
            let w = try allowProjectWrite(a, stopRequired: true)
            guard alreadyActive || !app.isActive, !app.isHidden, !w.temporaryProject, soleSurfaceProject(w),
                try Toolbar(w).toggle("record") == false,
                w.element.ref("AXCloseButton")?.bool("AXEdited") == false
            else {
                throw Problem("version_busy", "Use one visible, saved, named project. Stop before switching.")
            }
            try protectSwitch(a)
            return w
        }
        let old = try current()
        let target = try TemplatePackage.check(a.require("path"))
        let checkpoint = try a.require("checkpoint")
        let autosave = target.appendingPathComponent("Alternatives/000/Autosave")
        let pending =
            fm.fileExists(atPath: autosave.path)
            ? try fm.contentsOfDirectory(atPath: autosave.path).filter { $0 != ".dummy" } : []
        guard old.file?.resolvingSymlinksInPath().path != target.path,
            try Archive.matches(checkpoint, old),
            try Archive.digest(target).key == a.str("expectedDigest"),
            pending.isEmpty
        else {
            throw Problem("version_changed", "Check the current checkpoint, target digest and pending autosaves.")
        }
        let core = try SurfaceProjectFile.digest(target)
        guard try current().key == old.key else { throw Problem("project_changed", "Refresh the project.") }
        try ControlMode.checkCooperation()
        try authorize()
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        config.createsNewApplicationInstance = false
        config.addsToRecentItems = false
        config.promptsUserIfNeeded = false
        var done = false
        var error: Error?
        Dispatch.mark("load named Logic version without activation")
        NSWorkspace.shared.open([target], withApplicationAt: appURL, configuration: config) { _, e in
            done = true
            error = e
        }
        spinUntil(6) { done }
        guard done, error == nil else {
            return sent(["requested": target.path], "Open request incomplete. Inspect before continuing.")
        }
        var match: Window?
        var stable = 0
        let _ = waitFor(18, step: 180) { () -> Bool? in
            self.refresh()
            if self.app.isTerminated || self.modalWindow != nil || (!alreadyActive && self.app.isActive)
                || self.app.isHidden
            {
                return true
            }
            if let w = self.arrange, w.file?.resolvingSymlinksInPath().path == target.path,
                self.soleSurfaceProject(w), (try? Toolbar(w).toggle("play")) == false
            {
                stable = match?.key == w.key ? stable + 1 : 1
                match = w
                if stable >= 3 { return true }
            } else {
                match = nil
                stable = 0
            }
            return nil
        }
        ms(400)
        refresh()
        var info = overview()
        info["requested"] = target.path
        info["checkpoint"] = checkpoint
        info["saveSent"] = false
        info["audioVerified"] = false
        if app.isTerminated {
            info["retryWithoutInspection"] = false
            info["code"] = "logic_terminated"
            return sent(
                info, "Logic terminated while loading. Do not reopen that candidate. Inspect the previous checkpoint."
            )
        }
        guard stable >= 3, let w = match, arrange?.key == w.key, soleSurfaceProject(w), modalWindow == nil,
            alreadyActive || !app.isActive, !app.isHidden, projectKey == w.projectRef,
            try Toolbar(w).toggle("play") == false, try Toolbar(w).toggle("record") == false,
            try SurfaceProjectFile.digest(target) == core
        else {
            info["retryWithoutInspection"] = false
            return sent(
                info, "Check for a project prompt, extra window or unfinished load. No retry or dialog response.")
        }
        info["projectDataSHA256"] = core
        return verified(
            info,
            "The sole Tracks document matches the requested package and disk digest. Inspect region, instrument and playback results separately."
        )
    }
}

extension Session {
    /// User-reviewed, one-way acknowledgement of Logic's own single-button
    /// missing Pilot AU notification. Never saved, retried or auto-invoked.
    func acknowledgeMissingUnit(_ a: Obj) throws -> Obj {
        let expected = try a.require("missingUnit")
        guard !ControlMode.interactive, a.flag("confirm"),
            ["Pilot Rack", "Pilot MIDI", "Pilot Bridge"].contains(expected),
            a.int("expectedPID") == Int(pid)
        else {
            throw Problem("missing_unit_identity", "Check the process, plug-in and exact Logic informational alert.")
        }
        func inspect() throws -> Element {
            refresh()
            let w = try window(a.require("window"))
            guard !app.isActive, !app.isHidden, windowsAccessible, front?.key == w.key, modalWindow?.key == w.key,
                w.modal,
                w.sheets.isEmpty, w.element.subrole == "AXDialog", w.element.desc == "警告", w.title.isEmpty
            else {
                throw Problem("missing_unit_review", "Only the inspected Logic alert may be acknowledged.")
            }
            let nodes = w.element.children
            let buttons = nodes.filter { $0.role == "AXButton" }
            let messages = nodes.filter { $0.role == "AXStaticText" }.map { $0.string("AXValue") }
            guard buttons.count == 1, let ok = buttons.first, ok.title == "好", ok.enabled,
                messages.count == 2, messages[0] == "名为“\(expected)” 的插件在系统中不可用。",
                messages[1].hasPrefix("请选取另外一个插件，或者退出 Logic Pro，然后在 "),
                messages[1].hasSuffix(" 上安装该插件以在项目中使用。"),
                nodes.allSatisfy({ ["AXButton", "AXStaticText", "AXImage"].contains($0.role) }),
                try resolve(a.require("button")).1.same(ok)
            else {
                throw Problem("missing_unit_review", "A different dialog or button was found. No action sent.")
            }
            return ok
        }
        let button = try inspect()
        guard try inspect().same(button) else { throw Problem("dialog_changed", "Dialog changed.") }
        try button.action()
        ms(220)
        refresh()
        let result: Obj = ["missingUnit": expected, "loaded": false, "saved": false, "retryWithoutInspection": false]
        return !winList.contains(where: { $0.key == a.str("window") })
            ? verified(
                result,
                "The inspected missing plug-in alert closed. Stop to check the document and plug-in availability.")
            : sent(result, "Inspect the remaining alert.")
    }
}
