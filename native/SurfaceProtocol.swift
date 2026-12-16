import Foundation

/// MIDI 1.0 messages carried by the CoreMIDI UMP interface (group zero).
/// The decoder retains partial SysEx packets between callbacks and never
/// interprets truncated data as a complete command.
struct MCUCodec {
    private var sysex: [UInt8]?
    private var pending: [UInt32] = []
    private(set) var malformed = 0
    static let sizes = [1, 1, 1, 2, 2, 4, 1, 1, 2, 2, 2, 3, 3, 4, 4, 4]
    static func midi(_ message: [UInt8]) throws -> [UInt32] {
        guard let first = message.first else { throw Problem("mcu_packet", "Empty MIDI message.") }
        if first == 0xf0 {
            guard message.count >= 3, message.count <= 1024, message.last == 0xf7,
                message.dropFirst().dropLast().allSatisfy({ $0 < 128 })
            else { throw Problem("mcu_sysex", "Invalid system exclusive message.") }
            let body = Array(message.dropFirst().dropLast())
            var output = [UInt32]()
            for i in stride(from: 0, to: body.count, by: 6) {
                let size = min(body.count - i, 6)
                let format: UInt8 = body.count <= 6 ? 0 : (i == 0 ? 1 : (i + size == body.count ? 3 : 2))
                var p = [UInt8](repeating: 0, count: 8)
                p[0] = 0x30
                p[1] = format << 4 | UInt8(size)
                for j in 0..<size { p[j + 2] = body[i + j] }
                for index in [0, 4] {
                    let hi = UInt32(p[index]) << 24 | UInt32(p[index + 1]) << 16
                    output.append(hi | UInt32(p[index + 2]) << 8 | UInt32(p[index + 3]))
                }
            }
            return output
        }
        let count = [0xc0, 0xd0].contains(first & 0xf0) ? 2 : 3
        guard first >= 0x80, first < 0xf0, message.count == count, message.dropFirst().allSatisfy({ $0 < 128 }) else {
            throw Problem("mcu_packet", "Invalid channel voice message.")
        }
        let word: UInt32 = 0x2000_0000 | (UInt32(first) << 16) | (UInt32(message[1]) << 8)
        return [word | (count == 2 ? 0 : UInt32(message[2]))]
    }
    mutating func decode(_ words: [UInt32]) -> [[UInt8]] {
        var out = [[UInt8]]()
        for w in words {
            pending.append(w)
            let first = pending[0]
            let type = Int(first >> 28)
            guard pending.count == Self.sizes[type] else { continue }
            defer { pending.removeAll(keepingCapacity: true) }
            guard first & 0x0f00_0000 == 0 else { continue }
            let status = UInt8(truncatingIfNeeded: first >> 16)
            if type == 2 {
                var bytes = [status, UInt8(truncatingIfNeeded: first >> 8)]
                if ![0xc0, 0xd0].contains(status & 0xf0) { bytes.append(UInt8(truncatingIfNeeded: first)) }
                if status >= 0x80, status < 0xf0, bytes.dropFirst().allSatisfy({ $0 < 128 }) {
                    out.append(bytes)
                } else {
                    malformed += 1
                }
            } else if type == 3 {
                let n = Int(status & 15)
                let format = status >> 4
                let payload =
                    [UInt8(truncatingIfNeeded: first >> 8), UInt8(truncatingIfNeeded: first)]
                    + [24, 16, 8, 0].map { UInt8(truncatingIfNeeded: pending[1] >> UInt32($0)) }
                guard format <= 3, n <= 6, payload.prefix(n).allSatisfy({ $0 < 128 }) else {
                    sysex = nil
                    malformed += 1
                    continue
                }
                if format == 0 || format == 1 { sysex = [0xf0] }
                guard sysex != nil, (sysex?.count ?? 0) + n <= 1023 else {
                    sysex = nil
                    malformed += 1
                    continue
                }
                sysex?.append(contentsOf: payload.prefix(n))
                if format == 0 || format == 3, let body = sysex {
                    out.append(body + [0xf7])
                    sysex = nil
                }
            }
        }
        return out
    }
}

struct MCUState {
    static let serial = Array("LP2MC01".utf8)
    static let names: [String: UInt8] = [
        "marker": 0x54, "nudge": 0x55,
        "save": 0x50, "cycle": 0x56, "metronome": 0x59, "stop": 0x5d, "play": 0x5e, "record": 0x5f, "flip": 0x32,
        "undo": 0x51, "instrumentMode": 0x2d, "bankLeft": 0x2e, "bankRight": 0x2f, "panMode": 0x2a,
        "pluginMode": 0x2b, "eqMode": 0x2c,
    ]
    static let strips: [String: UInt8] = ["arm": 0, "solo": 8, "mute": 16, "select": 24]
    var model: UInt8 = 0x10
    var challenge: [UInt8] = []
    var queryAt = 0.0
    var responseAt = 0.0
    var last = 0.0
    var feedback = 0
    var malformed = 0
    var received = 0
    var identityError = false
    var lamps = [UInt8: UInt8]()
    var lastEdge = [UInt8: Double]()
    var unstableUntil = [UInt8: Double]()
    var faders = [Int: Int]()
    var rings = [Int: Int]()
    var levels = [Int: Int]()
    var levelAt = [Int: Double]()
    var lcd = [UInt8](repeating: 32, count: 112)
    var hasLCD = false
    var lcdGeneration: UInt64 = 0
    var digits = [Int: UInt8]()
    var revision: UInt64 = 0
    var session = UUID().uuidString
    var now: Double { ProcessInfo.processInfo.systemUptime }
    var paired: Bool { responseAt > 0 && feedback > 0 && !identityError }
    var phase: String {
        if identityError { return "serial_mismatch" }
        if paired { return "bidirectional" }
        if responseAt > 0 { return "waiting_for_feedback" }
        if feedback > 0 { return "feedback_only" }
        if queryAt > 0 { return "waiting_for_reply" }
        return "waiting_for_setup"
    }
    func syx(_ cmd: UInt8, _ bytes: [UInt8] = []) -> [UInt8] { [0xf0, 0, 0, 0x66, model, cmd] + bytes + [0xf7] }
    mutating func announce(model: UInt8 = 0x14) -> [UInt8] {
        let sent = now
        let lastRevision = revision
        self = MCUState()
        self.revision = lastRevision &+ 1
        self.model = model
        self.queryAt = sent
        self.challenge = (0..<4).map { _ in UInt8.random(in: 1...126) }
        return syx(1, Self.serial + challenge)
    }
    func lamp(_ n: UInt8) -> String? {
        guard let v = lamps[n] else { return nil }
        if (unstableUntil[n] ?? 0) > now { return "changing" }
        return v == 0 ? "off" : v == 1 ? "blink" : "on"
    }
    func label(_ channel: Int, bottom: Bool = false) -> String {
        guard (0..<8).contains(channel) else { return "" }
        let base = channel * 7 + (bottom ? 56 : 0)
        return String(decoding: lcd[base..<(base + 7)], as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    func display(_ range: ClosedRange<Int>) -> String {
        range.reversed().map { i -> String in
            guard let data = digits[i] else { return " " }
            let ch = data & 63
            return String(UnicodeScalar(ch == 0 ? 32 : ch < 32 ? ch + 64 : ch)) + ((data & 64) != 0 ? "." : "")
        }.joined().trimmingCharacters(in: .whitespaces)
    }
    var bank: String {
        "bank_"
            + hashKey(
                session, (0..<8).map { label($0) }.joined(separator: "\u{1f}"), lamp(0x32) ?? "?",
                display(10...11), String(model))
    }
    @discardableResult
    mutating func receive(_ b: [UInt8]) -> [[UInt8]] {
        guard let first = b.first else {
            malformed += 1
            return []
        }
        received += 1
        if first == 0xf0 {
            guard b.count >= 3, b.last == 0xf7, b.dropFirst().dropLast().allSatisfy({ $0 < 128 }) else {
                malformed += 1
                return []
            }
            // Universal identity requests and unrelated device probes are normal during discovery.
            guard b.count >= 7, b[1...3].elementsEqual([0, 0, 0x66]), [0x14, 0x10].contains(b[4]) else { return [] }
            let payload = Array(b.dropFirst(6).dropLast())
            switch b[5] {
            case 0 where payload.isEmpty:
                let response = announce(model: b[4])
                return [response]
            case 2:
                guard b[4] == model, queryAt > 0, now - queryAt <= 15, payload.count == 11 else {
                    malformed += 1
                    return []
                }
                guard payload.prefix(7).elementsEqual(Self.serial) else {
                    identityError = true
                    return []
                }
                identityError = false
                responseAt = now
                queryAt = 0
                return [syx(3, Self.serial)]
            case 0x13 where b[4] == model && payload == [0]:
                return [syx(0x14, Array(SurfaceService.build.utf8))]
            case 0x0f where b[4] == model && payload == [0x7f]:
                self = MCUState()
                return []
            case 0x10, 0x11:
                let base = b[5] == 0x10 ? 0 : 10
                guard b[4] == model, !payload.isEmpty, payload.count <= (base == 0 ? 10 : 2) else { return [] }
                for (i, value) in payload.enumerated() { digits[base + i] = value }
            case 0x12:
                guard b[4] == model, let pos = payload.first, payload.count > 1, Int(pos) + payload.count - 1 <= 112
                else {
                    malformed += 1
                    return []
                }
                for (i, c) in payload.dropFirst().enumerated() {
                    let j = Int(pos) + i
                    let value: UInt8 = (32...126).contains(c) ? c : 32
                    if lcd[j] != value {
                        lcdGeneration &+= 1
                        lcd[j] = value
                    }
                }
                hasLCD = true
            default: return []
            }
        } else {
            let type = first & 0xf0
            let ch = Int(first & 15)
            guard b.count == (type == 0xd0 ? 2 : 3), b.dropFirst().allSatisfy({ $0 < 128 }) else {
                malformed += 1
                return []
            }
            switch type {
            case 0x80, 0x90:
                guard ch == 0, b[1] <= 0x76 else { return [] }
                let note = b[1]
                let value: UInt8 = type == 0x80 ? 0 : b[2]
                if let old = lamps[note], old != value {
                    let t = now
                    if let changed = lastEdge[note], t - changed < 1.3 { unstableUntil[note] = t + 1.5 }
                    lastEdge[note] = t
                }
                lamps[note] = value
            case 0xe0 where ch <= 8: faders[ch] = Int(b[1]) + (Int(b[2]) << 7)
            case 0xb0 where ch == 0 || ch == 15:
                let cc = Int(b[1])
                if (0x30...0x37).contains(cc) {
                    rings[cc - 0x30] = Int(b[2])
                } else if (0x40...0x4b).contains(cc) {
                    digits[cc - 0x40] = b[2]
                } else {
                    return []
                }
            case 0xd0 where ch == 0:
                let i = Int(b[1] >> 4)
                levels[i] = Int(b[1] & 15)
                levelAt[i] = now
            default: return []
            }
        }
        last = now
        feedback += 1
        revision &+= 1
        return []
    }
    func strip(_ index: Int) -> Obj {
        let states = Self.strips.compactMapValues { lamp($0 + UInt8(index)) }
        return compact([
            "strip": index + 1, "lcd": label(index), "lower": label(index, bottom: true), "lights": states,
            "fader14": faders[index], "ringRaw": rings[index], "meterRaw": levels[index],
            "meterAgeMs": levelAt[index].map { Int(1000 * (now - $0)) },
        ])
    }
    func summary() -> Obj {
        compact([
            "phase": phase, "paired": paired, "session": session, "bank": bank,
            "device": Int(model), "received": received, "feedback": feedback, "revision": revision,
            "invalidFrames": malformed, "feedbackAgeMs": last == 0 ? nil : Int(1000 * (now - last)),
            "lcdPresent": hasLCD, "header": fullHeader, "lcdGeneration": lcdGeneration, "display": display(0...9),
            "assignment": display(10...11),
            "lights": Self.names.compactMapValues { lamp($0) }, "strips": (0..<8).map { strip($0) },
            "masterFader14": faders[8],
            "scope":
                "MCU feedback only. Display labels can be truncated and meter values may be stale. Strip numbers 1–8 are relative to this bank.",
        ])
    }
    static func emergencyReleases(_ frames: [[UInt8]]) -> [[UInt8]] {
        var notes = [UInt8]()
        for f in frames where f.count == 3 && f[0] == 0x90 && f[2] > 0 && !notes.contains(f[1]) { notes.append(f[1]) }
        return notes.reversed().map { [0x90, $0, 0] }
    }
    static func press(_ note: UInt8) -> [[UInt8]] { [[0x90, note, 127], [0x90, note, 0]] }
    static func fader(_ strip: Int, _ target: Int) throws -> [[UInt8]] {
        guard (1...8).contains(strip), (0...16383).contains(target) else {
            throw Problem("fader_range", "Use strip 1–8 and raw value 0–16383.")
        }
        let i = UInt8(strip - 1)
        return [[0x90, 104 + i, 127], [0xe0 + i, UInt8(target & 127), UInt8(target >> 7)], [0x90, 104 + i, 0]]
    }
}
