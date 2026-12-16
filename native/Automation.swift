import Foundation

// Read only document structure. Never resolve media, DTD or external entities.
// A comparison describes the interchange document, not a live Logic curve.
final class TimelineReader: NSObject, XMLParserDelegate {
    struct Point { let time: Double, value: Double }
    struct Lane {
        var clip: String, kind: String, role: String, start: Double, offset: Double
        var amount: Double?, points = [Point]()
        var item: Obj {
            compact([
                "name": clip, "kind": kind, "role": role, "startSeconds": start, "offsetSeconds": offset,
                "amount": amount,
                "points": points.map { ["time": $0.time, "clipSeconds": $0.time - start, "value": $0.value] },
            ])
        }
    }
    struct Part {
        var title: String, role: String
        var start: Double, offset: Double, depth: Int
    }
    var ancestors = [Part]()
    var lanes = [Lane]()
    var depth = 0, nodeCount = 0, totalPoints = 0
    var current: Lane?
    var field = "", problem: Problem?
    var adjustments = 0
    var version = ""
    static func time(_ raw: String?) -> Double? {
        guard let s = raw, s.last == "s", s.count <= 60 else { return nil }
        let p = s.dropLast().split(separator: "/", omittingEmptySubsequences: false)
        guard p.count == 1 || p.count == 2, let n = Double(p[0]), let d = p.count == 1 ? 1.0 : Double(p[1]),
            n.isFinite, d.isFinite, d > 0, abs(n / d) < 1e9
        else { return nil }
        return n / d
    }
    static func value(_ raw: String?) -> Double? {
        guard let value = raw else { return nil }
        let rawNumber = value.trimmingCharacters(in: .whitespaces).lowercased()
        let s =
            rawNumber.hasSuffix("db") ? String(rawNumber.dropLast(2)).trimmingCharacters(in: .whitespaces) : rawNumber
        guard let number = Double(s), number.isFinite, abs(number) < 1e6 else { return nil }
        return number
    }
    func reject(_ parser: XMLParser, _ message: String) {
        problem = Problem("automation_xml", message)
        parser.abortParsing()
    }
    func parser(
        _ parser: XMLParser, didStartElement elementName: String, namespaceURI: String?, qualifiedName: String?,
        attributes a: [String: String]
    ) {
        depth += 1
        nodeCount += 1
        guard depth <= 70, nodeCount <= 125000, totalPoints <= 25000, lanes.count <= 4096 else {
            return reject(parser, "Automation timeline too large.")
        }
        if depth == 1 {
            guard elementName == "fcpxml", let format = a["version"] else {
                return reject(parser, "Not a Final Cut Pro XML timeline.")
            }
            version = String(format.prefix(20))
        }
        if ["asset-clip", "audio", "clip", "ref-clip", "sync-clip", "mc-clip"].contains(elementName) {
            let start = Self.time(a["start"] ?? "0s")
            let offset = Self.time(a["offset"] ?? "0s")
            guard let start, let offset else { return reject(parser, "Unsupported clip time.") }
            ancestors.append(
                Part(
                    title: String((a["name"] ?? ancestors.last?.title ?? "").prefix(130)),
                    role: String((a["audioRole"] ?? a["role"] ?? "").prefix(150)), start: start, offset: offset,
                    depth: depth))
        }
        if ["adjust-volume", "adjust-panner"].contains(elementName), let part = ancestors.last {
            guard current == nil else { return reject(parser, "Overlapping adjustments.") }
            adjustments += 1
            current = Lane(
                clip: part.title, kind: elementName == "adjust-volume" ? "volume" : "pan", role: part.role,
                start: part.start, offset: part.offset, amount: Self.value(a["amount"]))
        }
        if current != nil && elementName == "param" {
            field = a["name"] ?? ""
            if field == "amount", let value = Self.value(a["value"]) { current?.amount = value }
        }
        if current != nil && elementName == "keyframe" && field == "amount" {
            guard let time = Self.time(a["time"]), let value = Self.value(a["value"]) else {
                return reject(parser, "Unrecognized automation value or time.")
            }
            totalPoints += 1
            guard totalPoints <= 25000 else { return reject(parser, "Too many keyframes.") }
            current?.points.append(Point(time: time, value: value))
        }
    }
    func parser(_ parser: XMLParser, didEndElement elementName: String, namespaceURI: String?, qualifiedName: String?)
    {
        if ["adjust-volume", "adjust-panner"].contains(elementName), let lane = current {
            lanes.append(lane)
            current = nil
            field = ""
        }
        if elementName == "param" { field = "" }
        if ancestors.last?.depth == depth { ancestors.removeLast() }
        depth -= 1
    }
    func parser(_ parser: XMLParser, resolveExternalEntityName name: String, systemID: String?) -> Data? {
        reject(parser, "External entities are unsupported.")
        return nil
    }
    static func read(_ bytes: Data) throws -> TimelineReader {
        guard bytes.count > 0, bytes.count <= 8 * 1024 * 1024,
            let text = String(data: bytes, encoding: .utf8), !text.contains("\0"),
            !text.uppercased().contains("<!ENTITY"),
            !text.replacingOccurrences(of: "<!DOCTYPE fcpxml>", with: "").uppercased().contains("<!DOCTYPE")
        else { throw Problem("automation_xml", "Use plain UTF-8 FCPXML with no external references in its DTD.") }
        let parser = XMLParser(data: bytes)
        let reader = TimelineReader()
        parser.delegate = reader
        parser.shouldResolveExternalEntities = false
        parser.externalEntityResolvingPolicy = .never
        if !parser.parse() || reader.version.isEmpty || reader.problem != nil || parser.parserError != nil
            || reader.depth != 0
        {
            throw reader.problem ?? Problem("automation_xml", "Invalid XML timeline.")
        }
        return reader
    }
    static func load(_ path: String) throws -> TimelineReader {
        let file = try fileURL(path, suffixes: ["fcpxml"])
        let url = try file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        guard url.isRegularFile == true, (url.fileSize ?? Int.max) <= 8 * 1024 * 1024 else {
            throw Problem("automation_file", "Choose one FCPXML file up to 8 MiB.")
        }
        return try read(Data(contentsOf: file))
    }
    func compare(_ other: TimelineReader) -> [Obj] {
        func key(_ lane: Lane) -> String { hashKey(lane.clip, lane.kind) }
        let left = Dictionary(grouping: lanes, by: key)
        let right = Dictionary(grouping: other.lanes, by: key)
        var delta = [Obj]()
        for id in Set(left.keys).union(right.keys).sorted() {
            let a = left[id] ?? []
            let b = right[id] ?? []
            guard let lane = a.first ?? b.first else { continue }
            var row: Obj = ["name": lane.clip, "kind": lane.kind, "before": a.count, "after": b.count]
            if a.count != 1 || b.count != 1 || lane.clip.isEmpty {
                row["reason"] = a.isEmpty ? "added" : b.isEmpty ? "missing" : "ambiguous"
                delta.append(row)
                continue
            }
            let l = a[0]
            let r = b[0]
            let samePoints =
                l.points.count == r.points.count
                && zip(l.points, r.points).allSatisfy {
                    abs(($0.time - l.start) - ($1.time - r.start)) < 0.000001 && abs($0.value - $1.value) < 0.0001
                }
            if !samePoints || abs(l.offset - r.offset) > 0.000001
                || !sameScalar(l.amount, r.amount) && !(l.amount == nil && r.amount == nil)
            {
                row["reason"] = "changed"
                row["beforePoints"] = l.points.count
                row["afterPoints"] = r.points.count
                row["beforeAmount"] = l.amount
                row["afterAmount"] = r.amount
                delta.append(row)
            }
        }
        return delta
    }
    static func handle(_ args: Obj) throws -> Obj {
        let reader = try load(args.require("path"))
        let base: Obj = [
            "format": reader.version, "lanes": reader.lanes.count, "keyframes": reader.totalPoints,
            "scope":
                "File-only volume and stereo pan. Times are local to the containing clip. Does not evaluate curves, resolve linked media or change a Logic project.",
        ]
        if args.str("action") == "compare" {
            let other = try load(args.require("otherPath"))
            let diff = reader.compare(other)
            var info = base
            info["otherLanes"] = other.lanes.count
            info["sameNumericPoints"] = diff.isEmpty && !reader.lanes.isEmpty
            return SynthCatalog.select(diff, args, collection: "differences", base: info)
        }
        guard args.str("action") == "inspect" else {
            throw Problem("automation_action", "Choose inspect or compare.")
        }
        let items = reader.lanes.map { $0.item }
        return SynthCatalog.select(items, args, collection: "automation", base: base)
    }
}
