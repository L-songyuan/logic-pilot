import Foundation

/// Name mode identifies the selected channel, instrument and page. Value mode
/// exposes parameter labels and values. A lease joins consecutive readings only.
struct InstrumentPage {
    let session, project, track, stripName, plugin, header, token: String
    let names: [String]
    let generation: UInt64
    let values: [String]
    let issued: Double
    init(_ a: Obj, name: MCUState, value: MCUState) throws {
        guard name.validInstrumentHeader(a), name.session == value.session, name.editLayer, value.editLayer,
            name.lowerRow == value.upperRow, value.lowerRow.contains(where: { DisplayValue($0) != nil }),
            value.lcdGeneration > name.lcdGeneration
        else {
            throw Problem("page_unpaired", "The two LCD modes did not identify the same instrument page.")
        }
        header = name.fullHeader
        names = name.lowerRow
        session = value.session
        project = a.str("project")
        track = a.str("track")
        stripName = a.str("stripName")
        plugin = a.str("plugin")
        values = value.lowerRow
        generation = value.lcdGeneration
        issued = value.now
        token = "page_" + UUID().uuidString
    }
    func permits(_ a: Obj, on state: MCUState) -> Bool {
        a.str("ticket") == token && a.str("project") == project && a.str("track") == track
            && a.str("stripName") == stripName && a.str("plugin") == plugin && state.session == session
            && a.str("bank") == state.bank && state.editLayer && state.upperRow == names && state.lowerRow == values
            && state.lcdGeneration == generation && (state.now - issued < 45 || a.str("action") == "endPage")
    }
    func advanced(_ a: Obj, from name: MCUState, to next: MCUState) throws -> InstrumentPage {
        let i = a.int("strip") - 1
        guard names.indices.contains(i), next.session == session, next.editLayer, next.upperRow == names,
            values.indices.allSatisfy({ $0 == i || values[$0] == next.lowerRow[$0] }),
            let prior = DisplayValue(values[i]), let after = DisplayValue(next.lowerRow[i]), prior.unit == after.unit,
            (after.value - prior.value) * Double(a.int("steps")) > 0, next.lcdGeneration > generation
        else { throw Problem("page_value", "The exact LCD value did not move in the requested direction.") }
        return try InstrumentPage(a, name: name, value: next)
    }
    func result(_ state: MCUState) -> Obj {
        let controls: [Obj] = names.indices.map { i in
            let v = DisplayValue(values[i])
            return compact([
                "strip": i + 1, "label": names[i], "display": values[i], "value": v?.value, "unit": v?.unit,
                "eligible": v != nil && !names[i].isEmpty && names.filter { $0 == names[i] }.count == 1,
            ])
        }
        return [
            "ticket": token, "bank": state.bank, "session": session, "project": project, "track": track,
            "header": header, "stripName": stripName, "plugin": plugin, "controls": controls, "seconds": 45,
            "scope":
                "Current MCU screen and selected track only. No editor reference, preset replacement or parameter-unit inference beyond the displayed numeric value.",
        ]
    }
}
extension MCUState {
    var upperRow: [String] { (0..<8).map { label($0) } }
    var lowerRow: [String] { (0..<8).map { label($0, bottom: true) } }
    var fullHeader: String { String(decoding: lcd.prefix(56), as: UTF8.self).trimmingCharacters(in: .whitespaces) }
    var editLayer: Bool {
        paired && hasLCD && display(10...11).uppercased() == "IN" && lamp(0x2d) == "on" && lamp(0x32) == "off"
    }
    func validInstrumentHeader(_ a: Obj) -> Bool {
        func words(_ x: String) -> String { x.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ") }
        let t = a.str("stripName")
        let p = a.str("plugin")
        guard editLayer, ["Alchemy", "Retro Synth", "Vital"].contains(p),
            !t.isEmpty, t.utf8.allSatisfy({ (32...126).contains($0) }), t == words(t),
            !lowerRow.allSatisfy({ $0.isEmpty })
        else { return false }
        let h = words(fullHeader)
        let prefix = t + " " + p + " "
        guard h.hasPrefix(prefix) else { return false }
        let page = String(h.dropFirst(prefix.count))
        guard page.range(of: #"^(?:Page )?[0-9]{1,4} *(?:/|of) *[0-9]{1,4}$"#, options: .regularExpression) != nil
        else { return false }
        let n = page.split(whereSeparator: { !$0.isNumber }).compactMap { Int($0) }
        return n.count == 2 && n[0] > 0 && n[1] >= n[0]
    }
    func pageFrames(_ a: Obj) throws -> [[UInt8]] {
        guard editLayer, a.str("bank") == bank, a.number("lcdGuard") == Double(lcdGeneration),
            !a.str("project").isEmpty, !a.str("track").isEmpty
        else {
            throw Problem("page_state", "Use a fresh IN layer, unflipped with both LCD rows intact.")
        }
        switch a.str("action") {
        case "instrumentPage":
            guard validInstrumentHeader(a) else {
                throw Problem(
                    "page_header",
                    "The upper row must fully identify track, instrument and current / total page. No layer change was sent."
                )
            }
            return Self.press(0x34)
        case "endPage":
            guard !a.str("ticket").isEmpty else { throw Problem("page_ticket", "Supply the latest page.") }
            return Self.press(0x34)
        case "pageStep":
            let i = a.int("strip") - 1
            let delta = a.int("steps")
            guard !a.str("ticket").isEmpty, (0..<8).contains(i), (-4...4).contains(delta), delta != 0,
                label(i) == a.str("expectedLabel"), !label(i).isEmpty, upperRow.filter({ $0 == label(i) }).count == 1,
                label(i, bottom: true) == a.str("expectedDisplay"), DisplayValue(label(i, bottom: true)) != nil
            else {
                throw Problem("page_target", "Use one unique numeric control and its two exact LCD strings.")
            }
            return [[0xb0, UInt8(0x10 + i), UInt8((delta < 0 ? 64 : 0) + abs(delta))]]
        default: throw Problem("page_action", "Unsupported LCD action.")
        }
    }
}
struct InstrumentLease {
    let page: InstrumentPage
    let name: MCUState
}
extension SurfaceMIDI {
    func instrument(_ a: Obj, client: Int32, lease: inout InstrumentLease?) throws -> Obj {
        let s = try Session()
        func guardTrack() throws {
            s.refresh()
            let w = try s.allowProjectWrite(a, stopRequired: true)
            let map = try Arrangement(w)
            let t = try map.target(a)
            guard s.inputIssue == nil, !s.app.isHidden, s.soleSurfaceProject(w),
                try Toolbar(w).toggle("record") == false,
                t.name == a.str("stripName"), t.selected,
                map.tracks.filter({ $0.selected || $0.name == t.name }).count == 1,
                !["arm", "monitor", "freeze", "protect"].contains(where: { t.controls[$0]?.number == 1 })
            else {
                throw Problem(
                    "page_track", "Require one stopped background project and one uniquely selected unarmed strip.")
            }
        }
        let action = a.str("action")
        let before = snapshot
        let saved = lease
        let name = action == "instrumentPage" ? before : saved?.name
        guard let name, action == "instrumentPage" || saved?.page.permits(a, on: before) == true else {
            throw Problem("page_ticket", "This page changed or expired. Do not reuse its ticket.")
        }
        var request = a
        request["lcdGuard"] = before.lcdGeneration
        let frames = try before.validatedFrames(request)
        try guardTrack()
        try SurfaceService.checkAlive(a, client)
        lease = nil
        try perform(request, expected: frames)
        let change = waitFor(1.45, step: 50) { () -> MCUState? in
            let v = self.snapshot
            guard v.session == before.session, v.editLayer, v.lcdGeneration > before.lcdGeneration else { return nil }
            if action == "endPage" {
                guard v.lcd == name.lcd else { return nil }
            } else if action == "instrumentPage" {
                guard (try? InstrumentPage(a, name: name, value: v)) != nil else { return nil }
            } else {
                guard (try? saved?.page.advanced(a, from: name, to: v)) != nil else { return nil }
            }
            ms(75)
            let check = self.snapshot
            return v.lcdGeneration == check.lcdGeneration && check.editLayer && v.session == check.session
                ? check : nil
        }
        guard let v = change, (try? guardTrack()) != nil else {
            return sent(
                ["action": action, "retryWithoutInspection": false, "displayMayHaveChanged": true],
                "One control command was sent. Inspect the surface. Do not repeat or guess the LCD mode.")
        }
        if action == "endPage" {
            return verified(["header": v.fullHeader, "bank": v.bank], "Original instrument Name display restored.")
        }
        let page = try InstrumentPage(a, name: name, value: v)
        lease = InstrumentLease(page: page, name: name)
        return verified(
            page.result(v),
            action == "instrumentPage"
                ? "Matched both display modes and the selected track."
                : "Only the intended numeric screen field changed, in the requested direction.")
    }
}
