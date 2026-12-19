import AVFoundation
import AppKit
import AudioToolbox
import Foundation

struct BouncePanel {
    let w: Window
    let start: Element, end: Element, ok: Element
    let options: [String: Element]
    let formats: [Element]
    init(_ window: Window) throws {
        guard window.modal, window.element.identifier != "save-panel",
            ["并轨", "bounce"].contains(where: { norm(window.title).hasPrefix($0) })
        else { throw Problem("not_bounce", "Open File → Bounce → Project or Section in Logic.") }
        let roots = window.element.children
        func adjacent(_ labels: [String]) -> Element? {
            guard
                let i = roots.firstIndex(where: { e in
                    e.role == "AXStaticText"
                        && matches(
                            e.string("AXValue").replacingOccurrences(of: "：", with: "").replacingOccurrences(
                                of: ":", with: ""), labels)
                }), roots.indices.contains(i + 1), roots[i + 1].role == "AXGroup", roots[i + 1].children.count == 4
            else { return nil }
            return roots[i + 1]
        }
        guard let a = adjacent(["开始", "Start"]), let b = adjacent(["结束", "End"]),
            let accept = roots.first(where: {
                $0.role == "AXButton" && matches($0.title, ["好", "OK", "确定", "Bounce", "并轨"])
            })
        else {
            throw Problem("bounce_layout", "Cannot confirm the bounce range fields and primary button.")
        }
        self.w = window
        start = a
        end = b
        ok = accept
        let all = window.element.all(7, limit: 300) { ["AXPopUpButton", "AXCheckBox"].contains($0.role) }
        let ids = [
            "type": "_NS:773", "bits": "_NS:812", "rate": "_NS:837", "format": "_NS:894", "dither": "_NS:746",
            "mode": "_NS:295", "normalize": "_NS:710",
            "tail": "_NS:30", "tempo": "_NS:44", "secondPass": "_NS:277", "addProject": "_NS:731",
            "addMusic": "_NS:739", "surround": "_NS:911",
        ]
        var values = [String: Element]()
        for (name, id) in ids {
            let found = all.filter { $0.identifier == id }
            if found.count == 1 { values[name] = found.first }
        }
        options = values
        formats = all.filter { $0.identifier == "enable" && $0.role == "AXCheckBox" }
    }
    func components(_ group: Element) -> [Int] { group.children.compactMap { Int($0.vd) } }
    func data() -> Obj {
        var d: Obj = [
            "window": w.key, "title": w.title, "start": components(start), "end": components(end),
            "targets": formats.map { compact(["name": $0.desc, "enabled": $0.number.map { $0 != 0 }]) },
        ]
        for (name, el) in options { d[name] = el.role == "AXCheckBox" ? el.number.map { $0 != 0 } : el.value }
        return d
    }
    func requirePCM() throws {
        let chosen = formats.filter { $0.number == 1 }
        guard formats.count >= 3, formats.allSatisfy({ $0.number != nil }), chosen.count == 1,
            matches(chosen[0].desc, ["未压缩", "Uncompressed", "PCM"]),
            ["type", "bits", "rate", "format", "mode", "normalize", "tail", "addMusic", "addProject", "surround"]
                .allSatisfy({ options[$0] != nil })
        else {
            throw Problem(
                "bounce_targets",
                "Choose only PCM / Uncompressed and display its settings. Use logic_inspect for other formats.",
                data())
        }
        guard ["addMusic", "addProject", "surround", "secondPass"].allSatisfy({ options[$0]?.number == 0 }),
            matches(options["format"]?.string("AXValue") ?? "", ["间插", "Interleaved"])
        else {
            throw Problem(
                "bounce_outputs", "Use interleaved PCM without library additions, surround, or second pass.", data())
        }
    }
    func setBoundary(_ group: Element, _ value: Int, verify: () throws -> Void) throws {
        let goal = [value, 1, 1, 1]
        let elements = group.children
        guard elements.count == 4, components(group).count == 4 else {
            throw Problem("range_unknown", "Bounce field is not bar-based.")
        }
        let deadline = ProcessInfo.processInfo.systemUptime + 5
        for (i, c) in elements.enumerated() {
            guard var current = Int(c.vd) else { throw Problem("no_time", "Time field is not readable.") }
            var steps = 0
            while current != goal[i] && steps < 4000 && ProcessInfo.processInfo.systemUptime < deadline {
                if steps % 5 == 0 { try verify() }
                guard let raw = c.number else { throw Problem("no_time", "Cannot read time field.") }
                let delta = current < goal[i] ? 65536.0 : -65536.0
                try c.set(raw + delta)
                steps += 1
                guard let x = Int(c.vd), abs(x - goal[i]) < abs(current - goal[i]) else { break }
                current = x
            }
        }
        guard components(group) == goal else {
            throw Problem(
                "range_differs", "Cannot set this boundary. Check project length and meter.",
                ["observed": components(group), "wanted": goal])
        }
    }
}

extension Session {
    func bounce(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        if action == "inspect" {
            let panel = try BouncePanel(window(args.str("window")))
            return observed(panel.data())
        }
        let project = try checkProject(args)
        try checkAccess()
        var destination: URL?
        if action == "render" {
            guard args.flag("confirm") else {
                throw Problem("confirmation_required", "Rendering requires confirm=true and a new file name.")
            }
            destination = try outputURL(args.require("path"))
            if let destination { try BounceReceipt.preflight(args, destination) }
            guard ["aif", "aiff", "wav", "caf"].contains(destination?.pathExtension.lowercased() ?? "") else {
                throw Problem("bad_output", "Choose .wav, .aif, .aiff or .caf.")
            }
        }
        guard let start = args["start"] as? Int, let end = args["end"] as? Int, start >= 1, end > start, end <= 9999
        else {
            throw Problem(
                "explicit_range",
                "Specify both start and exclusive end bar. Logic may use a stale selection by default.")
        }
        if modalWindow == nil {
            _ = try self.project(["action": "bounce", "project": project.projectRef])
            _ = waitFor(3.0, step: 95) {
                self.refresh()
                return self.front.flatMap { try? BouncePanel($0) }
            }
            ms(210)
            refresh()
        }
        guard let w = front, projectKey == args.str("project") else {
            throw Problem("bounce_missing", "Check the bounce panel and current project.")
        }
        if !args.str("window").isEmpty && w.key != args.str("window") && args.str("window") != project.key {
            throw Problem("stale_window", "Inspect the current Bounce panel.")
        }
        try assertWindow(w, allowDialog: true)
        let panel = try BouncePanel(w)
        try panel.requirePCM()
        let prior = panel.data()
        func verify() throws {
            try assertWindow(w, allowDialog: true)
            guard w.title == w.element.title, project.projectRef == args.str("project") else {
                throw Problem("bounce_changed", "The project or bounce window changed.")
            }
        }
        let chinese = w.title.contains("并轨")
        var choices = [(String, String)]()
        if let to = destination {
            let type: String
            switch to.pathExtension.lowercased() {
            case "aif", "aiff": type = "AIFF"
            case "wav": type = "WAVE"
            default: type = "CAF"
            }
            choices.append(("type", type))
        } else if !args.str("type").isEmpty {
            choices.append(("type", args.str("type")))
        }
        if !args.str("bits").isEmpty {
            let bits = args.str("bits")
            choices.append(
                ("bits", bits == "32" ? (chinese ? "32 位浮点" : "32 Bit Float") : bits + (chinese ? " 位" : " Bit")))
        }
        if !args.str("sampleRate").isEmpty { choices.append(("rate", args.str("sampleRate") + " kHz")) }
        if !args.str("normalize").isEmpty {
            let options =
                chinese
                ? ["on": "开", "off": "关", "protection": "仅过载保护"]
                : ["on": "On", "off": "Off", "protection": "Overload Protection Only"]
            guard let value = options[args.str("normalize")] else {
                throw Problem("normalization", "Choose on, off or protection.")
            }
            choices.append(("normalize", value))
        }
        if args.flag("offline") { choices.append(("mode", chinese ? "离线" : "Offline")) }
        for (key, target) in choices {
            try verify()
            guard let el = panel.options[key], el.role == "AXPopUpButton" else {
                throw Problem("option_missing", "No \(key) field.")
            }
            if norm(el.string("AXValue")) == norm(target) { continue }
            let menu = try triggerPopup(el, context: false)
            do { _ = try choose(menu, path: [target]) } catch {
                try? menu.action("AXCancel")
                throw error
            }
            ms(140)
            guard norm(el.string("AXValue")) == norm(target) else {
                throw Problem(
                    "option_unconfirmed", "Bounce option differs.",
                    ["option": key, "wanted": target, "observed": el.string("AXValue")])
            }
        }
        if let tail = args["tail"] as? Bool, let tick = panel.options["tail"], tick.number != (tail ? 1 : 0) {
            try tick.action()
            ms(100)
            guard tick.number == (tail ? 1 : 0) else { throw Problem("tail", "Unconfirmed audio tail setting.") }
        }
        if end <= (panel.components(panel.start).first ?? 1) {
            try panel.setBoundary(panel.start, start, verify: verify)
            try panel.setBoundary(panel.end, end, verify: verify)
        } else {
            try panel.setBoundary(panel.end, end, verify: verify)
            try panel.setBoundary(panel.start, start, verify: verify)
        }
        let current = try BouncePanel(w)
        try current.requirePCM()
        guard current.components(current.start) == [start, 1, 1, 1],
            current.components(current.end) == [end, 1, 1, 1],
            choices.allSatisfy({ norm(current.options[$0.0]?.string("AXValue") ?? "") == norm($0.1) })
        else {
            throw Problem("bounce_mismatch", "Settings changed during setup. No render was started.", current.data())
        }
        var d: Obj = ["before": prior, "settings": current.data()]
        if action == "prepare" { return verified(d, "Bounce panel read back. Rendering has not started.") }
        guard let to = destination else { throw Problem("destination", "Missing render path.") }
        let mode = current.options["mode"]?.string("AXValue") ?? ""
        guard
            matches(mode, ["离线", "Offline"])
                || (matches(mode, ["实时", "Realtime", "Real-time"]) && args.flag("allowSound"))
        else {
            throw Problem("realtime_mode", "Confirm real-time mode with allowSound=true or choose offline=true.")
        }
        try verify()
        try current.ok.action()
        guard
            let fileWindow = waitFor(
                3.5, step: 110,
                { () -> Window? in
                    self.refresh()
                    guard let fw = self.front, fw.element.identifier == "save-panel" else { return nil }
                    return fw
                })
        else { return sent(d, "No standard save panel yet. Check Logic before resubmitting.") }
        ms(210)
        refresh()
        let stable = try window()
        guard stable.element.identifier == "save-panel", stable.title == fileWindow.title else {
            throw Problem("save_mismatch", "No matching bounce save panel.")
        }
        var save = args
        save["action"] = "save"
        save["window"] = stable.key
        save["path"] = to.path
        let receipt = try files(save, bounceSettings: d["settings"] as? Obj)
        d.merge(receipt) { _, value in value }
        return d
    }
}

/// Per-user, resumable observations of a single save press. No AX objects,
/// audio, UI snapshots or reusable permission are stored. Polls never dispatch.
struct BounceReceipt: Codable {
    let id: UUID
    let requested: String
    let started: Double
    let deadline: Double
    let expectedFrames: Int?
    let sampleRate: Double?
    let bits: Int?
    var submission = "pending"
    var last: Stamp?
    var unchangedSince: Double?
    var phase = "accepted"
    var failure: String?

    struct Stamp: Codable, Equatable {
        let path: String
        let device: Int32
        let inode: UInt64
        let bytes: Int64
        let modified: Int, nanos: Int
        let changed: Int, changeNanos: Int

        init?(_ url: URL, since: Double) throws {
            var s = stat()
            guard lstat(url.path, &s) == 0 else {
                if errno == ENOENT { return nil }
                throw Problem("bounce_stat", "Cannot inspect destination.")
            }
            guard (s.st_mode & S_IFMT) == S_IFREG, s.st_nlink == 1, url.resolvingSymlinksInPath().path == url.path,
                Double(s.st_birthtimespec.tv_sec) + Double(s.st_birthtimespec.tv_nsec) / 1e9 >= since - 0.001
            else { throw Problem("bounce_entry", "Expected a fresh regular file at the original destination.") }
            path = url.path
            device = s.st_dev
            inode = s.st_ino
            bytes = s.st_size
            modified = s.st_mtimespec.tv_sec
            nanos = s.st_mtimespec.tv_nsec
            changed = s.st_ctimespec.tv_sec
            changeNanos = s.st_ctimespec.tv_nsec
        }

        // Count open descriptors (including readers) conservatively. An unchanged
        // preallocated file may still be in the middle of a long real-time pass.
        var closed: Bool {
            var pid: Int32 = 0
            return proc_listpidspath(
                UInt32(PROC_ALL_PIDS), 0, path, UInt32(PROC_LISTPIDSPATH_EXCLUDE_EVTONLY),
                &pid, Int32(MemoryLayout<Int32>.size)) == 0
        }
    }

    static func store(_ override: URL?) throws -> URL {
        let root =
            try override
            ?? fm.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("local.logicpilot/bounces", isDirectory: true)
        try fm.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        var st = stat()
        guard lstat(root.path, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR, st.st_uid == getuid(),
            st.st_mode & 0o077 == 0
        else { throw Problem("bounce_cache", "A private local bounce cache is required.") }
        return root
    }

    private static func index(_ root: URL, _ url: URL) -> URL {
        let canonical = outputVariants(url)[0].path.precomposedStringWithCanonicalMapping.lowercased()
        return root.appendingPathComponent(hashKey(canonical) + ".active")
    }

    private static func load(_ root: URL, _ id: UUID) throws -> BounceReceipt {
        let file = root.appendingPathComponent(id.uuidString + ".json")
        guard let bytes = try? Data(contentsOf: file), let job = try? JSONDecoder().decode(Self.self, from: bytes),
            job.id == id
        else { throw Problem("bounce_missing", "No matching local receipt. Inspect before any new submission.") }
        return job
    }

    private func save(_ root: URL) throws {
        try JSONEncoder().encode(self).write(
            to: root.appendingPathComponent(id.uuidString + ".json"), options: .atomic)
    }

    static func preflight(_ args: Obj, _ url: URL, cache: URL? = nil) throws {
        guard audioSuffixes.contains(url.pathExtension.lowercased()) else {
            if args["expectedFrames"] != nil || args["deadlineSeconds"] != nil {
                throw Problem("bounce_output", "Tracking requires an audio output.")
            }
            return
        }
        for (field, range) in [("expectedFrames", 1...9_007_199_254_740_991), ("deadlineSeconds", 10...86400)] {
            if let raw = args[field] {
                guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                    let value = raw as? Int, range.contains(value)
                else { throw Problem("bounce_range", "Invalid " + field) }
            }
        }
        let root = try store(cache)
        let key = index(root, url)
        if fm.fileExists(atPath: key.path) {
            guard let id = UUID(uuidString: try String(contentsOf: key, encoding: .utf8)) else {
                throw Problem("bounce_cache", "Recheck the previous observation before saving.")
            }
            let old = try load(root, id)
            if old.deadline > Date().timeIntervalSince1970 && old.phase != "completed" {
                throw Problem(
                    "bounce_pending", "A save was already requested here. Poll it instead of resubmitting.",
                    ["bounceId": old.id.uuidString, "retryWithoutInspection": false])
            }
        }
    }

    // Called inside the normal native ExclusiveAccess lock. A durable ID must
    // exist before the parent permits the only potentially blocking press.
    static func submit(_ args: Obj, _ url: URL, settings: Obj?, cache: URL? = nil, press: () throws -> Void) throws
        -> Obj
    {
        try preflight(args, url, cache: cache)
        let root = try store(cache)
        let id = UUID(uuidString: args.str("_bounceId")) ?? UUID()
        let now = Date().timeIntervalSince1970
        let rate = decimal(settings?["rate"]).map { ($0 * 1000).rounded() }
        let depth = decimal(settings?["bits"]).flatMap { Int(exactly: $0) }
        if settings != nil && (rate == nil || depth == nil) {
            throw Problem("bounce_format", "Cannot read the actual rate or bit depth.")
        }
        var job = BounceReceipt(
            id: id, requested: url.path, started: now,
            deadline: now + Double(args.int("deadlineSeconds", 3600)),
            expectedFrames: args["expectedFrames"] as? Int, sampleRate: rate, bits: depth)
        try job.save(root)
        try id.uuidString.write(to: index(root, url), atomically: true, encoding: .utf8)
        do {
            if args["_bounceId"] != nil {
                let pipe = FileHandle(fileDescriptor: 3, closeOnDealloc: false)
                try pipe.write(contentsOf: Data([66]))
                guard try pipe.read(upToCount: 1) == Data([89]) else {
                    throw Problem("cancelled", "Save cancelled before dispatch.")
                }
            }
            try press()
            job.submission = "sent"
        } catch let p as Problem where p.code == "ax_action" {
            job.submission = "uncertain"
        } catch {
            job.phase = "failed"
            job.failure = "bounce_not_sent"
            try job.save(root)
            throw error
        }
        do { try job.save(root) } catch {
            return result(
                "uncertain", job.summary(), "Receipt update failed. Check the destination. Do not resubmit.")
        }
        return result(
            job.submission == "sent" ? "unverified" : "uncertain", job.summary(),
            "Poll logic_bounce status with bounceId. Save is not proof of completion. Do not resubmit.")
    }

    private func summary() -> Obj {
        compact([
            "bounceId": id.uuidString, "phase": phase, "submission": submission,
            "startedAtMs": Int64(started * 1000),
            "path": last?.path ?? requested, "requested": requested, "fileBytes": last?.bytes,
            "deadline": ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: deadline)),
            "expectedFrames": expectedFrames, "retryWithoutInspection": false, "code": failure,
        ])
    }

    static func status(_ args: Obj, cache: URL? = nil, now: () -> Double = { Date().timeIntervalSince1970 }) throws
        -> Obj
    {
        guard let id = UUID(uuidString: try args.require("bounceId")) else {
            throw Problem("bounce_id", "Use the bounceId returned by save or render.")
        }
        let root = try store(cache)
        let lock = open(
            root.appendingPathComponent("status.lock").path, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard lock >= 0 else { throw Problem("bounce_cache", "Cannot access receipt lock.") }
        defer { close(lock) }
        guard flock(lock, LOCK_EX | LOCK_NB) == 0 else {
            throw Problem("busy", "Another receipt check is active. Poll again.")
        }
        var job = try load(root, id)
        if job.submission == "pending" && job.failure == nil && now() < job.deadline {
            return result("uncertain", job.summary(), "No dispatch acknowledgment. Inspect before any new action.")
        }
        let result = job.poll(now)
        try job.save(root)
        return result
    }

    private func output() throws -> Stamp? {
        var files = [Stamp]()
        for url in outputVariants(URL(fileURLWithPath: requested)) {
            if let file = try Stamp(url, since: started),
                !files.contains(where: { $0.device == file.device && $0.inode == file.inode })
            {
                files.append(file)
            }
        }
        guard files.count <= 1 else { throw Problem("bounce_ambiguous", "Multiple matching files.") }
        return files.first
    }

    private mutating func reject(_ code: String, _ audio: Obj? = nil) -> Obj {
        failure = code
        phase = code == "bounce_expired" ? "expired" : "failed"
        var d = summary()
        d["audio"] = audio
        return result("uncertain", d, "Output could not be verified. Inspect Logic and the file. Do not resubmit.")
    }

    private mutating func poll(_ now: () -> Double) -> Obj {
        if let failure { return reject(failure) }
        let complete = phase == "completed"
        if !complete && now() >= deadline { return reject("bounce_expired") }
        do {
            let current = try output()
            if complete && current != last { return reject("bounce_changed") }
            guard let file = current else {
                if last != nil { return reject("bounce_removed") }
                return sent(summary(), "Waiting for the new file. Poll again.")
            }
            if let prior = last, prior.device != file.device || prior.inode != file.inode {
                return reject("bounce_replaced")
            }
            let unchanged = last == file
            last = file
            if !complete {
                let stable = phase == "stable"
                phase = "rendering"
                if !unchanged { unchangedSince = nil }
                guard file.closed && file.bytes > 0 else {
                    unchangedSince = nil
                    return sent(summary(), "File is open or empty. Poll again.")
                }
                if unchangedSince == nil { unchangedSince = now() }
                guard now() - (unchangedSince ?? now()) >= 2 else {
                    return sent(summary(), "Waiting for at least two seconds of unchanged file observations.")
                }
                phase = "stable"
                if !stable {
                    return sent(summary(), "File stable and closed. Poll once more for audio verification.")
                }
            }
            let audio = try autoreleasepool { try Self.inspect(file) }
            guard try output() == file, file.closed else {
                if complete { return result("uncertain", summary(), "File in use. Check again.") }
                unchangedSince = nil
                phase = "rendering"
                return sent(summary(), "File reopened or changed during verification. Poll again.")
            }
            if !complete && now() >= deadline { return reject("bounce_expired") }
            if let expectedFrames, expectedFrames != audio.int("frames") { return reject("bounce_frames", audio) }
            if (bits != nil && bits != audio.int("bits"))
                || (sampleRate != nil && sampleRate != audio.number("sampleRate"))
                || (bits == 32 && !audio.flag("float"))
            {
                return reject("bounce_format", audio)
            }
            phase = "completed"
            var data = summary()
            data["audio"] = audio
            data["stable"] = true
            data["expectedFramesChecked"] = expectedFrames != nil
            return verified(
                data,
                "Stable closed audio file, actual format and final decoded frames verified. This does not certify musical content."
            )
        } catch let problem as Problem {
            return reject(problem.code)
        } catch {
            return reject("bounce_decode")
        }
    }

    private static func inspect(_ file: Stamp) throws -> Obj {
        let url = URL(fileURLWithPath: file.path)
        var handle: AudioFileID?
        guard AudioFileOpenURL(url as CFURL, .readPermission, 0, &handle) == noErr, let handle else {
            throw Problem("bounce_decode", "Unreadable audio file.")
        }
        defer { AudioFileClose(handle) }
        var container: AudioFileTypeID = 0
        var size = UInt32(MemoryLayout.size(ofValue: container))
        guard AudioFileGetProperty(handle, kAudioFilePropertyFileFormat, &size, &container) == noErr else {
            throw Problem("bounce_format", "Unknown container.")
        }
        let reader = try AVAudioFile(forReading: url, commonFormat: .pcmFormatFloat32, interleaved: false)
        let format = reader.fileFormat.streamDescription.pointee
        let ext = url.pathExtension.lowercased()
        let ids: [AudioFileTypeID: [String]] = [
            kAudioFileWAVEType: ["wav", "wave", "bwf"], kAudioFileAIFFType: ["aif", "aiff"],
            kAudioFileAIFCType: ["aif", "aiff", "aifc"], kAudioFileCAFType: ["caf"],
            kAudioFileM4AType: ["m4a", "alac"], kAudioFileMPEG4Type: ["mp4", "m4a", "alac"],
            kAudioFileMP3Type: ["mp3"], kAudioFileFLACType: ["flac"], kAudioFileAAC_ADTSType: ["aac"],
        ]
        let pcm = format.mFormatID == kAudioFormatLinearPCM
        guard ids[container]?.contains(ext) == true,
            !["wav", "wave", "bwf", "aiff", "aif", "caf"].contains(ext) || pcm,
            ext != "alac" || format.mFormatID == kAudioFormatAppleLossless,
            reader.length > 0, (1...32).contains(format.mChannelsPerFrame),
            (8000...384000).contains(format.mSampleRate)
        else { throw Problem("bounce_format", "Container or encoding differs from requested file.") }
        // Some decoders clamp the reported frame count to EOF even when a
        // truncated RIFF/FORM still advertises a larger payload.
        if [kAudioFileWAVEType, kAudioFileAIFFType, kAudioFileAIFCType].contains(container) {
            let input = try FileHandle(forReadingFrom: url)
            defer { try? input.close() }
            guard let head = try input.read(upToCount: 12), head.count == 12 else {
                throw Problem("bounce_short", "Missing file header.")
            }
            let encoded = head.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: 4, as: UInt32.self) }
            let limit = container == kAudioFileWAVEType ? UInt32(littleEndian: encoded) : UInt32(bigEndian: encoded)
            guard limit > 4, Int64(limit) + 8 <= file.bytes else {
                throw Problem("bounce_short", "Container size exceeds the file.")
            }
        }
        if pcm {
            var offset: Int64 = 0
            var length: Int64 = 0
            var size = UInt32(MemoryLayout<Int64>.size)
            let stride = Int64(format.mBytesPerFrame)
            guard AudioFileGetProperty(handle, kAudioFilePropertyDataOffset, &size, &offset) == noErr,
                AudioFileGetProperty(handle, kAudioFilePropertyAudioDataByteCount, &size, &length) == noErr,
                offset >= 0, length > 0, offset <= file.bytes, length <= file.bytes - offset,
                stride > 0, length % stride == 0, length / stride == reader.length
            else { throw Problem("bounce_short", "PCM data bounds or frame count differ.") }
        }
        let n = AVAudioFrameCount(min(reader.length, 4096))
        guard let buffer = AVAudioPCMBuffer(pcmFormat: reader.processingFormat, frameCapacity: n) else {
            throw Problem("bounce_decode", "Unable to allocate a tail buffer.")
        }
        reader.framePosition = reader.length - Int64(n)
        try reader.read(into: buffer, frameCount: n)
        guard buffer.frameLength == n else { throw Problem("bounce_short", "Missing audio frames.") }
        func fourCC(_ code: UInt32) -> String {
            String(decoding: withUnsafeBytes(of: code.bigEndian, Array.init), as: UTF8.self)
        }
        return [
            "path": file.path, "fileBytes": file.bytes, "frames": reader.length,
            "sampleRate": format.mSampleRate, "channels": format.mChannelsPerFrame,
            "duration": Double(reader.length) / format.mSampleRate, "bits": format.mBitsPerChannel,
            "float": format.mFormatFlags & kAudioFormatFlagIsFloat != 0,
            "container": fourCC(container), "encoding": fourCC(format.mFormatID), "formatID": format.mFormatID,
        ]
    }
}
