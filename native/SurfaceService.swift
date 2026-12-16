import AppKit
import Darwin
import Foundation

/// A single optional process owns the two virtual MIDI endpoints across MCP clients.
/// It has no app UI, login item, network listener or periodic MIDI transmission.
enum SurfaceService {
    static let endpoint = "surface"
    static let build = "2.0.0"
    static func request(_ a: Obj, write: Bool = false) throws -> Obj {
        var args = a
        args["protocolVersion"] = 2
        args["deadline"] = ProcessInfo.processInfo.systemUptime + 12
        let payload = try JSONSerialization.data(withJSONObject: args)
        let reply = try LocalChannel.request(endpoint, line: payload, timeoutMs: 22500, write: write)
        if ["status", "sync"].contains(a.str("action")), reply["paired"] != nil {
            return SurfaceComparison.freshness(reply)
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
        if action == "mute" {
            let before = try handle(["action": "status"])
            let strips = before["strips"] as? [Obj] ?? []
            guard strips.count == 8, strips.allSatisfy({ ($0["lights"] as? Obj)?.str("solo") == "off" }) else {
                throw Problem("solo_active", "Check solo on each strip before using hardware mute.")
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
                        state["pid"] = getpid()
                        response = observed(state)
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
        var byte: UInt8 = 0
        let n = recv(fd, &byte, 1, MSG_PEEK | MSG_DONTWAIT)
        let left = (args.number("deadline") ?? 0) - ProcessInfo.processInfo.systemUptime
        guard n < 0, errno == EAGAIN || errno == EWOULDBLOCK, left > 0, left <= 12.1 else {
            throw Problem("cancelled", "Surface command expired or the client disconnected. No new message sent.")
        }
    }
}
