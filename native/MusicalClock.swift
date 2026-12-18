import AppKit

/// Read Logic's own ruler thumb. The calibrated format is 32.32 Logic ticks,
/// origin 38,400, with 960 ticks per quarter. A different range is not guessed.
struct MusicalClock {
    static let unit: Double = 4_294_967_296
    static let zero: Double = 38400 * unit
    let thumb: Element, raw: Double, maximum: Double, document: String, display: String
    var tick: Int { Int(floor((raw - Self.zero) / Self.unit)) }
    var token: String { "time_" + hashKey(document, String(raw.bitPattern), String(maximum.bitPattern)) }
    var info: Obj {
        [
            "ppq": 960, "absoluteTick": tick, "subTick": (raw - Self.zero) / Self.unit - Double(tick),
            "display": display, "positionToken": token, "limitTick": Int((maximum - Self.zero) / Self.unit),
        ]
    }
    init(_ w: Window) throws {
        guard let ruler = try Arrangement(w).ruler else { throw Problem("tick_ruler", "Expose a musical ruler.") }
        let items = ruler.all(3, limit: 100) {
            $0.role == "AXValueIndicator" && $0.subrole == "AXTimeline"
                && matches($0.desc, ["播放头缩略图", "Playhead Thumb", "Playhead", "播放头"])
        }
        guard items.count == 1, let item = items.first, item.canSet(),
            let lo = decimal(item.raw("AXMinValue")), let hi = decimal(item.raw("AXMaxValue")),
            let at = item.number, lo == Self.zero, hi <= Self.unit * Double(1 << 30), hi > lo, at >= lo, at <= hi,
            at.isFinite
        else {
            throw Problem("tick_ruler", "Unsupported ruler format or project origin. No geometry fallback.")
        }
        thumb = item
        display = item.vd
        raw = at
        maximum = hi
        document = w.projectRef
    }
    func change(to n: Int, in w: Window, session: Session, coarse: Bool = false) throws -> MusicalClock {
        let fresh = try MusicalClock(w)
        guard fresh.token == token, n >= 0, Self.zero + Double(n) * Self.unit <= maximum,
            let bar = try? Toolbar(w), bar.toggle("play") == false, bar.toggle("record") == false
        else {
            throw Problem("tick_changed", "Playhead, range or transport changed. Re-read first.")
        }
        func guardIdle() throws {
            guard session.inputIssue == nil, !session.app.isHidden, !session.app.isTerminated,
                w.projectRef == document, bar.toggle("play") == false, bar.toggle("record") == false
            else {
                throw Problem("tick_changed", "User activity, recording, transport or project changed.")
            }
        }
        var cursor = fresh
        if coarse && abs(n - tick) > 960 {
            let clock = bar.snapshot()
            let parts = clock.str("meter").split(separator: "/").compactMap { Int($0) }
            guard parts.count == 2, parts[0] > 0, parts[1] > 0, 3840 % parts[1] == 0 else {
                throw Problem("tick_meter", "Read the current time signature.")
            }
            let beatTicks = 3840 / parts[1]
            let barTicks = parts[0] * beatTicks
            let pos: Obj = ["bar": n / barTicks + 1, "beat": (n % barTicks) / beatTicks + 1]
            try guardIdle()
            guard try bar.setPosition(pos).str("status") == "verified" else {
                throw Problem("tick_position", "Check the LCD position.")
            }
            cursor = try MusicalClock(w)
        }
        guard abs(cursor.tick - n) <= 3840 else {
            throw Problem("tick_span", "Meter changes require seeking the nearby bar first.")
        }
        // This control advances one tick per write, retaining a fractional
        // sample offset. Never assume that the requested raw number was set.
        var at = cursor.raw
        let until = ProcessInfo.processInfo.systemUptime + 10
        for i in 0..<abs(n - cursor.tick) {
            if i % 16 == 0 { try guardIdle() }
            let next = at + (n > cursor.tick ? Self.unit : -Self.unit)
            guard ProcessInfo.processInfo.systemUptime < until, cursor.thumb.number == at else {
                throw Problem("tick_moved", "Playhead changed during the fine seek. Inspect before continuing.")
            }
            try cursor.thumb.set(NSNumber(value: Int64(next)))
            guard let got = cursor.thumb.number, abs(got - next) < 0.001 * Self.unit else {
                throw Problem("tick_step", "Unexpected ruler step. Re-read the position before continuing.")
            }
            at = got
        }
        try guardIdle()
        let check = try MusicalClock(w)
        guard check.tick == n, check.document == document else {
            throw Problem(
                "tick_unreached", "Location not confirmed. Do not replay.", ["actual": check.info, "before": info])
        }
        return check
    }
}
extension Session {
    func seekTick(_ args: Obj) throws -> Obj {
        let w = try allowProjectWrite(args, stopRequired: true)
        let clock = try MusicalClock(w)
        let n = args.int("absoluteTick", -1)
        guard args.flag("confirm"), n >= 0, n < 1 << 30, args.str("positionToken") == clock.token,
            soleSurfaceProject(w), !w.temporaryProject, inputIssue == nil, !app.isHidden
        else {
            throw Problem(
                "tick_guard",
                "Use current positionToken in a named stopped project and confirm an absolute tick.")
        }
        let next = try clock.change(to: n, in: w, session: self, coarse: true)
        refresh()
        guard try checkProject(args).key == w.key, inputIssue == nil, modalWindow == nil,
            try MusicalClock(w).tick == n
        else {
            throw Problem("tick_review", "Project or playhead changed after the write.")
        }
        return verified(
            ["before": clock.info, "after": next.info, "position": try Toolbar(w).snapshot()],
            "Exact project-relative 960 PPQ position re-read twice from Logic's ruler.")
    }
}
