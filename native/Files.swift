import AppKit
import CoreGraphics

extension Session {
    /// AppKit open/save panels run a remote view. Only navigation keys are posted
    /// to the foregrounded system panel. File paths never become keystrokes.
    func panelNavigation(_ panel: Window, confirmGo: Bool) throws {
        try ControlMode.requireInteractive("System file panel")
        try assertWindow(panel, allowDialog: true)
        guard ["open-panel", "save-panel"].contains(panel.element.identifier),
            root.ref("AXFocusedWindow")?.same(panel.element) == true
                || (confirmGo && panel.sheets.last?.identifier == "GoToWindow"
                    && ["PathTextField", "GoToWindow"].contains(focus?.identifier ?? "")),
            CGPreflightPostEventAccess()
        else { throw Problem("no_panel", "No focused Logic system file dialog.") }
        let sheet = panel.sheets.last
        if confirmGo {
            guard sheet?.identifier == "GoToWindow" else { throw Problem("sheet_mismatch", "No Go to Folder sheet.") }
        } else if sheet != nil {
            throw Problem("sheet_open", "Resolve the existing sheet first.")
        }
        let source = CGEventSource(stateID: .hidSystemState)
        func post(_ code: CGKeyCode, _ down: Bool, _ flags: CGEventFlags = []) {
            let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
            event?.flags = flags
            event?.post(tap: .cghidEventTap)
            ms(23)
        }
        try checkAccess()
        Dispatch.mark(confirmGo ? "accept verified Go To path" : "Go To Folder")
        if confirmGo {
            post(36, true)
            post(36, false)
        } else {
            post(55, true, .maskCommand)
            post(56, true, [.maskCommand, .maskShift])
            defer {
                post(56, false, .maskCommand)
                post(55, false)
            }
            try checkAccess()
            post(5, true, [.maskCommand, .maskShift])
            post(5, false, [.maskCommand, .maskShift])
        }
    }
    func panelGoto(_ panel: Window, url: URL) throws {
        if panel.sheets.isEmpty { try panelNavigation(panel, confirmGo: false) }
        guard let sheet = waitFor(1.5, { panel.sheets.first { $0.identifier == "GoToWindow" } }),
            let field = sheet.children.first(where: { $0.identifier == "PathTextField" && $0.role == "AXTextField" }),
            field.canSet()
        else {
            throw Problem("goto_missing", "No verified path entry field found. No file path was typed.")
        }
        try checkAccess()
        let path = url.standardizedFileURL.path
        if field.string("AXValue") != path { try field.set(path) }
        func exactSelection() -> Bool {
            guard field.string("AXValue") == path || field.string("AXValue") == path + "/" else { return false }
            let selected = sheet.all(5, limit: 140) { $0.role == "AXRow" && $0.bool("AXSelected") == true }
            guard selected.count == 1 else { return false }
            return selected[0].find(4, limit: 30) { item in
                let key = item.identifier
                return key == path || key == path + "/"
            } != nil
        }
        guard waitFor(2.0, step: 75, { exactSelection() ? true : nil }) == true else {
            throw Problem(
                "path_not_confirmed", "Go To did not select the exact path. Inspect the sheet, no Return was sent.")
        }
        if field.bool("AXFocused") != true {
            try field.set(true, attr: "AXFocused")
            ms(85)
        }
        guard field.bool("AXFocused") == true, exactSelection() else {
            throw Problem("path_focus", "Go to Folder no longer owns the verified selection.")
        }
        try panelNavigation(panel, confirmGo: true)
        guard waitFor(1.6, { panel.sheets.isEmpty ? true : nil }) == true else {
            throw Problem("path_not_accepted", "The path sheet remains open. Check the path and file format.")
        }
        ms(180)
        refresh()
        try assertWindow(panel, allowDialog: true)
    }
    func panelPart(_ w: Window, _ id: String) throws -> Element {
        guard let p = w.element.find(5, limit: 360, { $0.identifier == id }) else {
            throw Problem("missing_panel_control", "Cannot locate the standard \(id) control.")
        }
        return p
    }
    func selectedFile(_ url: URL) -> Bool {
        guard let f = focus else { return false }
        let selected = f.elements("AXSelectedChildren") + f.elements("AXSelectedRows")
        let expected = url.standardizedFileURL.resolvingSymlinksInPath().path
        var paths = Set<String>()
        for row in selected {
            _ = row.scan(depth: 4, limit: 64) { x in
                if let v = x.raw("AXURL") as? URL, v.isFileURL {
                    let resolved = (v as NSURL).filePathURL ?? v
                    paths.insert(resolved.standardizedFileURL.resolvingSymlinksInPath().path)
                }
                return true
            }
        }
        return paths == [expected]
    }
    func files(_ args: Obj, fromImportMenu: Bool = false, bounceSettings: Obj? = nil) throws -> Obj {
        let w = try window(args.require("window"))
        try assertWindow(w, allowDialog: true)
        if projectKey != nil { _ = try checkProject(args) }
        let id = w.element.identifier
        guard ["open-panel", "save-panel"].contains(id) else {
            throw Problem(
                "no_file_panel", "A standard Logic open/save panel is required. No generic dialog is accepted.")
        }
        let action = try args.require("action")
        if action == "cancel" {
            guard w.sheets.isEmpty else { throw Problem("sheet_open", "Resolve the current sheet first.") }
            try panelPart(w, "CancelButton").action()
            ms(145)
            refresh()
            return !winList.contains(where: { $0.key == w.key })
                ? verified(overview(), "File panel closed.") : sent(overview(), "Inspect the file panel.")
        }
        let path = try args.require("path")
        let submit = ["open", "save"].contains(action)
        guard !submit || args.flag("confirm") else {
            throw Problem("confirmation_required", "Use confirm=true to submit a dialog.")
        }
        let url: URL
        let isOpen = id == "open-panel"
        if isOpen && ["select", "open"].contains(action) {
            url = try fileURL(
                path,
                suffixes: audioSuffixes + [
                    "mid", "midi", "musicxml", "xml", "mxl", "aaf", "fcpxml", "logicx", "patch", "cst", "pst",
                    "aupreset", "mov",
                ])
            let audioImportPanel =
                audioSuffixes.contains(url.pathExtension.lowercased()) && matches(w.title, ["打开文件", "Open File"])
                && w.element.find(
                    4, limit: 160,
                    {
                        ["AXCheckBox", "AXButton"].contains($0.role)
                            && matches($0.title, ["试听", "Audition", "Preview", "Play"])
                    }) != nil
                && w.element.find(4, limit: 160, { $0.identifier == "OptionsButton" }) != nil
            if submit && !fromImportMenu && !audioImportPanel
                && !matches(
                    w.title, ["导入", "Import", "导入 MIDI 文件", "Import MIDI File", "导入音频文件", "Import Audio File"])
            {
                try protectSwitch(args)
            }
            if !selectedFile(url) { try panelGoto(w, url: url) }
            guard waitFor(1.5, { self.selectedFile(url) ? true : nil }) == true else {
                throw Problem(
                    "selection_unconfirmed",
                    "The selected file URL could not be verified. The panel has not been submitted.")
            }
            if !submit {
                return verified(
                    ["selection": url.path, "window": w.key],
                    "Selected file URL matches the resolved local file. No import submitted.")
            }
        } else if !isOpen && ["prepareSave", "save"].contains(action) {
            url = try outputURL(path)
            if submit { try BounceReceipt.preflight(args, url) }
            let folder = url.deletingLastPathComponent()
            try panelGoto(w, url: folder)
            let location = try panelPart(w, "where popup").string("AXValue")
            let localized = (try? folder.resourceValues(forKeys: [.localizedNameKey]).localizedName) ?? ""
            guard !location.isEmpty, location == folder.lastPathComponent || location == localized else {
                throw Problem(
                    "folder_unconfirmed", "Destination folder not confirmed.",
                    ["folder": folder.path, "visible": location])
            }
            let name = try panelPart(w, "saveAsNameTextField")
            try name.set(url.lastPathComponent)
            ms(110)
            let value = name.string("AXValue")
            guard value == url.lastPathComponent else {
                throw Problem(
                    "filename_mismatch", "Save As field differs. Verify the extension.",
                    ["field": value, "requested": url.lastPathComponent])
            }
            if !submit {
                return verified(
                    ["path": url.path, "window": w.key], "File name and destination set. No Save submitted.")
            }
            _ = try outputURL(path)
        } else {
            throw Problem("wrong_dialog", "Use select/open for the Open panel, prepareSave/save for Save As.")
        }
        try assertWindow(w, allowDialog: true)
        guard w.sheets.isEmpty, let button = try? panelPart(w, "OKButton"), button.enabled else {
            throw Problem("dialog_blocked", "The expected action is disabled or a secondary sheet appeared.")
        }
        if isOpen && !selectedFile(url) {
            throw Problem("selection_changed", "The selected file changed before submission.")
        }
        if !isOpen && audioSuffixes.contains(url.pathExtension.lowercased()) {
            // A real-time bounce may block AX for the entire song. Never wait
            // for panel dismissal or query Logic after this press.
            return try BounceReceipt.submit(args, url, settings: bounceSettings) {
                try self.assertWindow(w, allowDialog: true)
                guard w.sheets.isEmpty,
                    try self.panelPart(w, "saveAsNameTextField").string("AXValue") == url.lastPathComponent,
                    try outputURL(path) == url
                else { throw Problem("save_changed", "Recheck the save panel.") }
                AXUIElementSetMessagingTimeout(button.ax, 1.5)
                try button.action()
            }
        }
        do { try button.action() } catch let p as Problem where p.code == "ax_action" {
            // The panel can exit while accepting AXPress. Never resubmit it.
            refresh()
            if responsive && winList.contains(where: { $0.key == w.key }) { throw p }
        }
        _ = waitFor(2.0, step: 100) {
            self.refresh()
            return self.winList.contains(where: { $0.key == w.key }) ? nil : true
        }
        var resolved = url
        if !isOpen {
            let matches = waitFor(2.2, step: 120) { () -> [URL]? in
                let found = outputVariants(url).filter { fm.fileExists(atPath: $0.path) }
                return found.isEmpty ? nil : found
            }
            if let matches = matches, matches.count == 1 { resolved = matches[0] }
        }
        refresh()
        let d: Obj = [
            "path": resolved.path, "requested": url.path, "after": overview(),
            "exists": fm.fileExists(atPath: resolved.path),
        ]
        if !isOpen && responsive && fm.fileExists(atPath: resolved.path)
            && !winList.contains(where: { $0.key == w.key })
        {
            return verified(d, "New filesystem entry exists and the panel closed. Inspect file content separately.")
        }
        return sent(d, "The file dialog was submitted. Check any secondary prompts and verify the resulting media.")
    }
}

func outputURL(_ path: String) throws -> URL {
    guard path.hasPrefix("/"), !path.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
    else {
        throw Problem("invalid_path", "Use an absolute local path without line breaks.")
    }
    let u = URL(fileURLWithPath: path).standardizedFileURL
    let dir = u.deletingLastPathComponent().resolvingSymlinksInPath()
    let allowed =
        audioSuffixes + [
            "mid", "midi", "logicx", "aaf", "xml", "mxl", "musicxml", "fcpxml", "mov", "aupreset", "pst", "cst",
            "patch",
        ]
    guard allowed.contains(u.pathExtension.lowercased()), !u.lastPathComponent.hasPrefix("."),
        !dir.pathComponents.contains(where: { $0.lowercased().hasSuffix(".logicx") }),
        (try? dir.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true
    else {
        throw Problem(
            "invalid_output", "Use an existing folder outside the project and an explicit media/project suffix.")
    }
    let url = dir.appendingPathComponent(u.lastPathComponent)
    guard
        outputVariants(url).allSatisfy({
            !fm.fileExists(atPath: $0.path) && (try? fm.destinationOfSymbolicLink(atPath: $0.path)) == nil
        })
    else {
        throw Problem("exists", "Choose a fresh output name. Existing files are never replaced.")
    }
    return url
}

func outputVariants(_ url: URL) -> [URL] {
    let group = [["aif", "aiff"], ["mid", "midi"], ["wav", "wave"]]
    guard let variants = group.first(where: { $0.contains(url.pathExtension.lowercased()) }) else { return [url] }
    var paths = variants.map { url.deletingPathExtension().appendingPathExtension($0) }
    if !paths.contains(url) { paths.append(url) }
    return paths
}
