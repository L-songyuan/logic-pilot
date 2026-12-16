import AppKit

func fileURL(_ path: String, suffixes: [String]) throws -> URL {
    guard path.hasPrefix("/"), !path.contains("\u{0}"), !path.contains("\n") else {
        throw Problem("invalid_path", "Use an absolute local file path.")
    }
    let url = URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath()
    guard suffixes.contains(url.pathExtension.lowercased()), fm.fileExists(atPath: url.path),
        fm.isReadableFile(atPath: url.path)
    else {
        throw Problem("invalid_file", "File unavailable, unreadable, or of the wrong type.", ["extensions": suffixes])
    }
    return url
}
func spinUntil(_ seconds: Double, _ done: () -> Bool) {
    let end = Date(timeIntervalSinceNow: seconds)
    while !done() && Date() < end {
        _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.04))
    }
}
func launchLogic() throws -> Obj {
    try ControlMode.requireInteractive("App launch")
    guard Session.running.isEmpty else { return verified(Session.doctor(), "Logic is already running.") }
    guard let appURL = Session.appURL else { throw Problem("not_installed", "Cannot locate desktop Logic Pro.") }
    let conf = NSWorkspace.OpenConfiguration()
    conf.createsNewApplicationInstance = false
    var finished = false
    var failure: Error?
    Dispatch.mark("launch")
    NSWorkspace.shared.openApplication(at: appURL, configuration: conf) { _, e in
        failure = e
        finished = true
    }
    spinUntil(15) { finished }
    if let e = failure { throw Problem("launch_failed", e.localizedDescription) }
    return Session.running.count == 1
        ? verified(Session.doctor(), "Logic process is running.") : sent([:], "Waiting for Logic startup.")
}

extension Session {
    func project(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        if action == "acknowledgeMissingUnit" { return try acknowledgeMissingUnit(args) }
        if action == "loadVersion" { return try loadVersion(args) }
        if action == "hide" {
            _ = try checkProject(args)
            try verifyPID()
            guard args.flag("confirm"), !app.isActive,
                NSWorkspace.shared.frontmostApplication?.processIdentifier != pid,
                winList.filter({ $0.isTracks }).count == 1
            else {
                throw Problem(
                    "hide_guard",
                    "Hiding needs confirm=true, one current project and Logic already in the background.")
            }
            let pending = modalWindow != nil
            guard !pending else {
                throw Problem(
                    "dialog_open",
                    "Finish the pending dialog before hiding Logic. Hiding an active alert may make its window controls inaccessible until a person reopens Logic."
                )
            }
            if !app.isHidden {
                Dispatch.mark("hide inactive Logic")
                _ = app.hide()
                spinUntil(1.0) { self.app.isHidden }
            }
            let info: Obj = ["hidden": app.isHidden, "pendingDialog": pending, "project": args.str("project")]
            return app.isHidden && !app.isActive
                ? verified(info, "Logic is hidden. No prompt was answered.")
                : sent(info, "The system did not confirm hiding Logic.")
        }
        if action != "checkpoint" { try ControlMode.requireInteractive("Project UI") }
        if action == "activate" {
            let requested = args.str("window")
            if !requested.isEmpty { _ = try window(requested) }
            Dispatch.mark("activate")
            app.activate(options: [])
            spinUntil(1.2) { NSWorkspace.shared.frontmostApplication?.processIdentifier == self.pid }
            try checkAccess()
            refresh()
            if !requested.isEmpty, front?.key != requested {
                guard modalWindow == nil else {
                    throw Problem("dialog_open", "Resolve Logic's current dialog before raising a different window.")
                }
                let target = try window(requested)
                if target.element.bool("AXMinimized") == true { try target.element.set(false, attr: "AXMinimized") }
                try target.element.action("AXRaise")
                ms(120)
                refresh()
            }
            return requested.isEmpty || front?.key == requested
                ? verified(overview(), "Logic is frontmost.") : sent(overview(), "Requested window was not focused.")
        }
        try checkAccess()
        guard modalWindow == nil else {
            throw Problem("dialog_open", "Inspect the current dialog before changing projects.")
        }
        if projectKey != nil { _ = try allowProjectWrite(args, stopRequired: true) }
        if ["open", "new", "close", "templates"].contains(action) { try protectSwitch(args) }
        let old = projectKey
        switch action {
        case "checkpoint": return try Archive.make(checkProject(args))
        case "open":
            let url = try fileURL(
                args.require("path"),
                suffixes: ["logicx", "logic", "mid", "midi", "musicxml", "mxl", "aaf", "fcpxml", "xml"])
            guard let appURL = app.bundleURL else { throw Problem("app_path", "Cannot locate Logic.") }
            if let w = arrange, let doc = URL(string: w.document), doc.standardizedFileURL.path == url.path {
                return verified(overview(), "Requested project is already current.")
            }
            let conf = NSWorkspace.OpenConfiguration()
            conf.activates = true
            conf.createsNewApplicationInstance = false
            var done = false
            var error: Error?
            Dispatch.mark("open")
            NSWorkspace.shared.open([url], withApplicationAt: appURL, configuration: conf) { _, err in
                error = err
                done = true
            }
            spinUntil(5) { done }
            if let err = error { throw Problem("open_failed", err.localizedDescription) }
            _ = waitFor(2.5, step: 120) {
                self.refresh()
                return self.modalWindow != nil || (self.projectKey != nil && self.projectKey != old) ? true : nil
            }
            ms(360)
            refresh()
            var d = overview()
            d["requested"] = url.path
            if let w = arrange, let doc = URL(string: w.document), doc.standardizedFileURL.path == url.path {
                return verified(d, "Main window document matches the requested file.")
            }
            return sent(d, "Opening or importing can show dialogs. Check windows and track/region data.")
        case "new", "templates", "save", "saveAs", "saveCopy", "close", "bounce", "exportMidi", "exportSelectionMidi",
            "exportStems", "importMidi", "importAudio":
            let paths: [String: [[String]]] = [
                "new": [["新建", "New"]], "templates": [["从模板新建", "New from Template"]], "save": [["保存", "Save"]],
                "saveAs": [["保存为", "Save As"]],
                "saveCopy": [["将副本保存为", "Save a Copy As"]], "close": [["关闭项目", "Close Project"]],
                "bounce": [["并轨", "Bounce"], ["项目或部分", "Project or Section"]],
                "exportMidi": [["导出", "Export"], ["所有 MIDI 轨道为 MIDI 文件", "All MIDI Tracks as MIDI File"]],
                "exportSelectionMidi": [["导出", "Export"], ["选定部分为 MIDI 文件", "Selection as MIDI File"]],
                "exportStems": [["导出", "Export"], ["所有轨道为音频文件", "All Tracks as Audio Files"]],
                "importMidi": [["导入", "Import"], ["MIDI 文件", "MIDI File"]],
                "importAudio": [["导入", "Import"], ["音频文件", "Audio File"]],
            ]
            if ["save", "close"].contains(action) && !args.flag("confirm") {
                throw Problem(
                    "confirmation_required", "Saving to the current file or closing it requires confirm=true.")
            }
            if !["new", "templates"].contains(action) { _ = try checkProject(args) }
            guard let labels = paths[action] else { throw Problem("unknown_action", "Unknown project action.") }
            let item = try menuNamed([["文件", "File"]] + labels)
            let priorURL = arrange?.file
            let initiallyEdited = arrange?.element.ref("AXCloseButton")?.bool("AXEdited")
            try runMenu(item)
            ms(480)
            refresh()
            if action == "save", initiallyEdited == true, let file = priorURL, !winList.contains(where: { $0.modal })
            {
                let saved = waitFor(3.0, step: 100) { () -> Bool? in
                    self.refresh()
                    guard self.responsive, self.arrange?.file == file,
                        self.arrange?.element.ref("AXCloseButton")?.bool("AXEdited") == false,
                        fm.fileExists(atPath: file.appendingPathComponent("Alternatives/000/ProjectData").path)
                    else { return nil }
                    return true
                }
                if saved == true {
                    return verified(
                        ["path": file.path, "after": overview()],
                        "Same named project exists and its modified indicator cleared.")
                }
            }
            let d: Obj = ["path": item.path, "after": overview()]
            if action == "close", windowsAccessible, modalWindow == nil, let oldKey = old, oldKey != projectKey,
                !winList.contains(where: { $0.isTracks && $0.projectRef == oldKey })
            {
                return verified(d, "Previous project window is no longer present.")
            }
            return sent(d, "Command sent. Inspect dialogs and check the resulting document or file.")
        default: throw Problem("unknown_action", "Unsupported project operation.")
        }
    }
}
