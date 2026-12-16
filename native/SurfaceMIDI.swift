import CoreMIDI
import Foundation

/// Translate a CoreMIDI event list on its receive callback. Each packet is variable
/// length. Take an owned copy before hopping to the control queue.
func surfaceWords(_ data: UnsafePointer<MIDIEventList>) -> [UInt32] {
    let packetOffset = MemoryLayout<MIDIEventList>.offset(of: \.packet)!
    let wordOffset = MemoryLayout<MIDIEventPacket>.offset(of: \.words)!
    var packet = UnsafeRawPointer(data).advanced(by: packetOffset)
    var words = [UInt32]()
    for _ in 0..<min(Int(data.pointee.numPackets), 4096) {
        let p = packet.assumingMemoryBound(to: MIDIEventPacket.self)
        let count = Int(p.pointee.wordCount)
        guard count > 0, count <= 4096, words.count + count < 32768 else { return [] }
        let ptr = packet.advanced(by: wordOffset).assumingMemoryBound(to: UInt32.self)
        words.append(contentsOf: UnsafeBufferPointer(start: ptr, count: count))
        packet = UnsafeRawPointer(MIDIEventPacketNext(p))
    }
    return words
}
func surfaceSend(_ bytes: [UInt8], source: MIDIEndpointRef = 0, port: MIDIPortRef = 0, to: MIDIEndpointRef = 0) throws
{
    let words = try MCUCodec.midi(bytes)
    let capacity = 8192
    let buf = UnsafeMutableRawPointer.allocate(byteCount: capacity, alignment: MemoryLayout<MIDIEventList>.alignment)
    defer { buf.deallocate() }
    let list = buf.bindMemory(to: MIDIEventList.self, capacity: 1)
    let cursor = MIDIEventListInit(list, ._1_0)
    _ = words.withUnsafeBufferPointer { w in MIDIEventListAdd(list, capacity, cursor, 0, w.count, w.baseAddress!) }
    let rc = source != 0 ? MIDIReceivedEventList(source, list) : MIDISendEventList(port, to, list)
    guard rc == noErr else { throw Problem("mcu_io", "CoreMIDI refused a surface packet.", ["osStatus": rc]) }
}

final class SurfaceMIDI {
    static let toLogic = "Logic Pilot MCU In"
    static let fromLogic = "Logic Pilot MCU Out"
    static let sourceID: Int32 = 0x4c50_4d49
    static let destinationID: Int32 = 0x4c50_4d4f
    private(set) var source: MIDIEndpointRef = 0, destination: MIDIEndpointRef = 0
    private var client = MIDIClientRef()
    private var control = MCUState(), codec = MCUCodec()
    private let queue = DispatchQueue(label: "local.logicpilot.mcu.feedback", qos: .userInitiated)
    private let inFlight = DispatchSemaphore(value: 512)
    private var sentCount = 0, ioErrors = 0
    private var gateTime = 0.0
    var info: Obj {
        queue.sync {
            var v = control.summary()
            v["sentPackets"] = sentCount
            v["ioErrors"] = ioErrors
            v["decodeErrors"] = codec.malformed
            v["inputPort"] = Self.toLogic
            v["outputPort"] = Self.fromLogic
            v["sourceUID"] = Self.sourceID
            v["destinationUID"] = Self.destinationID
            v["active"] = true
            return v
        }
    }
    func start() throws {
        let rc = MIDIClientCreateWithBlock("Logic Pilot Surface" as CFString, &client, nil)
        guard rc == noErr else { throw Problem("midi_client", "Could not open CoreMIDI.", ["osStatus": rc]) }
        // Never take over another endpoint with the same UID, or route to an IAC bus.
        for id in [Self.sourceID, Self.destinationID] {
            var obj = MIDIObjectRef()
            var type = MIDIObjectType.other
            if MIDIObjectFindByUniqueID(id, &obj, &type) == noErr {
                throw Problem("port_collision", "MCU UID is in use. No existing port changed.")
            }
        }
        let input = MIDIDestinationCreateWithProtocol(client, Self.fromLogic as CFString, ._1_0, &destination) {
            [weak self] list, _ in
            guard let self = self, self.inFlight.wait(timeout: .now()) == .success else { return }
            let w = surfaceWords(list)
            self.queue.async {
                defer { self.inFlight.signal() }
                guard self.source != 0 else { return }
                for msg in self.codec.decode(w) {
                    // Some hosts repeatedly enumerate devices. Throttle replies to queries.
                    if msg.count == 7, msg[0] == 0xf0, msg[5] == 0, self.control.now - self.gateTime < 0.25 {
                        continue
                    }
                    for reply in self.control.receive(msg) {
                        do { try self.emit(reply) } catch { self.ioErrors += 1 }
                        self.gateTime = self.control.now
                    }
                }
            }
        }
        guard input == noErr, MIDISourceCreateWithProtocol(client, Self.toLogic as CFString, ._1_0, &source) == noErr
        else {
            throw Problem("port_create", "CoreMIDI endpoint creation failed.")
        }
        for (ep, name, id) in [
            (source, Self.toLogic, Self.sourceID), (destination, Self.fromLogic, Self.destinationID),
        ] {
            guard MIDIObjectSetIntegerProperty(ep, kMIDIPropertyUniqueID, id) == noErr else {
                throw Problem("port_identity", "Cannot set persistent MIDI endpoint identity.")
            }
            _ = MIDIObjectSetStringProperty(ep, kMIDIPropertyDisplayName, name as CFString)
            _ = MIDIObjectSetStringProperty(ep, kMIDIPropertyManufacturer, "Logic Pilot" as CFString)
        }
    }
    func shutdown() {
        queue.sync {
            if self.source != 0 {
                MIDIEndpointDispose(self.source)
                self.source = 0
            }
            if self.destination != 0 {
                MIDIEndpointDispose(self.destination)
                self.destination = 0
            }
        }
        if client != 0 {
            MIDIClientDispose(client)
            client = 0
        }
    }
    private func emit(_ frame: [UInt8]) throws {
        guard source != 0 else { throw Problem("port_closed", "No MCU port.") }
        try surfaceSend(frame, source: source)
        sentCount += 1
    }
    func announce() throws {
        try queue.sync {
            guard control.now - gateTime >= 0.30 else {
                throw Problem("sync_busy", "A handshake is in progress. Inspect feedback first.")
            }
            let packet = control.announce(model: control.model)
            gateTime = control.now
            try emit(packet)
        }
    }
    /// The session and bank are rechecked on the same queue that processes
    /// feedback. A different strip identity cannot be silently substituted.
    func perform(_ args: Obj, expected: [[UInt8]]) throws {
        try queue.sync {
            let before = control
            let frames = try before.validatedFrames(args)
            guard !frames.isEmpty, frames == expected else {
                throw Problem("surface_changed", "Control state changed before dispatch. Inspect again.")
            }
            Dispatch.mark("MCU " + args.str("action"))
            for (index, frame) in frames.enumerated() {
                do { try emit(frame) } catch {
                    // Release each possible held control, including the modifier
                    // in Shift+Undo, even when the failure was on a release.
                    for release in MCUState.emergencyReleases(Array(frames.prefix(index + 1))) { try? emit(release) }
                    throw error
                }
                if index + 1 < frames.count { usleep(8_000) }
            }
        }
    }
    var snapshot: MCUState { queue.sync { control } }
}

extension MCUState {
    func validatedFrames(_ args: Obj) throws -> [[UInt8]] {
        guard paired else {
            throw Problem("surface_unpaired", "No validated MCU handshake and feedback. Pair the two ports in Logic.")
        }
        guard last > 0, (now - last) * 1000 < Double(SurfaceComparison.lifetimeMs) else {
            throw Problem("surface_stale", "Feedback is stale. Use sync, then read the current session and bank.")
        }
        guard args.str("session") == session else {
            throw Problem("surface_session", "Refresh the current surface session.")
        }
        guard args.flag("confirm") else {
            throw Problem("confirmation_required", "An MCU write requires explicit intent.")
        }
        let action = args.str("action")
        switch action {
        case "previousMarker", "nextMarker", "createMarker": return try markerKeys(args)
        case "instrumentPage", "pageStep", "endPage": return try pageFrames(args)
        case "panStep", "instrumentStep": return try rotation(args)
        case "undo", "redo":
            guard !args.str("ticket").isEmpty, !args.str("expectedTitle").isEmpty else {
                throw Problem("history_ticket", "History must be inspected first.")
            }
            if action == "undo" { return Self.press(0x51) }
            return [[0x90, 0x46, 127]] + Self.press(0x51) + [[0x90, 0x46, 0]]
        case "save", "stop", "play", "cycle", "metronome":
            guard let n = Self.names[action] else { throw Problem("mcu_control", "Missing transport control.") }
            if action == "play" && !args.flag("allowSound") {
                throw Problem("sound_permission", "Playback requires allowSound=true.")
            }
            if ["cycle", "metronome"].contains(action) {
                guard let v = lamp(n), ["on", "off"].contains(v), let desired = args["enabled"] as? Bool else {
                    throw Problem("mcu_unknown", "No stable LED or requested state.")
                }
                if (v == "on") == desired { return [] }
            }
            return Self.press(n)
        case "bank":
            guard args.str("bank") == bank, hasLCD, ["left", "right"].contains(args.str("direction")) else {
                throw Problem("bank_changed", "Read the current bank and choose left or right.")
            }
            return Self.press(args.str("direction") == "left" ? 46 : 47)
        case "mute", "solo", "select", "fader":
            let index = args.int("strip") - 1
            guard (0..<8).contains(index), hasLCD, args.str("bank") == bank, !label(index).isEmpty,
                label(index) == args.str("expectedLabel"), (0..<8).filter({ label($0) == label(index) }).count == 1
            else {
                throw Problem(
                    "strip_ambiguous", "Supply a unique current label, bank token and relative hardware strip 1–8.")
            }
            if action == "fader" {
                guard lamp(0x32) == "off", let raw = faders[index], raw == args.int("expectedRaw", -1) else {
                    throw Problem(
                        "fader_guard", "Unknown Flip mode or changed fader position. Read the console again.")
                }
                return try Self.fader(index + 1, args.int("raw", -1))
            }
            guard let code = Self.strips[action] else { throw Problem("mcu_control", "No such channel switch.") }
            let key = code + UInt8(index)
            guard let led = lamp(key), ["on", "off"].contains(led) else {
                throw Problem("mcu_unknown", "Missing or blinking switch feedback.")
            }
            if action == "mute" && (0..<8).contains(where: { lamp(8 + UInt8($0)) != "off" }) {
                throw Problem(
                    "solo_active",
                    "Mute lamps can pulse while solo is active. Inspect solo and the track headers first.")
            }
            if action != "select" && !(args["enabled"] is Bool) {
                throw Problem("missing_switch", "Specify enabled.")
            }
            if (led == "on") == ((action == "select") || args.flag("enabled")) { return [] }
            return Self.press(key)
        default: throw Problem("mcu_control", "Command outside the fixed MCU command set.")
        }
    }
}
