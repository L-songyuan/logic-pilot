import AppKit
import CoreAudio
import CoreMIDI
import Foundation

struct LogicEndpoint {
    let ref: MIDIEndpointRef
    let label: String
    let uid: Int32
    var key: String { "m_" + hashKey(String(uid), label, String(ref)) }
    var item: Obj { ["destination": key, "name": label] }
    static func available() -> [LogicEndpoint] {
        (0..<MIDIGetNumberOfDestinations()).compactMap { index in
            let p = MIDIGetDestination(index)
            var text: Unmanaged<CFString>?
            var uid: Int32 = 0
            var entity: MIDIEntityRef = 0
            guard MIDIObjectGetStringProperty(p, kMIDIPropertyDisplayName, &text) == noErr, let text = text,
                MIDIObjectGetIntegerProperty(p, kMIDIPropertyUniqueID, &uid) == noErr
            else { return nil }
            let name = text.takeRetainedValue() as String
            // Virtual endpoints have no parent hardware entity. Do not send to external devices.
            MIDIEndpointGetEntity(p, &entity)
            guard
                entity == 0
                    && matches(
                        name,
                        [
                            "Logic Pro 虚拟输入", "Logic Pro Virtual In", "Logic Pro Virtual Input",
                            "Logic Pro X Virtual In", "Logic Pro 虛擬輸入",
                        ])
            else { return nil }
            return LogicEndpoint(ref: p, label: name, uid: uid)
        }
    }
}

struct MidiMessage {
    let delay: Int
    let data: UInt32
    let release: Bool
    init(_ status: Int, _ channel: Int, _ a: Int, _ b: Int, at: Int = 0) throws {
        guard (1...16).contains(channel), (0...127).contains(a), (0...127).contains(b), (0...12000).contains(at)
        else { throw Problem("midi_range", "Check MIDI channel, data and timing.") }
        let st = UInt32(status | (channel - 1))
        self.data = (UInt32(2) << 28) | (st << 16) | (UInt32(a) << 8) | UInt32(b)
        self.delay = at
        self.release = status == 0x80
    }
    static func build(_ args: Obj) throws -> [MidiMessage] {
        let ch = args.int("channel", 1)
        let value = args.int("value", -10000)
        var messages = [MidiMessage]()
        switch args.str("action") {
        case "notes":
            guard let notes = args["notes"] as? [Obj], !notes.isEmpty, notes.count <= 128 else {
                throw Problem("notes_required", "Provide 1–128 notes.")
            }
            var bounds = [Int: [Range<Int>]]()
            for note in notes {
                let pitch = note.int("pitch", -1)
                let velocity = note.int("velocity", 62)
                let onset = note.int("atMs")
                let duration = note.int("durationMs", 350)
                guard duration > 0 && velocity > 0 else {
                    throw Problem("note_length", "A positive note duration and velocity are required.")
                }
                let span = onset..<(onset + duration)
                guard bounds[pitch]?.contains(where: { $0.overlaps(span) }) != true else {
                    throw Problem("note_overlap", "Do not overlap notes of the same pitch on one channel.")
                }
                bounds[pitch, default: []].append(span)
                messages.append(try MidiMessage(0x90, ch, pitch, velocity, at: onset))
                messages.append(try MidiMessage(0x80, ch, pitch, 0, at: onset + duration))
            }
        case "targetRamp":
            guard args.flag("learned"), args.int("channel", 16) == 16, let targets = args["targets"] as? [Obj],
                (1...8).contains(targets.count), Set(targets.map { $0.int("slot") }).count == targets.count,
                (20...2000).contains(args.int("durationMs"))
            else {
                throw Problem(
                    "target_ramp", "Confirm 1–8 distinct learned PilotTargets destinations and a 20–2000 ms duration."
                )
            }
            let duration = args.int("durationMs")
            let steps = min(31, duration / 5)
            for lane in targets {
                let slot = lane.int("slot")
                guard (1...8).contains(slot), let from = lane.number("from"), let to = lane.number("to"),
                    (0...1).contains(from), (0...1).contains(to)
                else {
                    throw Problem("target_ramp", "Use a learned slot 1–8 and normalized values 0–1.")
                }
                var prior = -1
                for step in 0...steps {
                    let x = Double(step) / Double(steps)
                    let fraction = args.str("shape") == "smooth" ? x * x * (3 - 2 * x) : x
                    let value = Int((127 * (from + (to - from) * fraction)).rounded())
                    if value != prior || step == steps {
                        messages.append(try MidiMessage(0xb0, 16, 101 + slot, value, at: step * duration / steps))
                        prior = value
                    }
                }
            }
        case "target":
            guard args.flag("learned"), (1...8).contains(args.int("slot")), let v = args.number("normalized"),
                (0...1).contains(v), args.int("channel", 16) == 16
            else {
                throw Problem(
                    "target_not_prepared",
                    "Requires PilotTargets.js and a learned destination on the selected instrument strip. Confirm with learned=true, slot 1–8, normalized 0–1 and channel 16."
                )
            }
            messages.append(try MidiMessage(0xb0, 16, 101 + args.int("slot"), Int((v * 127).rounded())))
        case "cc": messages.append(try MidiMessage(0xb0, ch, args.int("controller", -1), value))
        case "program": messages.append(try MidiMessage(0xc0, ch, value, 0))
        case "pressure": messages.append(try MidiMessage(0xd0, ch, value, 0))
        case "bend":
            guard (-8192...8191).contains(value) else {
                throw Problem("bad_bend", "Bend is signed from -8192 to 8191.")
            }
            let b = value + 8192
            messages.append(try MidiMessage(0xe0, ch, b & 127, (b >> 7) & 127))
        case "release":
            for number in [64, 123] { messages.append(try MidiMessage(0xb0, ch, number, 0)) }
        default: throw Problem("unknown_action", "Unknown live MIDI command.")
        }
        return messages.sorted { $0.delay == $1.delay ? ($0.release && !$1.release) : $0.delay < $1.delay }
    }
}

extension Session {
    func liveMidi(_ args: Obj) throws -> Obj {
        guard args.flag("confirm") else {
            throw Problem(
                "confirmation_required",
                "Live MIDI can produce sound, affect armed tracks and change controller states. Confirm first.")
        }
        let endpoint = LogicEndpoint.available()
        guard endpoint.count == 1, let dest = endpoint.first, dest.key == args.str("destination") else {
            throw Problem("midi_target", "Expected a single current Logic Pro virtual input. Re-list ports.")
        }
        let w = try checkProject(args)
        try checkAccess()
        let recording = try Toolbar(w).toggle("record") == true
        if recording && !args.flag("duringRecording") && args.str("action") != "release" {
            throw Problem("recording", "Explicit duringRecording=true is required to send into a recording.")
        }
        guard modalWindow == nil else { throw Problem("dialog_open", "Close the Logic dialog first.") }
        if args.str("action") != "release" {
            let arrangement = try Arrangement(w)
            let track = try arrangement.target(args)
            guard track.selected, arrangement.tracks.filter({ $0.selected }).count == 1,
                !arrangement.tracks.contains(where: { $0.ref != track.ref && $0.controls["arm"]?.number == 1 })
            else {
                throw Problem(
                    "midi_selection",
                    "Select this track only and disarm other visible tracks. MIDI is routed by Logic, not by track ID."
                )
            }
        }
        if args.str("action") == "targetRamp" {
            guard try Toolbar(w).toggle("record") == false, !args.str("expectedName").isEmpty, soleSurfaceProject(w)
            else {
                throw Problem("ramp_guard", "Verify one named target and a non-recording project.")
            }
        }
        let messages = try MidiMessage.build(args)
        var client = MIDIClientRef()
        var port = MIDIPortRef()
        let err = MIDIClientCreateWithBlock("Logic Pilot" as CFString, &client, nil)
        guard err == noErr else { throw Problem("midi_client", "Could not open CoreMIDI.", ["status": err]) }
        defer { MIDIClientDispose(client) }
        guard MIDIOutputPortCreate(client, "Logic Pilot Out" as CFString, &port) == noErr else {
            throw Problem("midi_port", "Could not create a MIDI output port.")
        }
        defer { MIDIPortDispose(port) }
        let capacity = 65536
        let raw = UnsafeMutableRawPointer.allocate(
            byteCount: capacity, alignment: MemoryLayout<MIDIEventList>.alignment)
        defer { raw.deallocate() }
        let list = raw.bindMemory(to: MIDIEventList.self, capacity: 1)
        try checkAccess()
        guard projectKey == args.str("project") else { throw Problem("stale_project", "Logic project changed.") }
        if args.str("action") == "targetRamp" {
            refresh()
            let project = try checkProject(args)
            let map = try Arrangement(project)
            guard modalWindow == nil, try Toolbar(project).toggle("record") == false, try map.target(args).selected,
                map.tracks.filter({ $0.selected }).count == 1,
                map.tracks.filter({ $0.name == args.str("expectedName") }).count == 1,
                !map.tracks.contains(where: { !$0.selected && $0.controls["arm"]?.number == 1 })
            else { throw Problem("target_changed", "Refresh the MIDI route.") }
        }
        try ControlMode.checkCooperation()
        // AX checks can take longer than the lookahead. Stamp the schedule only after they complete.
        var cursor = MIDIEventListInit(list, ._1_0)
        let base = AudioGetCurrentHostTime() + AudioConvertNanosToHostTime(15_000_000)
        for msg in messages {
            var word = msg.data
            let time = base + AudioConvertNanosToHostTime(UInt64(msg.delay) * 1_000_000)
            // At most 256 single-word messages, well below the 64 KiB capacity.
            cursor = MIDIEventListAdd(list, capacity, cursor, time, 1, &word)
        }
        Dispatch.mark("MIDISendEventList")
        let code = MIDISendEventList(port, dest.ref, list)
        guard code == noErr else {
            throw Problem("midi_send", "CoreMIDI did not accept this event list.", ["status": code])
        }
        let end = messages.last?.delay ?? 0
        ms(end + 35)
        return sent(
            [
                "sent": messages.count, "throughMs": end, "destination": dest.label,
                "channel": ["target", "targetRamp"].contains(args.str("action")) ? 16 : args.int("channel", 1),
            ],
            "CoreMIDI accepted this event list. Track addressing depends on Logic input routing. Audible or recorded output was not measured."
        )
    }
}
