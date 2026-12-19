import AppKit
import ApplicationServices
import CryptoKit
import Darwin
import Foundation

/// One process, one exclusive bridge lock, one master path. No public
/// "close"/"open" primitive and no interval in which either package is removed.
enum MasterReload {
    struct Node: Equatable {
        let dev: dev_t
        let ino: ino_t

        init(_ name: String, at fd: Int32 = AT_FDCWD, owned: Bool = false) throws {
            var st = stat()
            guard fstatat(fd, name, &st, AT_SYMLINK_NOFOLLOW) == 0, st.st_mode & S_IFMT == S_IFDIR,
                !owned || (st.st_uid == geteuid() && st.st_mode & 0o7777 == 0o700)
            else { throw Problem("master_path", "Expected real package directories and a private workspace.") }
            dev = st.st_dev
            ino = st.st_ino
        }
    }

    static func canonical(_ path: String) throws -> URL {
        guard let value = realpath(path, nil) else { throw Problem("master_path", "Missing project path.") }
        defer { free(value) }
        return URL(fileURLWithPath: String(cString: value), isDirectory: true)
    }

    static func workspaceKey(_ path: String) -> String {
        SHA256.hash(data: Data(path.precomposedStringWithCanonicalMapping.utf8))
            .prefix(12).map { String(format: "%02x", $0) }.joined()
    }

    // A Logic journal is never treated as an empty document. Only a known,
    // clean, live owner can checkpoint and settle one on controlled close.
    static func cacheState(_ url: URL) throws -> String {
        let base = url.appendingPathComponent("Alternatives/000/Autosave")
        guard fm.fileExists(atPath: base.path) else { return "none" }
        let names = try fm.contentsOfDirectory(atPath: base.path).filter { $0 != ".dummy" }
        if names.isEmpty { return "none" }
        var song = false
        for name in names {
            guard
                name.range(
                    of: #"^\d{4}-\d{2}-\d{2} \d\d:\d\d:\d\dZ\.(displayData|songData|pluginData)$"#,
                    options: .regularExpression) != nil
            else { return "unknown" }
            let child = base.appendingPathComponent(name)
            let info = try child.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey, .isRegularFileKey])
            if info.isSymbolicLink == true { return "unknown" }
            if child.pathExtension == "pluginData" {
                guard info.isDirectory == true, try fm.contentsOfDirectory(atPath: child.path).isEmpty else {
                    return "plugin"
                }
            } else {
                guard info.isRegularFile == true else { return "unknown" }
                if child.pathExtension == "songData" { song = true }
            }
        }
        return song ? "journal" : "display"
    }

    struct Pair {
        let master, staged: URL
        var before: String
        let next: String
        let original, replacement: Node
        let closedOnly: Bool

        init(_ a: Obj) throws {
            closedOnly = a.flag("closedOnly")
            before = a.str("expectedDigest")
            next = a.str("candidateDigest")
            guard !ControlMode.interactive, a.flag("confirm"),
                closedOnly || (a.flag("allowReload") && a.int("expectedPID") > 0 && !a.str("project").isEmpty),
                before.count == 64, next.count == 64, before != next
            else {
                throw Problem(
                    "master_consent", "Confirm the precise master, staged digest and requested reload mode.")
            }
            func checked(_ raw: String) throws -> URL {
                _ = try TemplatePackage.check(raw)
                let url = try MasterReload.canonical(raw)
                // Foundation may use /var for /private/var, including in its
                // temporaryDirectory. Don't accept symlinked staging folders.
                guard raw == url.path || (raw.hasPrefix("/var/") && "/private" + raw == url.path)
                else { throw Problem("master_path", "Use the canonical path to the project.") }
                return url
            }
            master = try checked(a.require("path"))
            staged = try checked(a.require("candidate"))
            let work = staged.deletingLastPathComponent()
            let group = work.deletingLastPathComponent()
            let base = group.deletingLastPathComponent()
            let suffix = String(work.lastPathComponent.dropFirst(5))
            guard !master.pathComponents.contains(".logic-pilot"),
                staged.lastPathComponent == master.lastPathComponent,
                work.lastPathComponent == "work-" + suffix, let id = UUID(uuidString: suffix),
                id.uuidString.lowercased() == suffix,
                group.lastPathComponent == MasterReload.workspaceKey(master.path),
                base.lastPathComponent == ".logic-pilot",
                base.deletingLastPathComponent().path == master.deletingLastPathComponent().path,
                try master.resourceValues(forKeys: [.volumeIsLocalKey]).volumeIsLocal == true
            else { throw Problem("master_path", "Only the master's own same-name local staging slot is allowed.") }
            original = try Node(master.path)
            replacement = try Node(staged.path)
            guard original.dev == replacement.dev, original != replacement else {
                throw Problem("master_volume", "Stage a distinct package on the same local volume.")
            }
            try checkNodes()
        }

        func checkNodes(swapped: Bool = false) throws {
            var parent = staged
            for _ in 0..<3 {
                parent = parent.deletingLastPathComponent()
                _ = try Node(parent.path, owned: true)
            }
            guard try MasterReload.canonical(master.path).path == master.path,
                try MasterReload.canonical(staged.path).path == staged.path,
                try Node(master.path) == (swapped ? replacement : original),
                try Node(staged.path) == (swapped ? original : replacement)
            else { throw Problem("master_changed", "A project or workspace directory was replaced.") }
        }

        var savedJournal = false
        private func verify(_ url: URL, digest: String, allowJournal: Bool = false) throws -> String {
            guard try Archive.digest(url).key == digest else {
                throw Problem(
                    "master_changed", "Package contents changed. Reinspect both versions before continuing.")
            }
            let alternatives = url.appendingPathComponent("Alternatives")
            let choices = try fm.contentsOfDirectory(atPath: alternatives.path)
                .filter { !$0.isEmpty && $0.allSatisfy(\.isNumber) }
            let state = try MasterReload.cacheState(url)
            guard choices == ["000"], state == "none" || (allowJournal && ["display", "journal"].contains(state))
            else {
                throw Problem(
                    "master_pending", "Inspect alternative count and pending autosave before exchange.",
                    ["autosaveState": state, "alternatives": choices.count])
            }
            return try SurfaceProjectFile.digest(url)
        }

        @discardableResult func verify(swapped: Bool = false) throws -> String {
            try checkNodes(swapped: swapped)
            _ = try verify(staged, digest: swapped ? before : next, allowJournal: swapped && savedJournal)
            let core = try verify(master, digest: swapped ? next : before, allowJournal: !swapped && savedJournal)
            try checkNodes(swapped: swapped)
            return core
        }

        func exchange() throws {
            let flags = O_RDONLY | O_CLOEXEC | O_DIRECTORY | O_NOFOLLOW_ANY
            let left = Darwin.open(master.deletingLastPathComponent().path, flags)
            guard left >= 0 else { throw Problem("master_path", "Cannot pin the source directory.") }
            defer { Darwin.close(left) }
            let right = Darwin.open(staged.deletingLastPathComponent().path, flags)
            guard right >= 0 else { throw Problem("master_path", "Cannot pin the staging directory.") }
            defer { Darwin.close(right) }
            try checkNodes()
            let name = master.lastPathComponent
            guard try Node(name, at: left) == original, try Node(name, at: right) == replacement else {
                throw Problem("master_changed", "The master or staging location changed before exchange.")
            }
            guard renameatx_np(left, name, right, name, UInt32(RENAME_SWAP | RENAME_NOFOLLOW_ANY)) == 0 else {
                throw Problem(
                    "master_exchange", "Atomic swap unavailable. No copy/delete fallback.", ["errno": errno])
            }
            Dispatch.mark("atomically exchange same-path master and staged package")
        }
    }

    /// Testable transaction boundary. The only bridge entry constructs LogicHost.
    protocol Host {
        func ready() throws
        func closeClean(_ onSend: () -> Void) throws
        func requireClosed() throws
        func reopen(_ onSend: () -> Void) throws -> String
    }

    static func handle(_ a: Obj, authorize: () throws -> Void) throws -> Obj {
        var pair = try Pair(a)
        let host = try LogicHost(a, pair)
        if !pair.closedOnly, ["display", "journal"].contains(try cacheState(pair.master)) {
            try host.ready()
            guard let s = host.session, let w = s.arrange, try Archive.matches(a.require("autosaveCheckpoint"), w)
            else {
                throw Problem("checkpoint_changed", "A saved live journal requires an intact checkpoint.")
            }
            pair.savedJournal = true
        }
        let sample = pair.closedOnly ? nil : VisibilitySample()
        var out = try perform(pair, host: host, authorize: authorize)
        if pair.savedJournal { out["autosaveCheckpoint"] = a.str("autosaveCheckpoint") }
        sample?.annotate(&out)
        return out
    }

    // Retry only observations during a transition. A missing AX reply never
    // proves that a window closed and never counts towards a stable identity.
    static func stableWindow(
        seconds: TimeInterval, step: Int, consecutive: Int, observe: () throws -> String?
    ) throws -> String? {
        let deadline = ProcessInfo.processInfo.systemUptime + seconds
        var previous: String?
        var count = 0
        repeat {
            var token: String?
            do {
                token = try observe()
            } catch let problem as Problem
                where ["gui_unavailable", "windows_inaccessible", "master_windows"].contains(problem.code)
            {
                token = nil
            }
            if let token {
                count = token == previous ? count + 1 : 1
                if count >= consecutive { return token }
            }
            previous = token
            ms(step)
        } while ProcessInfo.processInfo.systemUptime < deadline
        return nil
    }

    static func perform(_ original: Pair, host: Host, authorize: () throws -> Void) throws -> Obj {
        var pair = original
        let durable = pair.savedJournal ? try Archive.inventory(pair.master).durable : nil
        var closeSent = false
        var closed = false
        var swapped = false
        var openSent = false
        var project: String?
        var core: String?
        func report() -> Obj {
            compact([
                "path": pair.master.path, "candidate": pair.staged.path,
                "beforeDigest": pair.before, "candidateDigest": pair.next,
                "digest": core != nil ? pair.next : nil, "projectDataSHA256": core, "project": project,
                "previousDigest": core != nil ? pair.before : nil,
                "closedOnly": pair.closedOnly, "closeSent": closeSent, "closed": closed,
                "swapped": swapped, "openSent": openSent, "reopened": project != nil,
                "inLogic": project != nil, "audioVerified": false, "savedByLogic": false,
                "retryWithoutInspection": false,
            ])
        }
        try host.ready()
        try pair.verify()
        try host.ready()
        // Finish hashing before the final operation authorization.
        // closeClean checks the live document again immediately before AXPress.
        try authorize()
        do {
            if !pair.closedOnly { try host.closeClean { closeSent = true } }
            try host.requireClosed()
            closed = true
            if let durable = durable {
                let now = try Archive.inventory(pair.master)
                guard now.durable == durable else {
                    throw Problem("master_changed", "Document data changed on close. Both versions retained.")
                }
                if now.key != pair.before {
                    guard try cacheState(pair.master) == "none" else {
                        throw Problem("master_pending", "Inspect the changed journal after close.")
                    }
                    pair.before = now.key
                    pair.savedJournal = false
                }
            }
            try pair.verify()
            try host.requireClosed()
            try pair.exchange()
            swapped = true
            core = try pair.verify(swapped: true)
            try host.requireClosed()
            if !pair.closedOnly {
                let newProject = try host.reopen { openSent = true }
                try pair.checkNodes(swapped: true)
                guard try SurfaceProjectFile.digest(pair.master) == core else {
                    throw Problem("master_changed", "The score changed while reopening. Inspect disk and live state.")
                }
                project = newProject
            }
            return verified(
                report(),
                pair.closedOnly
                    ? "Exchanged both verified packages. The master remains closed."
                    : "Reopened the same master path, checked its new score digest and retained the previous package. Check the live arrangement separately."
            )
        } catch {
            if !closeSent && !swapped { throw error }
            let p = error as? Problem ?? Problem("master_reload", error.localizedDescription)
            var out = report()
            out["code"] = p.code
            out["message"] = p.message
            out["details"] = p.details
            out["dispatched"] = Dispatch.writes
            return result("uncertain", out)
        }
    }
}

extension MasterReload {
    private final class LogicHost: Host {
        let a: Obj
        let pair: Pair
        let session: Session?
        private var previous: Window?
        private var other: String?
        private var observedClosed = false

        init(_ a: Obj, _ pair: Pair) throws {
            self.a = a
            self.pair = pair
            session = pair.closedOnly && Session.running.isEmpty ? nil : try Session()
            if let s = session, !pair.closedOnly {
                guard a.int("expectedPID") == Int(s.pid), s.app.bundleURL != nil else {
                    throw Problem("master_pid", "Verify the current Logic process and saved document.")
                }
            }
        }

        private func inspect(_ s: Session, loading: Bool = false) throws {
            s.refresh()
            try s.checkAccess()
            if s.modalWindow != nil && !loading {
                throw Problem("master_prompt", "Review the Logic prompt before continuing. No dialog response.")
            }
            guard s.windowsAccessible, s.modalWindow == nil,
                let all = s.root.raw("AXWindows") as? [AXUIElement], all.count == s.winList.count,
                s.winList.allSatisfy({ w in all.contains { CFEqual($0, w.element.ax) } })
            else {
                throw Problem(
                    "master_windows", "Logic has a prompt or an incomplete window list. No dialog response.")
            }
        }

        private func current(_ s: Session) throws -> (Window, Element) {
            try inspect(s)
            let w = try s.allowProjectWrite(a, stopRequired: true)
            guard !s.app.isHidden, !w.temporaryProject, s.soleSurfaceProject(w),
                s.winList.allSatisfy({
                    $0.key == w.key || ($0.document.isEmpty && $0.element.subrole != "AXStandardWindow")
                }),
                w.element.bool("AXMinimized") == false, let file = w.file,
                try MasterReload.canonical(file.path).path == pair.master.path,
                try Toolbar(w).toggle("record") == false,
                let button = w.element.ref("AXCloseButton"), button.role == "AXButton",
                button.subrole == "AXCloseButton", button.actions.contains("AXPress"), button.enabled,
                button.attributes.contains("AXEdited"), button.bool("AXEdited") == false
            else {
                throw Problem(
                    "master_busy", "Require a single saved and stopped Tracks document, without pending edits.")
            }
            if let prior = previous {
                guard prior.key == w.key, prior.element.same(w.element) else {
                    throw Problem("master_document", "The original Tracks window changed.")
                }
            }
            previous = w
            return (w, button)
        }

        func ready() throws {
            if pair.closedOnly {
                try requireClosed()
                return
            }
            guard let s = session else { throw Problem("master_pid", "Cannot identify Logic.") }
            _ = try current(s)
        }

        func closeClean(_ onSend: () -> Void) throws {
            guard !pair.closedOnly, let s = session else { throw Problem("master_mode", "No reload authorized.") }
            let (window, button) = try current(s)
            try pair.checkNodes()
            try ControlMode.checkCooperation(force: true)
            guard let fresh = window.element.ref("AXCloseButton"), fresh.same(button),
                window.projectRef == a.str("project"), !s.app.isTerminated,
                try Toolbar(window).toggle("play") == false, try Toolbar(window).toggle("record") == false,
                fresh.bool("AXEdited") == false
            else {
                throw Problem("master_busy", "The target changed before closing.")
            }
            // This is the only close dispatch. Never route via a menu, the
            // front application, a generic AX path or a keyboard shortcut.
            onSend()
            Dispatch.mark("close verified clean master via its own AXCloseButton")
            guard AXUIElementPerformAction(button.ax, kAXPressAction as CFString) == .success else {
                throw Problem("master_close", "Close was not acknowledged. Inspect the master before continuing.")
            }
            ms(140)
            let closed = try MasterReload.stableWindow(seconds: 12, step: 140, consecutive: 3) {
                try inspect(s)
                var role: CFTypeRef?
                if s.winList.isEmpty, !s.app.isHidden,
                    AXUIElementCopyAttributeValue(window.element.ax, kAXRoleAttribute as CFString, &role)
                        == .invalidUIElement
                {
                    return "closed"
                }
                guard s.winList.allSatisfy({ $0.key == window.key || ($0.document.isEmpty && !$0.isTracks) })
                else { throw Problem("master_document", "Another document appeared while closing the master.") }
                return nil
            }
            if closed != nil { return }
            throw Problem("master_close", "Could not verify a complete project close. No exchange was attempted.")
        }

        func requireClosed() throws {
            guard let s = session else {
                guard pair.closedOnly, Session.running.isEmpty else {
                    throw Problem("master_pid", "Logic started during the operation.")
                }
                return
            }
            if pair.closedOnly {
                try inspect(s)
            } else {
                // The old AX tree may disappear again between verification
                // and the disk exchange. Never infer closure from an AX error.
                let ready = try MasterReload.stableWindow(seconds: 5, step: 160, consecutive: 1) {
                    try inspect(s)
                    return "observed"
                }
                guard ready != nil else {
                    throw Problem("master_windows", "Could not read the complete window list after closing.")
                }
                try ControlMode.checkCooperation(force: true)
            }
            if s.app.isHidden && s.winList.isEmpty {
                throw Problem("master_open", "Cannot prove that a hidden Logic instance closed its project.")
            }
            var currentOther: String?
            if !s.winList.isEmpty {
                // Offline only: permit a different, unambiguous saved path.
                // Compare inode as well as spelling on case-insensitive volumes.
                guard pair.closedOnly, let w = s.arrange, s.soleSurfaceProject(w),
                    !w.temporaryProject, let file = w.file, file.pathExtension.lowercased() == "logicx",
                    s.winList.allSatisfy({
                        $0.file == w.file || ($0.document.isEmpty && $0.element.subrole != "AXStandardWindow")
                    })
                else {
                    throw Problem("master_open", "The master may be open. Close it or request an approved reload.")
                }
                let url = try MasterReload.canonical(file.path)
                let id = try Node(url.path)
                guard url.path != pair.master.path, url.path != pair.staged.path,
                    id != pair.original, id != pair.replacement
                else { throw Problem("master_open", "A source or staged document is open in Logic.") }
                currentOther = w.projectRef
            }
            if observedClosed, currentOther != other {
                throw Problem(
                    "master_document", "The open Logic document changed while checking the offline operation.")
            }
            observedClosed = true
            other = currentOther
        }

        func reopen(_ onSend: () -> Void) throws -> String {
            guard let s = session, !pair.closedOnly, previous != nil, observedClosed, let appURL = s.app.bundleURL,
                !s.app.isHidden
            else { throw Problem("master_reopen", "Cannot verify the original Logic instance.") }
            let config = NSWorkspace.OpenConfiguration()
            config.activates = false
            config.createsNewApplicationInstance = false
            config.addsToRecentItems = false
            config.promptsUserIfNeeded = false
            try requireClosed()
            try pair.checkNodes(swapped: true)
            try ControlMode.checkCooperation(force: true)
            try s.verifyPID()
            var done = false
            var accepted = false
            onSend()
            Dispatch.mark("reopen the same master path without activation")
            NSWorkspace.shared.open([pair.master], withApplicationAt: appURL, configuration: config) { app, err in
                accepted = err == nil && app?.processIdentifier == s.pid
                done = true
            }
            spinUntil(6) { done }
            guard done, accepted else {
                throw Problem("master_reopen", "Reopen not acknowledged by the same Logic instance. Do not retry.")
            }
            ms(180)
            let project = try MasterReload.stableWindow(seconds: 30, step: 180, consecutive: 4) {
                try inspect(s, loading: true)
                guard let w = s.arrange, let url = w.file else { return nil }
                guard s.soleSurfaceProject(w), try MasterReload.canonical(url.path).path == pair.master.path
                else {
                    throw Problem("master_document", "Unexpected Logic document after reopening.")
                }
                let bar = try? Toolbar(w)
                guard !s.app.isHidden, !w.temporaryProject, w.element.bool("AXMinimized") == false,
                    bar?.toggle("play") == false, bar?.toggle("record") == false,
                    w.element.ref("AXCloseButton")?.bool("AXEdited") == false
                else { return nil }
                try ControlMode.checkCooperation(force: true)
                return w.projectRef
            }
            if let project { return project }
            throw Problem(
                "master_reopen", "The master is on disk but the clean, stopped Logic window did not stabilize.")
        }
    }
}
