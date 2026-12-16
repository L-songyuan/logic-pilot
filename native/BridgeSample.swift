import Foundation

/// No device input, no background history and no playback request. The only
/// source is the next contiguous output of a specifically identified AU.
enum BridgeSample {
    static func run(_ a: Obj) throws -> Obj {
        let id = try a.require("instance")
        guard id.hasPrefix("au-") else { throw Problem("sample_instance", "Use the exact Pilot Bridge instance.") }
        let before = try PilotUnits.read(id)
        let params = before["parameters"] as? Obj
        let render = before["render"] as? Obj
        let tag = params?.int("tag") ?? 0
        let pid = before.int("pid")
        let rate = render?.int("rate") ?? 0
        let channels = render?.int("channels") ?? 0
        var blockers = [String]()
        if before.int("sampleAPI") != 1 { blockers.append("older_instance") }
        if before.flag("sampling") { blockers.append("busy") }
        if !(1...999).contains(tag) { blockers.append("assign_nonzero_id") }
        if !before.flag("freshRender") || (before.number("ageMs") ?? 1e4) > 300 { blockers.append("no_recent_block") }
        if render?.int("playing", -1) != 1 || render?.int("recording", -1) != 0 {
            blockers.append("need_known_playback_without_recording")
        }
        if render?.number("timelineFrame") == nil { blockers.append("no_sample_clock") }
        if !(8000...192000).contains(rate) || !(1...2).contains(channels) { blockers.append("unsupported_format") }
        let meta: Obj = [
            "instance": id, "pid": pid, "tag": tag, "sampleRate": rate, "channels": channels,
            "ready": blockers.isEmpty, "blockers": blockers, "sampling": before.flag("sampling"),
        ]
        if a.str("action") == "status" { return observed(meta) }
        guard a.str("action") == "sample", a.flag("allowCapture"), a.flag("confirm"), a.int("expectedTag") == tag,
            pid > 0, a.int("expectedPID") == pid, (400...12000).contains(a.int("durationMs"))
        else {
            throw Problem(
                "sample_consent",
                "Explicitly confirm the host PID, nonzero Bridge ID, duration and permission to return this audio to the client."
            )
        }
        guard blockers.isEmpty else {
            throw Problem("sample_unavailable", "No eligible playback. Do not start or retry automatically.", meta)
        }
        let duration = a.int("durationMs")
        let n = (rate * duration + 500) / 1000
        guard n <= 1_152_000 else { throw Problem("sample_duration", "Shorten this excerpt at high sample rates.") }
        let key = UUID().uuidString.lowercased()
        func request(_ op: String, _ extra: String = "", begin: Bool = false) throws -> Obj {
            let line = "\(op) \(id) \(tag) \(key)\(extra)"
            return try LocalChannel.request(id, line: Data(line.utf8), timeoutMs: 600, write: begin)
        }
        let arm = try request("EXCERPT", " \(duration) ALLOW", begin: true)
        guard arm.flag("armed") else {
            throw Problem("sample_unavailable", "Playback or the instance changed before starting.")
        }
        var cleared = false
        defer { if !cleared { _ = try? request("DISCARD") } }
        var frames = 0
        var clock: Double?
        var beat: Double?
        var audio = StudioPCM(rate: rate, left: [], right: [])
        audio.left.reserveCapacity(n)
        if channels == 2 { audio.right.reserveCapacity(n) }
        let deadline = ProcessInfo.processInfo.systemUptime + Double(duration) / 1000 + 2.4
        while frames < n {
            guard ProcessInfo.processInfo.systemUptime < deadline else {
                throw Problem("sample_timeout", "The host did not deliver a complete sample.")
            }
            let chunk = try request("FETCH", " \(frames)")
            guard chunk.str("status") == "observed" else {
                throw Problem(
                    "sample_interrupted", "The host stopped, jumped, recorded or changed. Partial audio discarded.")
            }
            guard chunk.flag("ready") else {
                ms(60)
                continue
            }
            let count = chunk.int("count")
            guard (1...4096).contains(count), chunk.int("offset", -1) == frames, chunk.int("total") == n,
                count <= n - frames, chunk.int("channels") == channels, chunk.int("rate") == rate,
                let first = chunk.number("firstFrame"), first.isFinite, clock == nil || clock == first,
                let pcm = Data(base64Encoded: chunk.str("pcm")), pcm.count == count * channels * 4
            else { throw Problem("sample_chunk", "Invalid audio block.") }
            clock = first
            beat = chunk.number("firstBeat")
            try pcm.withUnsafeBytes { (buffer: UnsafeRawBufferPointer) in
                for j in 0..<count {
                    let offset = j * channels * 4
                    let l = buffer.loadUnaligned(fromByteOffset: offset, as: Float.self)
                    let r = channels == 2 ? buffer.loadUnaligned(fromByteOffset: offset + 4, as: Float.self) : l
                    guard l.isFinite, r.isFinite, abs(l) <= 128, abs(r) <= 128 else {
                        throw Problem("sample_levels", "Unexpected sample values.")
                    }
                    audio.left.append(l)
                    if channels == 2 { audio.right.append(r) }
                }
            }
            frames += count
        }
        let discarded = try request("DISCARD")
        guard discarded.str("status") == "verified" else {
            throw Problem("sample_discard", "Could not confirm buffer release.")
        }
        cleared = true
        let check = try PilotUnits.read(id)
        guard check.int("pid") == pid, (check["parameters"] as? Obj)?.int("tag") == tag else {
            throw Problem("sample_changed", "Host or ID changed before delivery.")
        }
        let source = try StudioMeasurement(audio)
        let gain = min(0, -1 - studioDb(source.truePeak))
        let (data, output) = try audio.audition(gainDb: gain)
        return verified(
            compact([
                "instance": id, "pid": pid, "tag": tag, "sampleRate": rate, "channels": channels,
                "frames": n, "seconds": audio.duration, "firstHostFrame": clock, "firstHostBeat": beat,
                "source": source.item,
                "preview": output.item, "gainDb": studioRound(gain), "sha256": studioDigest(data),
                "bufferReleased": true,
                "scope":
                    "This Pilot Bridge output only. It may include other routed audio. No device, transport, project or file operation.",
                "_audio": data.base64EncodedString(),
            ]),
            "The selected instance supplied a continuous excerpt while playing and not recording. The preview was measured after PCM16 conversion."
        )
    }
}
