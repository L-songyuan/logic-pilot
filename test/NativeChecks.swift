import AppKit
import CoreMIDI
import Foundation

private struct CheckFailure: Error, CustomStringConvertible {
    let description: String
}

@main
struct NativeChecks {
    private static var count = 0
    private static func check(_ message: String, _ condition: @autoclosure () -> Bool) throws {
        guard condition() else { throw CheckFailure(description: message) }
        count += 1
        print("ok \(count) - \(message)")
    }
    private static func fails(_ code: String, _ body: () throws -> Void) throws {
        do {
            try body()
            throw CheckFailure(description: "Expected \(code)")
        } catch let p as Problem {
            try check("refuses \(code)", p.code == code)
        }
    }
    static func main() {
        do { try run() } catch {
            FileHandle.standardError.write(Data("Native test failed: \(error)\n".utf8))
            exit(1)
        }
    }
    static func run() throws {
        try check("localized track status does not change identity", trackIdentity("轨道 3“贝斯”，静音") == "轨道 3“贝斯”")
        try check(
            "quoted inner punctuation is preserved", trackIdentity("Track 20 “A, B”, solo") == "Track 20 “A, B”")
        try check("canonical menu ellipsis", norm("MIDI 文件…") == norm("midi文件..."))
        try check("typed locator position", musicalPosition("23 小节 3 个节拍 4 个等份 17 Tick ")?.int("bar") == 23)
        try check("bar-only location", musicalPosition("2 小节 ")?.int("beat") == 1)
        try check("English location", musicalPosition("Region starts at 89 bars 2 beats")?.int("beat") == 2)
        try check("unknown location stays unknown", musicalPosition("0.00 dB") == nil)
        try check("localized frequency value", DisplayValue("1,50 kHz")?.value == 1500)
        try check("negative gain", DisplayValue("−3.5 dB")?.value == -3.5)
        try check("seconds normalize to ms", DisplayValue("1.25 s")?.value == 1250)
        try check("labels are not numeric", DisplayValue("Bass 1") == nil)
        try check("unrecognized unit", DisplayValue("123 bananas") == nil)
        try check("multiple shortcut modifiers", KeyBinding("⌃⌥⇧⌘R")?.chord == "command+control+option+shift+r")
        try check("Chinese punctuation", KeyBinding("⇧。")?.key == ".")
        try check("keypad ambiguity", KeyBinding("1")?.ambiguousKeypad == true)
        try check("unbound command", KeyBinding("") == nil)
        let midi = try MidiMessage.build([
            "action": "notes", "channel": 2,
            "notes": [
                ["pitch": 60, "velocity": 115, "atMs": 70, "durationMs": 200],
                ["pitch": 60, "atMs": 270, "velocity": 90, "durationMs": 300],
            ],
        ])
        try check("MIDI 1.0 UMP note-on and channel", midi.first?.data == 0x2091_3c73)
        try check(
            "note-off precedes adjacent note-on", midi[1].release && midi[1].delay == 270 && midi[2].delay == 270)
        try check("every note has a release", midi.count == 4 && midi.last?.release == true)
        let bend = try MidiMessage.build(["action": "bend", "value": 0])
        try check("signed bend center", bend[0].data == 0x20e0_0040)
        let off = try MidiMessage.build(["action": "release"])
        try check("release sustain and notes", off.map(\.data) == [0x20b0_4000, 0x20b0_7b00])
        try fails("midi_range") {
            _ = try MidiMessage.build(["action": "cc", "channel": 0, "controller": 50, "value": 127])
        }
        try fails("bad_bend") { _ = try MidiMessage.build(["action": "bend", "value": 9000]) }
        try fails("note_overlap") {
            _ = try MidiMessage.build(["action": "notes", "notes": [["pitch": 72], ["pitch": 72, "atMs": 10]]])
        }
        try fails("midi_range") {
            _ = try MidiMessage.build(["action": "notes", "notes": [["pitch": 65, "atMs": 11999, "durationMs": 3]]])
        }
        let grid = try BarGrid(points: [(1, 334), (2, 382), (5, 526), (9, 718)])
        try check("musical grid calibrated", grid.scale == 48 && grid.bar(478) == 4 && grid.x(6) == 574)
        try check("off-grid locator refused", grid.bar(485) == nil)
        try fails("grid_sparse") { _ = try BarGrid(points: [(1, 10), (2, 100)]) }
        try fails("grid_inconsistent") { _ = try BarGrid(points: [(1, 10), (2, 70), (3, 100), (5, 184)]) }
        try fails("grid_coarse") { _ = try BarGrid(points: [(1, 0), (2, 3), (3, 6)]) }
        let control = try MidiMessage.build(["action": "target", "slot": 8, "normalized": 0.5, "learned": true])
        try check("Scripter port 8 targets channel 16 CC 109", control[0].data == 0x20bf_6d40)
        try fails("target_not_prepared") {
            _ = try MidiMessage.build(["action": "target", "slot": 1, "normalized": 0.5])
        }
        let folder = fm.temporaryDirectory.appendingPathComponent("LogicPilot-test-\(UUID().uuidString)")
        try fm.createDirectory(at: folder, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: folder) }
        let package = folder.appendingPathComponent("Pilot.logicx")
        try fm.createDirectory(at: package, withIntermediateDirectories: false)
        let file = package.appendingPathComponent("ProjectData")
        try Data("music".utf8).write(to: file)
        let copy = folder.appendingPathComponent("copy.logicx")
        try fm.copyItem(at: package, to: copy)
        let before = try Archive.digest(package)
        let duplicated = try Archive.digest(copy)
        try check(
            "checkpoint identical bytes", before.key == duplicated.key && before.count == 1 && before.bytes == 5)
        try Data("edits".utf8).write(to: file)
        let edited = try Archive.digest(package)
        try check("checkpoint catches equal-length edit", edited.key != before.key)
        try fm.createSymbolicLink(at: package.appendingPathComponent("outside"), withDestinationURL: copy)
        try fails("linked_assets") { _ = try Archive.digest(package) }
        try fails("exists") { _ = try outputURL(copy.path) }
        try fails("invalid_output") { _ = try outputURL(package.appendingPathComponent("render.wav").path) }
        try fails("invalid_output") { _ = try outputURL(folder.appendingPathComponent("render.sh").path) }
        try fails("invalid_path") { _ = try outputURL("relative.wav") }
        let fresh = folder.appendingPathComponent("中文 新文件.wav")
        let u = try outputURL(fresh.path)
        try check("new filename remains unchanged", u.lastPathComponent == fresh.lastPathComponent)
        let a = try ExclusiveAccess()
        do {
            try fails("busy") {
                let b = try ExclusiveAccess()
                b.release()
            }
        } catch {
            a.release()
            throw error
        }
        a.release()
        let b = try ExclusiveAccess()
        b.release()
        try check("lock released", true)
        print("\(count) native checks passed")
    }
}
