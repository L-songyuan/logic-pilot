import CoreMIDI
import Foundation

private struct Failure: Error, CustomStringConvertible { let description: String }
private var checks = 0
private func check(_ valid: Bool, _ description: String) throws {
    if !valid { throw Failure(description: description) }
    checks += 1
}
private func refuses(_ expected: String, _ body: () throws -> Void) throws {
    do {
        try body()
        throw Failure(description: "expected " + expected)
    } catch let e as Problem { try check(e.code == expected, "unexpected \(e.code), wanted \(expected)") }
}
private func testProtocol() throws {
    var state = MCUState()
    try refuses("surface_unpaired") { _ = try state.validatedFrames(["action": "save", "confirm": true]) }
    let query = state.receive(state.syx(0))[0]
    try check(query.count == 18 && query[5] == 1, "Connection query")
    let wrongReply = state.syx(2, Array("WRONG00".utf8) + [1, 2, 3, 4])
    try check(state.receive(wrongReply).isEmpty && !state.paired, "Unrelated serial rejected")
    _ = state.announce()
    let confirm = state.receive(state.syx(2, MCUState.serial + [1, 2, 3, 4]))
    try check(confirm == [state.syx(3, MCUState.serial)] && !state.paired, "Feedback still required")
    state.receive([0x90, 16, 127])
    state.receive([0x90, 9, 1])
    state.receive([0xe3, 8, 62])
    state.receive([0xb0, 0x31, 59])
    state.receive([0xd0, 0x2c])
    state.receive([0xb0, 0x40, 0x31])
    state.receive([0xbf, 0x41, 0x32])
    try check(state.paired && state.lamp(16) == "on" && state.lamp(9) == "blink", "Live feedback readiness")
    try check(state.faders[3] == 7944 && state.rings[1] == 59 && state.levels[2] == 12, "Fader/ring/meter readback")
    try check(state.display(0...9) == "21", "Timecode direction")
    state.receive(state.syx(0x12, [0] + Array("Piano  Bell   ".utf8)))
    state.receive(state.syx(0x12, [56] + Array(" -3.0  ".utf8)))
    let old = state.bank
    var a: Obj = [
        "session": state.session, "bank": old, "strip": 1, "expectedLabel": "Piano", "action": "mute",
        "enabled": false, "confirm": true,
    ]
    try refuses("solo_active") { _ = try state.validatedFrames(a) }
    for note in 8...15 { state.receive([0x90, UInt8(note), 0]) }
    try check(try state.validatedFrames(a) == [[0x90, 16, 127], [0x90, 16, 0]], "Mute down/up")
    try check(state.label(1) == "Bell" && state.label(0, bottom: true) == "-3.0", "7-column LCD")
    a["enabled"] = true
    try check(try state.validatedFrames(a).isEmpty, "Idempotent switch")
    state.receive(state.syx(0x12, [7] + Array("Piano  ".utf8)))
    try refuses("strip_ambiguous") { _ = try state.validatedFrames(a) }
    a["bank"] = state.bank
    try refuses("strip_ambiguous") { _ = try state.validatedFrames(a) }
    state.receive(state.syx(0x12, [7] + Array("Bell   ".utf8)))
    a["action"] = "fader"
    a["bank"] = state.bank
    try refuses("fader_guard") { _ = try state.validatedFrames(a) }
    state.receive([0x90, 50, 0])
    state.receive([0xe0, 0, 64])
    a["bank"] = state.bank
    a["expectedRaw"] = 8192
    a["raw"] = 12400
    try check(
        try state.validatedFrames(a) == [[144, 104, 127], [224, 112, 96], [144, 104, 0]], "Touch/move/release")
    a["action"] = "save"
    try check(try state.validatedFrames(a) == [[144, 80, 127], [144, 80, 0]], "Standard SAVE MCU message pair")
    a["session"] = "stale"
    try refuses("surface_session") { _ = try state.validatedFrames(a) }
    a["session"] = state.session
    state.last -= 100
    try refuses("surface_stale") { _ = try state.validatedFrames(a) }
    try testInstruments()
    try testMarkers()
    try testComparison()
    try testSavedContents()
    var codec = MCUCodec()
    for n in 1...120 {
        let message = [UInt8(240)] + (0..<n).map { UInt8($0 % 127) } + [247]
        var decoded = [[UInt8]]()
        for word in try MCUCodec.midi(message) { decoded += codec.decode([word]) }
        try check(decoded == [message], "fragmented SysEx length \(n)")
    }
    for msg: [UInt8] in [[0xd0, 0x2d], [0xb0, 5, 0], [0x90, 0x50, 127], [0xe7, 111, 26]] {
        try check(codec.decode(try MCUCodec.midi(msg)) == [msg], "Channel voice")
    }
    try refuses("mcu_sysex") { _ = try MCUCodec.midi([0xf0, 1, 255, 0xf7]) }
    try refuses("mcu_packet") { _ = try MCUCodec.midi([0x90, 129, 127]) }
    _ = codec.decode([0x3036_0000, 0, 0x2090_ff42])
    try check(codec.malformed == 2, "unmatched SysEx end and invalid data byte")
    for i in 0..<10000 { _ = codec.decode([UInt32(truncatingIfNeeded: i &* 2_654_435_761)]) }
    try check(codec.malformed > 0, "Malformed UMP handled")
    try refuses("invalid_endpoint") { _ = try LocalChannel.socketPath("../x") }
    try check(try LocalChannel.socketPath("surface").hasSuffix("/surface.sock"), "Endpoint identity")
    for key in ["au-1234567890abcdef", "mf-1234567890abcdef"] {
        try check(try LocalChannel.socketPath(key).hasSuffix("/" + key + ".sock"), "AU endpoint")
    }
    for key in [
        "au-1234567890abcdef\n", "mf-.../file", "mf-000000000000000X", "au-000000000000000", "probe-0000000000000000",
    ] {
        try refuses("invalid_endpoint") { _ = try LocalChannel.socketPath(key) }
    }
    try check(!PilotUnits.enrich(["ageMs": 30, "bypass": true]).flag("freshRender"), "Bypassed data is not current")
    try check(!PilotUnits.enrich(["ageMs": 1500]).flag("freshRender"), "Expired render")
    try check(!PilotUnits.enrich(["ageMs": -1]).flag("freshRender"), "Invalid age")
    try check(PilotUnits.enrich(["ageMs": 50]).flag("freshRender"), "Fresh render")
}

private func testSavedContents() throws {
    let base = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathExtension("logicx")
    let dir = base.appendingPathComponent("Alternatives/000")
    try fm.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: base) }
    let file = dir.appendingPathComponent("ProjectData")
    try Data("abc".utf8).write(to: file)
    let initial = try SurfaceProjectFile.digest(base)
    try check(
        initial == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "SHA-256 of on-disk content")
    let when = Date(timeIntervalSince1970: 1_735_000_000)
    try fm.setAttributes([.modificationDate: when], ofItemAtPath: file.path)
    try check(try SurfaceProjectFile.digest(base) == initial, "Metadata-only change is not a save")
    try Data("abd".utf8).write(to: file)
    try fm.setAttributes([.modificationDate: when], ofItemAtPath: file.path)
    try check(try SurfaceProjectFile.digest(base) != initial, "Same file length and time with a real content change")
    try Data().write(to: file)
    try refuses("save_unknown") { _ = try SurfaceProjectFile.digest(base) }
    let target = base.appendingPathComponent("other")
    try Data("abc".utf8).write(to: target)
    try fm.removeItem(at: file)
    try fm.createSymbolicLink(at: file, withDestinationURL: target)
    try refuses("save_unknown") { _ = try SurfaceProjectFile.digest(base) }
}

private func testInstruments() throws {
    var x = MCUState()
    x.responseAt = x.now
    x.feedback = 10
    x.last = x.now
    x.receive([0x90, 0x32, 0])
    x.receive([0x90, 0x2d, 127])
    x.digits[10] = 14
    x.digits[11] = 9
    x.receive(x.syx(0x12, [0] + Array("Keys     Retro Synth     1 / 13".utf8)))
    x.receive(x.syx(0x12, [56] + Array("Cutoff Res    ".utf8)))
    var a: Obj = [
        "strip": 1, "session": x.session, "bank": x.bank, "project": "p", "track": "t", "stripName": "Keys",
        "plugin": "Retro Synth", "confirm": true, "action": "instrumentPage", "lcdGuard": x.lcdGeneration,
    ]
    let frames = try x.validatedFrames(a)
    try check(frames == MCUState.press(0x34), "Only NAME/VALUE to expose the page")
    for key in ["plugin", "stripName", "bank"] {
        var b = a
        b[key] = "Key"
        try refuses(key == "bank" ? "page_state" : "page_header") { _ = try x.validatedFrames(b) }
    }
    let name = x
    x.receive(
        x.syx(
            0x12,
            [0] + Array("Cutoff Res    ".utf8) + [UInt8](repeating: 32, count: 42) + Array("1.2kHz 15 %   ".utf8)))
    let lease = try InstrumentPage(a, name: name, value: x)
    a["bank"] = x.bank
    a["action"] = "pageStep"
    a["ticket"] = lease.token
    a["steps"] = 2
    a["expectedLabel"] = "Cutoff"
    a["expectedDisplay"] = "1.2kHz"
    a["lcdGuard"] = x.lcdGeneration
    try check(lease.permits(a, on: x), "Valid two-screen lease")
    let turn = try x.validatedFrames(a)
    try check(turn == [[0xb0, 0x10, 2]], "Only the selected encoder")
    var y = x
    y.receive(y.syx(0x12, [56] + Array("1300Hz ".utf8)))
    let next = try lease.advanced(a, from: name, to: y)
    try check(next.token != lease.token && !lease.permits(a, on: y), "Value change consumes page")
    try refuses("page_state") { _ = try y.validatedFrames(a) }
    y.receive(y.syx(0x12, [63] + Array("20 %   ".utf8)))
    try refuses("page_value") { _ = try lease.advanced(a, from: name, to: y) }
    y = x
    y.receive(y.syx(0x12, [56] + Array("1.1kHz ".utf8)))
    try refuses("page_value") { _ = try lease.advanced(a, from: name, to: y) }
    y.receive(y.syx(0x12, [56] + Array("1.2kHz ".utf8)))
    try check(y.lcd == x.lcd && !lease.permits(a, on: y), "Changed away and back invalidates the lease")
    y = x
    y.receive(y.syx(0x12, [7] + Array("Cutoff ".utf8)))
    a["bank"] = y.bank
    a["lcdGuard"] = y.lcdGeneration
    try refuses("page_target") { _ = try y.validatedFrames(a) }
    a["action"] = "endPage"
    a["bank"] = x.bank
    a["lcdGuard"] = x.lcdGeneration
    let back = try x.validatedFrames(a)
    try check(back == frames && lease.permits(a, on: x), "Return to name display")
}
private func testMarkers() throws {
    var x = MCUState()
    x.responseAt = x.now
    x.feedback = 3
    x.last = x.now
    var a: Obj = ["session": x.session, "bar": 4, "beat": 1, "confirm": true, "action": "previousMarker"]
    try refuses("marker_guard") { _ = try x.validatedFrames(a) }
    _ = x.receive([0x90, 0x54, 0])
    _ = x.receive([0x90, 0x55, 0])
    for (action, key) in MCUState.markerKeys {
        a["action"] = action
        let frames = try x.validatedFrames(a)
        try check(
            frames == [[0x90, 0x54, 127], [0x90, key, 127], [0x90, key, 0], [0x90, 0x54, 0]],
            "temporary marker mode " + action)
        try check(
            MCUState.emergencyReleases(Array(frames.prefix(2))) == [[0x90, key, 0], [0x90, 0x54, 0]],
            "release marker chord")
    }
    _ = x.receive([0x90, 0x55, 127])
    try refuses("marker_guard") { _ = try x.validatedFrames(a) }
}
private func testComparison() throws {
    var x = MCUState()
    let q = x.receive(x.syx(0))
    try check(q.first?[4] == 0x10, "Logic Control identity")
    try check(x.receive(x.syx(0x13, [0])) == [x.syx(0x14, Array("2.8.0".utf8))], "Firmware reply")
    x.receive([0xf0, 0x7e, 127, 6, 1, 247])
    try check(x.malformed == 0, "Universal query ignored")
    _ = x.receive(x.syx(2, MCUState.serial + [4, 3, 2, 1]))
    x.receive(x.syx(0x12, [0] + Array("Bell   PilBG  ".utf8)))
    x.receive([0x90, 16, 0])
    x.receive([0x90, 25, 127])
    for note in 8...15 { x.receive([0x90, UInt8(note), 0]) }
    let first = SurfaceComparison.freshness(x.summary())
    try check(first.flag("linkFresh"), "Fresh link")
    let headers: [Obj] = [
        ["name": "Pilot Bell BG", "track": "t_one", "selected": true],
        ["name": "Bell", "track": "t_two", "mute": true, "solo": false],
    ]
    var matches = SurfaceComparison.rows(first, headers: headers)
    try check((matches[0]["header"] as? Obj)?.str("track") == "t_two", "Matched by name instead of row number")
    let checks = matches[0]["comparison"] as? Obj ?? [:]
    try check(
        checks.str("mute") == "different" && checks.str("solo") == "match" && checks.str("arm") == "unknown",
        "Keep MC and AX states separate")
    try check(
        matches[1].str("selectionHint") == "Pilot Bell BG" && matches[1]["header"] == nil
            && !matches[1].flag("exactLabel"), "Abbreviation gives a hint only")
    matches = SurfaceComparison.rows(first, headers: headers + [headers[1]])
    try check(matches[0].str("identity") == "duplicate", "Duplicate AX name")
    x.receive([0x90, 16, 127])
    let second = SurfaceComparison.freshness(x.summary())
    x.receive([0x90, 16, 0])
    let third = SurfaceComparison.freshness(x.summary())
    try check(x.lamp(16) == "changing", "Flashing lights are unstable")
    let data = try SurfaceComparison.sampled([first, second, first])
    matches = SurfaceComparison.rows(data, headers: headers)
    try check(
        (matches[0]["comparison"] as? Obj)?.str("mute") == "unknown",
        "Oscillating mute cannot be interpreted as an edit")
    let edit: Obj = [
        "action": "mute", "session": x.session, "confirm": true, "strip": 1, "expectedLabel": "Bell", "enabled": true,
        "bank": x.bank,
    ]
    try refuses("mcu_unknown") { _ = try x.validatedFrames(edit) }
    x.receive([0x90, 25, 0])
    try refuses("comparison_changed") { _ = try SurfaceComparison.sampled([third, x.summary()]) }
    x.last -= 91
    let stale = SurfaceComparison.freshness(x.summary())
    try check(!stale.flag("linkFresh") && stale.flag("paired"), "Liveness distinct from handshake")
    try check(
        SurfaceComparison.rows(stale, headers: headers).allSatisfy { $0.str("identity") == "unavailable" },
        "Never infer identity from stale feedback")
    try check(!SurfaceComparison.freshness(["paired": true]).flag("linkFresh"), "Missing timestamp")
    try check(SurfaceComparison.agree("blink", true) == "unknown", "Native blink")
}

/// Neither test endpoint is a source. All sends are unicast between two newly
/// allocated, private destinations. No connection to the DAW, speakers or hardware.
private final class TestReceiver {
    let lock = NSLock()
    var frames = [[UInt8]]()
    var codec = MCUCodec()
    func feed(_ data: UnsafePointer<MIDIEventList>) {
        lock.lock()
        defer { lock.unlock() }
        frames += codec.decode(surfaceWords(data))
    }
    func take() throws -> [UInt8] {
        for _ in 0..<1500 {
            lock.lock()
            if !frames.isEmpty {
                let b = frames.removeFirst()
                lock.unlock()
                return b
            }
            lock.unlock()
            usleep(1000)
        }
        throw Failure(description: "CoreMIDI loopback timed out")
    }
}
private func testIO() throws {
    var c = MIDIClientRef()
    var tx = MIDIPortRef()
    try check(MIDIClientCreateWithBlock("LP Transport Test" as CFString, &c, nil) == 0, "CoreMIDI client")
    defer { MIDIClientDispose(c) }
    try check(MIDIOutputPortCreate(c, "LP Unicast" as CFString, &tx) == 0, "CoreMIDI out")
    let a = TestReceiver()
    let b = TestReceiver()
    var host = MIDIEndpointRef()
    var desk = MIDIEndpointRef()
    try check(
        MIDIDestinationCreateWithProtocol(c, "Pilot Test Host" as CFString, ._1_0, &host) { p, _ in a.feed(p) } == 0,
        "Host receive")
    defer { MIDIEndpointDispose(host) }
    MIDIObjectSetIntegerProperty(host, kMIDIPropertyPrivate, 1)
    try check(
        MIDIDestinationCreateWithProtocol(c, "Pilot Test Desk" as CFString, ._1_0, &desk) { p, _ in b.feed(p) } == 0,
        "Desk receive")
    defer { MIDIEndpointDispose(desk) }
    MIDIObjectSetIntegerProperty(desk, kMIDIPropertyPrivate, 1)
    for command in EditBinding.all {
        try command.transmit(to: host)
        let received = try a.take()
        try check(received == command.message, "isolated command mapping " + command.operation)
    }
    func exchange(_ bytes: [UInt8], toDesk: Bool) throws -> [UInt8] {
        try surfaceSend(bytes, port: tx, to: toDesk ? desk : host)
        let reply = try (toDesk ? b : a).take()
        try check(reply == bytes, "CoreMIDI round trip \(bytes.count) bytes")
        return reply
    }
    var controller = MCUState()
    let hello = controller.syx(0)
    let q = controller.receive(try exchange(hello, toDesk: true))
    guard let announce = q.first else { throw Failure(description: "No query") }
    let rx = try exchange(announce, toDesk: false)
    let rsp = controller.syx(2, Array(rx[6...12]) + [4, 5, 6, 7])
    guard let ack = controller.receive(try exchange(rsp, toDesk: true)).first else {
        throw Failure(description: "No handshake answer")
    }
    _ = try exchange(ack, toDesk: false)
    let line = Array("Bass   ".utf8) + [UInt8](repeating: 32, count: 105)
    let lcd = controller.syx(0x12, [0] + line)
    controller.receive(try exchange(lcd, toDesk: true))
    try check(controller.paired && controller.label(0) == "Bass", "MCU feedback through real CoreMIDI")
    controller.receive([0x90, 0x32, 0])
    controller.receive([0x90, 0x2a, 127])
    controller.digits[10] = 14
    controller.digits[11] = 16
    controller.receive(controller.syx(0x12, [56] + Array("0      ".utf8)))
    var turn: Obj = [
        "action": "panStep", "steps": -2, "strip": 1, "track": "t", "session": controller.session, "confirm": true,
        "bank": controller.bank, "expectedLabel": "Bass", "expectedDisplay": "0", "expectedValue": 0,
    ]
    let pan = try controller.validatedFrames(turn)
    try check(pan == [[0xb0, 0x10, 0x42]], "Pan counterclockwise delta")
    _ = try exchange(pan[0], toDesk: false)
    turn["steps"] = 0
    try refuses("encoder_guard") { _ = try controller.validatedFrames(turn) }
    turn["steps"] = 5
    try refuses("encoder_guard") { _ = try controller.validatedFrames(turn) }
    turn["steps"] = 1
    turn["action"] = "instrumentStep"
    try refuses("encoder_mode") { _ = try controller.validatedFrames(turn) }
    controller.digits[11] = 9
    controller.receive([0x90, 0x2d, 127])
    controller.receive(controller.syx(0x12, [0] + Array("Cutoff ".utf8)))
    turn["ref"] = "ref"
    turn["window"] = "w"
    turn["plugin"] = "test"
    turn["stripName"] = "Bass"
    turn["bank"] = controller.bank
    turn["expectedLabel"] = "Cutoff"
    let instrument = try controller.validatedFrames(turn)
    try check(instrument == [[0xb0, 0x10, 1]], "Instrument edit always rotates without a press")
    _ = try exchange(instrument[0], toDesk: false)
    controller.receive(controller.syx(0x12, [56] + Array("8      ".utf8)))
    try refuses("encoder_guard") { _ = try controller.validatedFrames(turn) }
    let save = try controller.validatedFrames(["action": "save", "confirm": true, "session": controller.session])
    for frame in save { _ = try exchange(frame, toDesk: false) }
    for msg: [UInt8] in [[0x90, 80, 0], [0x90, 16, 127], [0xe0, 0, 64], [0xd0, 9], [0xb0, 0x30, 12]] {
        controller.receive(try exchange(msg, toDesk: true))
    }
    try check(controller.lamp(80) == "off" && controller.faders[0] == 8192, "save light off, fader confirmed")
    let items: Obj = [
        "undo": ["path": ["Edit", "Undo Move"], "enabled": true] as Obj,
        "redo": ["path": ["Edit", "Redo"], "enabled": true] as Obj,
    ]
    let session = controller.session
    let ticket = SurfaceHistoryTicket(project: "test", session: session, items: items, now: 1)
    var request: Obj = [
        "action": "undo", "project": "test", "session": session, "confirm": true, "ticket": ticket.token,
        "expectedTitle": "Undo Move",
    ]
    try ticket.check(request, items: items, currentSession: session, now: 2)
    let undo = try controller.validatedFrames(request)
    try check(undo == [[144, 81, 127], [144, 81, 0]], "One hardware undo")
    for frame in undo { _ = try exchange(frame, toDesk: false) }
    try refuses("history_changed") { try ticket.check(request, items: items, currentSession: session, now: 31) }
    try refuses("history_changed") { try ticket.check(request, items: items, currentSession: "different", now: 2) }
    var disabled = items
    disabled["undo"] = ["path": ["Edit", "Undo Move"], "enabled": false] as Obj
    try refuses("history_changed") { try ticket.check(request, items: disabled, currentSession: session, now: 2) }
    request["action"] = "redo"
    request["expectedTitle"] = "Redo"
    try refuses("generic_history") { try ticket.check(request, items: items, currentSession: session, now: 2) }
    request["confirmLast"] = true
    try ticket.check(request, items: items, currentSession: session, now: 2)
    let redo = try controller.validatedFrames(request)
    try check(
        redo == [[144, 70, 127], [144, 81, 127], [144, 81, 0], [144, 70, 0]], "Redo hardware modifier down/up")
    try check(
        MCUState.emergencyReleases(Array(redo.prefix(2))) == [[144, 81, 0], [144, 70, 0]],
        "Release both MCU buttons on partial send")
    for frame in redo { _ = try exchange(frame, toDesk: false) }
    request["ticket"] = "another"
    try refuses("history_changed") { try ticket.check(request, items: items, currentSession: session, now: 2) }
    try check(
        SurfaceHistoryTicket.generic("撤销") && SurfaceHistoryTicket.generic("重做")
            && !SurfaceHistoryTicket.generic("撤销移动"), "Localized generic menu item")
    request["ticket"] = nil
    try refuses("history_ticket") { _ = try controller.validatedFrames(request) }
    print("CoreMIDI unicast passed. No Logic pairing, recording or project write in this test.")
}
@main struct SurfaceChecks {
    static func main() {
        do {
            try testProtocol()
            try testIO()
            print("\(checks) surface checks passed")
        } catch {
            FileHandle.standardError.write(Data("\(error)\n".utf8))
            exit(1)
        }
    }
}
