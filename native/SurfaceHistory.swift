import Foundation

/// A single direct hardware Undo/Redo is bound to an observed project, time,
/// current menu titles and the live controller session. Consume before sending.
/// A generic title cannot identify a particular edit.
struct SurfaceHistoryTicket {
    let token: String, project: String, session: String, fingerprint: String
    let issued: Double
    static let lifetime = 30.0
    init(project: String, session: String, items: Obj, now: Double) {
        token = "history_" + UUID().uuidString
        self.project = project
        self.session = session
        fingerprint = Self.signature(items)
        issued = now
    }
    static func signature(_ items: Obj) -> String {
        let parts = ["undo", "redo"].map { key -> String in
            guard let item = items[key] as? Obj else { return "-" }
            return hashKey(item.strings("path").joined(separator: "/"), String(item.flag("enabled")))
        }
        return hashKey(parts[0], parts[1])
    }
    static func generic(_ title: String) -> Bool {
        let s = norm(title).trimmingCharacters(in: CharacterSet(charactersIn: ":："))
        return ["undo", "redo", "撤销", "还原", "重做", "復原", "回復", "重作", "重做上次操作", "撤銷"].contains(s)
    }
    func check(_ args: Obj, items: Obj, currentSession: String, now: Double) throws {
        let action = args.str("action")
        guard ["undo", "redo"].contains(action), args.flag("confirm"), args.str("ticket") == token,
            args.str("project") == project, session == currentSession, args.str("session") == session,
            now >= issued, now - issued < Self.lifetime, Self.signature(items) == fingerprint,
            let item = items[action] as? Obj, item.flag("enabled"),
            let title = item.strings("path").last, !title.isEmpty, args.str("expectedTitle") == title
        else {
            throw Problem(
                "history_changed", "Refresh the visible history titles and the single-use ticket before continuing.")
        }
        if Self.generic(title) && !args.flag("confirmLast") {
            throw Problem(
                "generic_history",
                "Logic did not identify this edit. Use confirmLast=true only if authorized to undo or redo the most recent step, whatever it is."
            )
        }
    }
}

extension Session {
    func backgroundHistory(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        if action == "list" {
            var items = try history(args)
            guard let state = try? SurfaceService.handle(["action": "status"]), state.flag("linkFresh"),
                state.flag("historyTickets"), let project = projectKey
            else {
                items["backgroundReady"] = false
                items["scope"] =
                    "Menu observation only. A fresh compatible surface owner is needed for direct undo/redo. No foreground fallback."
                return items
            }
            let reply = try SurfaceService.request([
                "action": "historyList", "session": state.str("session"), "project": project,
            ])
            if reply.str("status") == "observed" { return reply }
            items["backgroundReady"] = false
            items["reason"] = reply["code"]
            return items
        }
        guard ["undo", "redo"].contains(action), args.flag("confirm"), !args.str("session").isEmpty,
            !args.str("ticket").isEmpty, !args.str("expectedTitle").isEmpty
        else {
            throw Problem(
                "history_ticket",
                "Use logic_history list for the exact title, session and single-use ticket. No menu opened.")
        }
        _ = try checkProject(args)
        let state = try SurfaceService.handle(["action": "status"])
        guard state.flag("linkFresh"), state.flag("historyTickets"), args.str("session") == state.str("session")
        else {
            throw Problem(
                "history_unavailable",
                "The connected port owner does not support guarded history or its feedback is stale.")
        }
        if args["expectedLayout"] == nil && args["resultLayout"] == nil {
            return try SurfaceService.request(args, write: true)
        }
        let start = try args.require("expectedLayout")
        let end = try args.require("resultLayout")
        let scene = try EditScene(self, args)
        try scene.guardWrite(self, args)
        guard scene.layout.key == start, start != end, end.hasPrefix("layout_") else {
            throw Problem("history_layout", "The visible arrangement no longer matches this edit's receipt.")
        }
        var out = try SurfaceService.request(args, write: true)
        guard ["verified", "unverified"].contains(out.str("status")) else { return out }
        out["expectedLayout"] = start
        out["resultLayout"] = end
        let result = waitFor(1.4, step: 110) { () -> String? in
            guard let next = try? EditScene(self, args), self.modalWindow == nil, self.windowsAccessible,
                self.inputIssue == nil, next.layout.key == end
            else { return nil }
            return next.layout.key
        }
        out["layoutVerified"] = result != nil
        out["retryWithoutInspection"] = false
        if result != nil {
            return verified(
                out,
                "The visible arrangement after one hardware history operation matches the requested layout. Check hidden and note-level edits separately."
            )
        }
        return sent(
            out,
            "The history operation was dispatched once. Required layout was not confirmed. Inspect without repeating."
        )
    }
}

extension SurfaceMIDI {
    func performHistory(_ a: Obj, client: Int32, ticket: inout SurfaceHistoryTicket?) throws -> Obj {
        let action = try a.require("action")
        let before = snapshot
        guard before.paired, before.session == a.str("session"),
            (before.now - before.last) * 1000 < Double(SurfaceComparison.lifetimeMs)
        else {
            throw Problem("surface_stale", "Read a fresh control surface status.")
        }
        let s = try Session()
        func settled() throws -> Obj {
            s.refresh()
            let w = try s.allowProjectWrite(a, stopRequired: true)
            guard s.soleSurfaceProject(w), try Toolbar(w).toggle("record") == false else {
                throw Problem("history_project", "One accessible, stopped project required.")
            }
            return try s.history(["action": "list"])
        }
        var items = try settled()
        if action == "historyList" {
            let next = SurfaceHistoryTicket(
                project: a.str("project"), session: before.session, items: items, now: before.now)
            ticket = next
            items["ticket"] = next.token
            items["session"] = before.session
            items["project"] = next.project
            items["expiresInSeconds"] = SurfaceHistoryTicket.lifetime
            items["backgroundReady"] = true
            items["scope"] =
                "One hardware command only. A generic undo/redo label does not say which edit will be affected. Verify actual project content afterward."
            return items
        }
        guard let approval = ticket, approval.token == a.str("ticket") else {
            throw Problem("history_ticket", "History request expired or was already used.")
        }
        try approval.check(a, items: items, currentSession: before.session, now: before.now)
        let commands = try before.validatedFrames(a)
        let final = try settled()
        try approval.check(a, items: final, currentSession: snapshot.session, now: before.now)
        try SurfaceService.checkAlive(a, client)
        ticket = nil
        try perform(a, expected: commands)
        let opposite = action == "undo" ? "redo" : "undo"
        let after = waitFor(1.6, step: 120) { () -> Obj? in
            guard let values = try? settled(), self.snapshot.session == before.session,
                (values[opposite] as? Obj)?.flag("enabled") == true,
                SurfaceHistoryTicket.signature(values) != approval.fingerprint
            else { return nil }
            return values
        }
        let data = compact([
            "action": action, "project": approval.project, "messages": commands.count, "before": final,
            "after": after,
            "retryWithoutInspection": false, "contentVerified": false,
        ])
        if after != nil {
            return verified(
                data,
                "Observed a different history state and an enabled reverse command. Check the intended edit independently."
            )
        }
        return sent(
            data,
            "Hardware command sent once. History did not distinguish the result. Do not repeat without inspection.")
    }
}
