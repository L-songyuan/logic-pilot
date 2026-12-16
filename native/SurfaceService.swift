import AppKit
import Darwin
import Foundation

/// A single optional process owns the two virtual MIDI endpoints across MCP clients.
/// It has no app UI, login item, network listener or periodic MIDI transmission.
enum SurfaceService {
    static let endpoint = "surface"
    static let build = "3.1.1"
    static func request(_ a: Obj, write: Bool = false) throws -> Obj {
        var args = a
        if write, ProcessInfo.processInfo.environment["LOGIC_PILOT_COOPERATE"] == "1" {
            let state = try request(["action": "status"])
            guard state.flag("cooperation") else {
                throw Problem(
                    "surface_upgrade", "This port owner predates collaboration checks. Reconnect when safe.")
            }
            try ControlMode.checkCooperation()
            args["cooperation"] = true
        }
        args["protocolVersion"] = 2
        args["deadline"] = ProcessInfo.processInfo.systemUptime + 12
        let payload = try JSONSerialization.data(withJSONObject: args)
        let reply = try LocalChannel.request(endpoint, line: payload, timeoutMs: 22500, write: write)
        if ["status", "sync"].contains(a.str("action")), reply["paired"] != nil {
            var data = SurfaceComparison.freshness(reply)
            data["clientVersion"] = build
            return data
        }
        return reply
    }
    static func handle(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        if action == "compare" {
            return try SurfaceComparison.read(args, before: handle(["action": "status"]))
        }
        if action == "status" || action == "start" {
            do { return try request(["action": "status"]) } catch let p as Problem where p.code == "offline" {
                if action == "status" {
                    return observed([
                        "active": false, "phase": "offline", "paired": false, "linkFresh": false,
                        "inputPort": SurfaceMIDI.toLogic, "outputPort": SurfaceMIDI.fromLogic,
                    ])
                }
            }
            guard args.flag("confirm") else {
                throw Problem(
                    "confirmation_required", "Starting adds two temporary virtual CoreMIDI ports. Use confirm=true.")
            }
            try LocalChannel.ensureDirectory()
            let process = Process()
            process.executableURL = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
            process.arguments = ["--serve-surface"]
            var env = ProcessInfo.processInfo.environment
            env["LOGIC_PILOT_INTERACTIVE"] = "0"
            process.environment = env
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = FileHandle.nullDevice
            let logURL = LocalChannel.directory.appendingPathComponent("surface-start.log")
            let fd = open(logURL.path, O_CREAT | O_WRONLY | O_TRUNC | O_CLOEXEC | O_NOFOLLOW, 0o600)
            guard fd >= 0 else { throw Problem("surface_log", "Cannot open private startup log.") }
            let log = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            process.standardError = log
            Dispatch.mark("create MCU ports")
            try process.run()
            if var d = waitFor(3.5, step: 65, { try? request(["action": "status"]) }) {
                d["status"] = "verified"
                d["evidence"] = "Port owner answered. This does not establish a Logic mapping."
                return d
            }
            if process.isRunning { process.terminate() }
            let detail = String((try? String(contentsOf: logURL, encoding: .utf8))?.prefix(360) ?? "")
            throw Problem("surface_start", "Could not start the local MCU endpoint owner.", ["reason": detail])
        }
        if action == "disconnect", !args.flag("confirm") {
            throw Problem("confirmation_required", "Stopping the MCU port owner requires confirm=true.")
        }
        if ["instrumentPage", "pageStep", "endPage"].contains(action) {
            guard try handle(["action": "status"]).flag("instrumentPages") else {
                throw Problem("surface_upgrade", "A 2.8 controller is required. Do not reconnect automatically.")
            }
        }
        if MCUState.markerKeys[action] != nil {
            let state = try handle(["action": "status"])
            guard state.flag("markerNavigation") else {
                throw Problem(
                    "marker_version", "A newer surface owner is required. Do not reconnect without consent.")
            }
        }
        if ["panStep", "instrumentStep"].contains(action) {
            let before = try handle(["action": "status"])
            guard before.flag("encoderSteps") else {
                throw Problem(
                    "encoder_unavailable",
                    "This controller was loaded before guarded encoders were available. Reconnect only when safe.")
            }
        }
        if action == "mute" {
            let before = try handle(["action": "status"])
            let strips = before["strips"] as? [Obj] ?? []
            guard strips.count == 8, strips.allSatisfy({ ($0["lights"] as? Obj)?.str("solo") == "off" }) else {
                throw Problem("solo_active", "Check solo on each strip before using hardware mute.")
            }
        }
        if action == "save" {
            let state = try request(["action": "status"])
            guard state.flag("linkFresh"), args.str("session") == state.str("session"), args.flag("confirm") else {
                throw Problem("surface_session", "Refresh status and confirm the named project before saving.")
            }
            if state.str("saveCheck") != "sha256" {
                return try saveOnEarlierOwner(args)
            }
        }
        let reply = try request(args, write: true)
        if action == "disconnect", reply.str("status") == "verified" {
            let path = try LocalChannel.socketPath(endpoint)
            if waitFor(2.0, { !fm.fileExists(atPath: path) ? true : nil }) != true {
                return sent(reply, "Port shutdown has not finished.")
            }
        }
        return reply
    }
    /// A MIDI port owner can outlive a server update. Keep the existing routing
    /// untouched while still requiring content-based verification on this client.
    static func saveOnEarlierOwner(_ args: Obj) throws -> Obj {
        let s = try Session()
        let w = try s.allowProjectWrite(args, stopRequired: true)
        guard s.soleSurfaceProject(w), !w.temporaryProject, let file = try? Archive.source(w),
            try Toolbar(w).toggle("record") == false, let dirty = w.element.ref("AXCloseButton")?.bool("AXEdited")
        else {
            throw Problem("save_as_required", "Need one named, idle, accessible Logic package.")
        }
        if !dirty { return verified(["changed": false, "path": file.path], "The edited flag is already clear.") }
        _ = try args.require("checkpoint")
        let before = try SurfaceProjectFile.digest(file)
        var reply = try request(args, write: true)
        guard reply.str("status") == "verified", reply["changed"] as? Bool != false else { return reply }
        s.refresh()
        guard let actual = s.arrange, s.windowsAccessible, s.modalWindow == nil, s.soleSurfaceProject(actual),
            actual.key == w.key, actual.file == file, actual.element.ref("AXCloseButton")?.bool("AXEdited") == false,
            let after = try? SurfaceProjectFile.digest(file), before != after
        else {
            reply["retryWithoutInspection"] = false
            return sent(
                reply,
                "The previous port owner reported success, but file content or edited state could not be confirmed.")
        }
        reply["savedBefore"] = before
        reply["savedAfter"] = after
        return verified(reply, "Same named project, changed ProjectData SHA-256, and cleared edited flag.")
    }
    static func listen() throws {
        try LocalChannel.ensureDirectory()
        let path = try LocalChannel.socketPath(endpoint)
        let lock = open(path + ".lock", O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard lock >= 0 else { throw Problem("ipc_lock", "Missing private lock.") }
        defer { close(lock) }
        guard flock(lock, LOCK_EX | LOCK_NB) == 0 else { throw Problem("busy", "Surface already running.") }
        let listener = try LocalChannel.socketFD()
        defer { close(listener) }
        var previous = stat()
        if lstat(path, &previous) == 0 {
            guard previous.st_uid == geteuid(), previous.st_mode & S_IFMT == S_IFSOCK else {
                throw Problem("unexpected_path", "IPC path occupied.")
            }
            unlink(path)
        }
        guard LocalChannel.addr(path, { Darwin.bind(listener, $0, $1) }) == 0 else {
            throw Problem("ipc_bind", "Cannot bind private local endpoint.")
        }
        defer { unlink(path) }
        guard chmod(path, 0o600) == 0, Darwin.listen(listener, 12) == 0 else {
            throw Problem("ipc_listen", "Cannot listen on local endpoint.")
        }
        let surface = SurfaceMIDI()
        defer { surface.shutdown() }
        try surface.start()
        var historyTicket: SurfaceHistoryTicket?
        var instrumentPage: InstrumentLease?
        var finished = false
        var ownerPID = Session.running.first?.processIdentifier
        let created = ProcessInfo.processInfo.systemUptime
        var checked = created
        while !finished {
            autoreleasepool {
                let now = ProcessInfo.processInfo.systemUptime
                if now - checked > 2 {
                    checked = now
                    if let pid = ownerPID {
                        if !Session.running.contains(where: { $0.processIdentifier == pid }) {
                            finished = true
                            return
                        }
                    } else {
                        ownerPID = Session.running.first?.processIdentifier
                        if ownerPID == nil && now - created > 600 {
                            finished = true
                            return
                        }
                    }
                }
                _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.002))
                var wait = pollfd(fd: listener, events: Int16(POLLIN), revents: 0)
                guard poll(&wait, 1, 180) > 0, wait.revents & Int16(POLLIN) != 0 else { return }
                let client = accept(listener, nil, nil)
                guard client >= 0 else { return }
                defer { close(client) }
                Dispatch.writes.removeAll(keepingCapacity: true)
                var response: Obj
                do {
                    try LocalChannel.prepare(client, timeoutMs: 1500)
                    let frame = try LocalChannel.readLine(client, max: 16384)
                    guard let a = try JSONSerialization.jsonObject(with: frame) as? Obj, a.int("protocolVersion") == 2
                    else {
                        throw Problem("protocol", "Unsupported surface request.")
                    }
                    try checkAlive(a, client)
                    let action = try a.require("action")
                    switch action {
                    case "status":
                        var state = surface.info
                        state["version"] = build
                        state["saveCheck"] = "sha256"
                        state["historyTickets"] = true
                        state["encoderSteps"] = true
                        state["instrumentPages"] = true
                        state["markerNavigation"] = true
                        state["cooperation"] = true
                        state["pid"] = getpid()
                        response = observed(state)
                    case "previousMarker", "nextMarker", "createMarker":
                        response = try surface.marker(a, client: client)
                    case "instrumentPage", "pageStep", "endPage":
                        response = try surface.instrument(a, client: client, lease: &instrumentPage)
                    case "panStep", "instrumentStep": response = try surface.step(a, client: client)
                    case "historyList", "undo", "redo":
                        response = try surface.performHistory(a, client: client, ticket: &historyTicket)
                    case "disconnect":
                        guard a.flag("confirm"), a.str("session") == surface.snapshot.session else {
                            throw Problem("surface_session", "Confirm with the current surface session.")
                        }
                        finished = true
                        response = verified(["active": false], "Owner accepted shutdown.")
                    case "sync":
                        guard a.flag("confirm"), a.str("session") == surface.snapshot.session else {
                            throw Problem("surface_session", "Use the current session and confirm=true.")
                        }
                        let active = try Session()
                        guard active.modalWindow == nil, active.windowsAccessible,
                            let project = active.arrange, active.soleSurfaceProject(project),
                            try Toolbar(project).toggle("record") == false
                        else {
                            throw Problem(
                                "cannot_sync", "Stop recording, open one project and resolve any Logic dialogs.")
                        }
                        try checkAlive(a, client)
                        Dispatch.mark("MCU connection query")
                        try surface.announce()
                        _ = waitFor(1.45, step: 60) { surface.snapshot.paired ? true : nil }
                        let data = surface.info
                        response =
                            data.flag("paired")
                            ? verified(data, "MCU handshake and channel feedback received.")
                            : sent(data, "No complete reply. Check Logic pairing. No channel or control notes sent.")
                    default: response = try surface.apply(a, client: client)
                    }
                } catch let p as Problem { response = Dispatch.failure(p) } catch {
                    response = Dispatch.failure(Problem("surface_error", error.localizedDescription))
                }
                if let data = try? JSONSerialization.data(withJSONObject: response, options: .sortedKeys) {
                    try? LocalChannel.sendLine(client, data)
                }
            }
        }
    }
    static func checkAlive(_ args: Obj, _ fd: Int32) throws {
        if args.flag("cooperation"), Session.running.contains(where: { $0.isActive }) {
            throw Problem("user_in_logic", "No controller message sent while Logic is in front.")
        }
        var byte: UInt8 = 0
        let n = recv(fd, &byte, 1, MSG_PEEK | MSG_DONTWAIT)
        let left = (args.number("deadline") ?? 0) - ProcessInfo.processInfo.systemUptime
        guard n < 0, errno == EAGAIN || errno == EWOULDBLOCK, left > 0, left <= 12.1 else {
            throw Problem("cancelled", "Surface command expired or the client disconnected. No new message sent.")
        }
    }
}
