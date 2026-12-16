import CryptoKit
import Foundation

/// Project fingerprints contain only visible, stable arrangement data. A mute
/// lamp can pulse while another track is soloed; it is never an edit identity.
struct EditLayout: Codable, Equatable {
    struct Clip: Codable, Equatable {
        let name: String, kind: String
        let start: Int?, end: Int?
        let bounds: String
        var item: Obj { compact(["name": name, "kind": kind, "from": start, "to": end]) }
        var plain: String {
            for tail in ["，已静音", ", muted", ", Muted"] where name.hasSuffix(tail) {
                return String(name.dropLast(tail.count))
            }
            return name
        }
    }
    struct Lane: Codable, Equatable {
        let name: String
        var clips: [Clip]
    }
    var lanes: [Lane]
    let meter: Int
    static func unit(_ p: Obj?, meter: Int) -> Int? {
        guard let p, (1...32).contains(meter), (1...99999).contains(p.int("bar")),
            (1...meter).contains(p.int("beat", 1)), p.int("division", 1) == 1, p.int("tick", 1) == 1
        else { return nil }
        return (p.int("bar") - 1) * meter + p.int("beat", 1) - 1
    }
    static func beats(_ value: String) -> Int {
        let parts = value.split(separator: "/")
        if parts.count == 2, parts[1] == "4", let n = Int(parts[0]), (1...32).contains(n) { return n }
        return 0
    }
    init(lanes: [Lane], meter: Int) {
        self.lanes = lanes
        self.meter = meter
    }
    init(_ tracks: [Track], regions: [Region], meter: Int) {
        self.meter = meter
        let byTrack = Dictionary(grouping: regions, by: { $0.track.index })
        lanes = tracks.map { t in
            let clips = (byTrack[t.index] ?? []).map { r in
                Clip(
                    name: r.name, kind: r.kind, start: Self.unit(r.start, meter: meter),
                    end: Self.unit(r.end, meter: meter),
                    bounds: hashKey(r.size, String(r.help.prefix(300))))
            }
            return Lane(name: t.name, clips: clips)
        }
    }
    var key: String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data = (try? encoder.encode(self)) ?? Data()
        return "layout_" + SHA256.hash(data: data).prefix(16).map { String(format: "%02x", $0) }.joined()
    }
    var count: Int { lanes.reduce(0) { $0 + $1.clips.count } }
    /// Positions in these checks are whole quarter notes from zero.
    func predict(_ op: String, lane: Int, index: Int, at: Int?) throws -> [Clip] {
        guard lanes.indices.contains(lane) else { throw Problem("edit_track", "Refresh the track reference.") }
        if [
            "duplicateTrack", "duplicateContents", "newInstrument", "newAudio", "captureMIDI", "sameInstrument",
            "nextInstrument", "folderStack", "summingStack", "flattenStack", "deleteEmptyTrack",
        ].contains(op) {
            return []
        }
        guard lanes[lane].clips.indices.contains(index) else {
            throw Problem("edit_region", "Refresh the selected region.")
        }
        let clip = lanes[lane].clips[index]
        guard ["audio", "midi"].contains(clip.kind), let start = clip.start, let end = clip.end, end > start,
            meter > 0
        else {
            throw Problem(
                "edit_precision",
                "Choose one MIDI or audio clip with whole-beat start and end in a readable n/4 meter.")
        }
        func row(_ a: Int, _ b: Int) -> Clip { Clip(name: clip.name, kind: clip.kind, start: a, end: b, bounds: "") }
        if op == "nameFromTrack" {
            guard clip.plain != lanes[lane].name else {
                throw Problem("already_named", "The track and region already have the same name.")
            }
            return [Clip(name: lanes[lane].name, kind: clip.kind, start: start, end: end, bounds: "")]
        }
        if ["moveToPlayhead", "duplicate"].contains(op) {
            guard let from = op == "duplicate" ? end : at, from >= 0, from != start else {
                throw Problem("edit_position", "Choose another visible whole-beat position.")
            }
            let to = from + end - start
            for (j, other) in lanes[lane].clips.enumerated() where j != index {
                guard let left = other.start, let right = other.end, right > left, to <= left || from >= right else {
                    throw Problem("edit_overlap", "A different region may overlap the destination.")
                }
            }
            return op == "duplicate" ? [clip, row(from, to)] : [row(from, to)]
        }
        guard let at, start < at, at < end else {
            throw Problem("edit_boundary", "Place the edit strictly inside this clip.")
        }
        switch op {
        case "trimStart": return [row(at, end)]
        case "trimEnd": return [row(start, at)]
        case "split": return [row(start, at), row(at, end)]
        default: throw Problem("edit_operation", "Unknown timeline edit.")
        }
    }
    /// Subtract unchanged clips as a multiset. A change anywhere outside
    /// the declared target prevents a verified result.
    static func remainder(_ actual: [Clip], removing: [Clip]) -> [Clip]? {
        var rows = actual
        for c in removing {
            guard let i = rows.firstIndex(of: c) else { return nil }
            rows.remove(at: i)
        }
        return rows
    }
    func proof(_ after: Self, op: String, lane: Int, index: Int, expected: [Clip], selectedLane: Int?) -> Obj? {
        guard lanes.indices.contains(lane), meter == after.meter else { return nil }
        if ["flattenStack", "deleteEmptyTrack"].contains(op) {
            guard lanes.count > 1, lanes[lane].clips.isEmpty else { return nil }
            var remaining = lanes
            remaining.remove(at: lane)
            guard remaining == after.lanes else { return nil }
            return [
                "removedHeader": lanes[lane].name, "unchangedHeaders": remaining.count,
                "scope": "Selected empty header absent, other visible lanes and clips preserved.",
            ]
        }
        if ["folderStack", "summingStack"].contains(op) {
            guard after.lanes.count == lanes.count + 1, after.lanes.indices.contains(lane) else { return nil }
            var remaining = after.lanes
            let parent = remaining.remove(at: lane)
            guard parent.clips.isEmpty, remaining == lanes else { return nil }
            return ["parent": parent.name, "visibleChildLayoutPreserved": true, "routingVerified": false]
        }
        if ["duplicateTrack", "duplicateContents", "newInstrument", "newAudio", "sameInstrument", "nextInstrument"]
            .contains(op)
        {
            guard after.lanes.count == lanes.count + 1, let i = selectedLane, i == lane + 1,
                after.lanes.indices.contains(i)
            else { return nil }
            var remaining = after.lanes
            let added = remaining.remove(at: i)
            guard remaining == lanes else { return nil }
            if op == "duplicateContents" {
                let old = lanes[lane].clips
                guard !old.isEmpty, added.clips.count == old.count,
                    zip(added.clips, old).allSatisfy({
                        $0.kind == $1.kind && $0.start != nil && $0.start == $1.start && $0.end != nil
                            && $0.end == $1.end
                    })
                else { return nil }
            } else if !added.clips.isEmpty {
                return nil
            }
            return [
                "newTrackIndex": i + 1, "newTrackName": added.name, "clipsOnNewTrack": added.clips.count,
                "scope":
                    "Observed one new selected header and the expected clip layout. Plug-in state is not inferred.",
            ]
        }
        guard lanes.count == after.lanes.count else { return nil }
        for i in lanes.indices where i != lane { if lanes[i] != after.lanes[i] { return nil } }
        guard lanes[lane].name == after.lanes[lane].name else { return nil }
        var old = lanes[lane].clips
        let list = after.lanes[lane].clips
        if op == "captureMIDI" {
            guard let extra = Self.remainder(list, removing: old), extra.count == 1, extra[0].kind == "midi" else {
                return nil
            }
            return [
                "added": extra.map(\.item), "notesVerified": false,
                "scope":
                    "One new visible MIDI region on the selected track. Use the exposed Event List for note-level verification.",
            ]
        }
        guard old.indices.contains(index), !expected.isEmpty else { return nil }
        old.remove(at: index)
        guard var delta = Self.remainder(list, removing: old), delta.count == expected.count else { return nil }
        let changes = delta
        for v in expected {
            guard
                let i = delta.firstIndex(where: {
                    $0.start == v.start && $0.end == v.end && $0.kind == v.kind
                        && (op == "nameFromTrack" ? $0.plain == v.plain : $0.name == v.name)
                })
            else { return nil }
            delta.remove(at: i)
        }
        return [
            "observed": changes.map(\.item),
            "scope":
                "Matching visible track, region labels, types and displayed whole-beat boundaries. Note contents and hidden lanes are not included.",
        ]
    }
}
