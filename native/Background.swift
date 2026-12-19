import AppKit
import Foundation

/// The bridge enforces this policy on every invocation. Even an older connected
/// MCP client cannot activate Logic or post a global event with default settings.
enum ControlMode {
    // Watching Logic is not a takeover. Sample input only while Logic itself
    // is frontmost. Never record keys, cursor locations or other apps' data.
    static func inputIssue(front: Bool, pointerDown: Bool, role: String, editable: Bool) -> String? {
        guard front else { return nil }
        if pointerDown { return "pointer_down" }
        if role.hasPrefix("AXMenu") || ["AXSheet", "AXDialog", "AXPopover"].contains(role) {
            return "menu_tracking"
        }
        if editable && ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role) {
            return "text_editing"
        }
        return nil
    }
    static func inputIssue(focus: Element?) -> String? {
        let role = focus?.role ?? ""
        return inputIssue(
            front: true, pointerDown: NSEvent.pressedMouseButtons != 0, role: role,
            editable: ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"].contains(role)
                && focus?.canSet() == true)
    }
    static func checkCooperation(force: Bool = false) throws {
        guard !interactive, force || ProcessInfo.processInfo.environment["LOGIC_PILOT_COOPERATE"] == "1",
            let app = NSWorkspace.shared.frontmostApplication, app.bundleIdentifier == logicBundle
        else { return }
        let root = Element(AXUIElementCreateApplication(app.processIdentifier))
        if let issue = inputIssue(focus: root.ref("AXFocusedUIElement")) {
            throw Problem(
                "user_input", "Finish the current gesture or text edit in Logic, then refresh the target.",
                ["reason": issue])
        }
    }
    static func checkDispatch(_ op: String, _ args: Obj) throws {
        let action = args.str("action")
        guard allowed[op]?.contains(action) == true else { return }
        if ["surface", "transport"].contains(op) && action == "stop" { return }
        if op == "live_midi" && action == "release" { return }
        if op == "project" && ["revokeSwitch", "checkpoint"].contains(action) { return }
        if [
            "master", "template", "production", "session", "score", "mix", "listen", "vital", "patch", "midi",
            "arrange", "progress", "dictionary",
        ].contains(op) {
            return
        }
        try checkCooperation(force: true)
    }
    static let interactive = ProcessInfo.processInfo.environment["LOGIC_PILOT_INTERACTIVE"] == "1"
    static let name = interactive ? "interactive" : "background"
    static let read: [String: Set<String>] = [
        "diagnostics": ["status", "summary", "events"],
        "transcription": ["offer", "route", "status", "history", "detail"],
        "transcriptionAudio": ["compare"],
        "master": ["status", "preview", "restorePreview"],
        "project": ["switchStatus"],
        "session": ["pulse", "open", "read", "page", "delta", "preview", "detail", "resume", "close"],
        "production": [
            "workflow", "storage", "previewArchive", "previewCleanup", "previewRestore", "plan", "preview", "resume",
            "audit", "feedback", "previewDelivery",
        ],
        "dictionary": ["logic", "effects", "units", "operations", "presets"],
        "score": [
            "inspect", "events", "parameters", "automation", "compare", "preview", "verify", "verifyVersion",
            "readBatch",
        ],
        "workspace": ["suggest", "previewLinks", "status", "history", "check", "preview", "previewRestore"],
        "template": ["standard", "inspect", "blueprint", "preview", "previewInstance", "compare", "previewDirect"],
        "edit": ["inspect", "preview"], "mapping": ["catalog"],
        "match": ["fit", "recommend"], "ear": ["challenge", "answer", "summary"], "mix": ["preview", "suggest"],
        "reference": ["inspect", "compare"], "listen": ["preview", "blind", "reveal"],
        "hear": ["status", "planSet"], "sample": ["status"],
        "curve": ["read", "preview"], "automation": ["inspect", "compare"], "arrange": ["inspect", "preview"],
        "sync": ["preview", "inspect", "verify"], "progress": ["status", "check"],
        "patch": ["fields", "preview"], "rack": ["list", "read", "preview", "previewRestore"],
        "vital": ["render", "refine"],
        "synth": [
            "list", "parameters", "presets", "bindings", "inspectPreset", "comparePresets", "snapshot", "preview",
        ],
        "midi_fx": ["list", "read", "wait"], "au": ["list", "read", "wait", "meter"],
        "surface": ["status", "compare"],
        "midi": ["read"], "notes": ["capture", "compare", "previewSync", "previewPatch"], "transport": ["get"],
        "tracks": ["list"],
        "regions": ["list"], "mixer": ["list"],
        "plugins": ["windows", "parameters", "snapshot", "preview"], "menu": ["list"],
        "commands": ["search", "cached"],
        "history": ["list"], "events": ["list", "capture", "previewInsert", "previewDelete", "previewSequence"],
        "live_midi": ["ports"],
        "batch": ["preview"],
        "bounce": ["inspect", "status"],
    ]
    static let allowed: [String: Set<String>] = [
        "master": ["prepare", "stage", "discard", "apply", "recover"],
        "transcription": ["plan", "measure", "spot", "review", "decide", "discard", "stop", "export", "delivery"],
        "masterReload": ["apply"],
        "session": ["commit", "checkpoint"],
        "workspace": ["relink", "create", "update", "attach", "apply", "restore", "accept"],
        "template": ["capture", "instantiate", "createDirect"],
        "edit": ["apply", "restore"], "mapping": ["learn", "attest"],
        "hear": ["prepare", "listen", "audition", "forget", "auditionSet", "readTake", "localFile"],
        "mix": ["render"],
        "listen": ["export"],
        "sample": ["sample"],
        "curve": ["apply"], "arrange": ["commit"], "sync": ["stage"],
        "progress": ["bind", "unbind", "begin", "update", "pause", "resume", "finish", "show", "hide"],
        "patch": ["export"], "rack": ["apply", "restore"], "vital": ["export"], "synth": ["apply"],
        "midi_fx": ["set"], "au": ["set"],
        "surface": [
            "start", "disconnect", "sync", "save", "play", "stop", "cycle", "metronome", "mute", "solo", "select",
            "fader", "bank", "panStep", "instrumentStep", "instrumentPage", "pageStep", "endPage", "createMarker",
            "previousMarker", "nextMarker",
        ],
        "midi": ["compose", "transform"], "notes": ["rebuild", "applySync", "applyPatch"],
        "production": ["archive", "cleanup", "restore", "build", "deliver", "probe", "certify"],
        "dictionary": ["probe", "convert"],
        "score": ["commit", "exportMidi"],
        "project": [
            "acknowledgeMissingUnit", "loadVersion", "checkpoint", "hide", "save", "authorizeSwitch", "revokeSwitch",
        ],
        "history": ["undo", "redo"],
        "tracks": [
            "volume", "pan", "mute", "solo", "select", "stack", "protect", "power", "freeze", "arm", "monitor",
        ],
        "regions": ["select", "move"], "batch": ["apply"],
        "transport": [
            "stop", "play", "tempo", "seek", "seekTick", "cycle", "countIn", "metronome", "panel", "range",
            "locators",
        ],
        "plugins": ["set", "apply"], "mixer": ["volume", "pan", "level", "bypass", "automation"],
        "events": ["set", "audition", "insert", "delete", "applySequence"],
        "ui": ["set", "select", "increment", "decrement"],
        "live_midi": ["notes", "cc", "program", "pressure", "bend", "target", "targetRamp", "release"],
    ]
    static func blocked(_ reason: String) -> Problem {
        Problem(
            "background_only", reason,
            [
                "mode": "background", "activated": false,
                "fallback": "No automatic foreground fallback. Use an exposed control or prepare the file offline.",
            ])
    }
    static func policy(_ op: String, _ args: Obj) throws {
        if interactive { return }
        let action = args.str("action")
        if ["doctor", "state", "snapshot", "inspect", "screen", "dialog", "audio", "library", "package", "mode"]
            .contains(op)
        {
            return
        }
        if read[op]?.contains(action) == true { return }
        guard allowed[op]?.contains(action) == true else {
            throw blocked(
                "\(op).\(action) could open or raise UI, change focus, or depend on foreground input. No operation sent."
            )
        }
        if (["transport", "surface"].contains(op) && action == "play") || (op == "live_midi" && action != "release") {
            guard args.flag("allowSound") else {
                throw blocked(
                    "This operation may produce audio. Explicit playback/monitoring intent and allowSound=true are required."
                )
            }
        }
    }
    static func requireInteractive(_ feature: String) throws {
        guard interactive else { throw blocked("\(feature) is unavailable in background mode.") }
    }
    static func status() -> Obj {
        let instance = Session.running.first
        return observed(
            compact([
                "mode": name, "logicRunning": instance != nil, "logicFrontmost": instance?.isActive,
                "hidden": instance?.isHidden, "postsGlobalInput": interactive, "canActivate": interactive,
                "backgroundActions": allowed.mapValues { $0.sorted() },
                "readActions": read.mapValues { $0.sorted() },
                "offline": [
                    "diagnostics", "audio", "ear", "match", "patch", "template", "mix", "listen", "reference",
                    "package", "library",
                    "midi",
                    "automation",
                    "arrange",
                    "commands.cached",
                    "live_midi.ports", "synth.list",
                    "synth.parameters", "synth.presets", "synth.bindings", "synth.inspectPreset",
                    "synth.comparePresets", "vital",
                ],
                "conditions": [
                    "Hidden controls cannot be assumed available.",
                    "Viewing Logic is allowed. Active gestures, text entry, modal dialogs and conflicting edits block writes.",
                    "MCU ports are optional. First discovery may open Logic’s setup window. An active port alone does not prove pairing.",
                    "Pilot Bridge commands address its own instances only, across all local hosts.",
                    "Range uses the visible custom LCD or trusted whole-bar geometry, with no popup fallback.",
                    "Live MIDI and playback require explicit sound permission.",
                    "Renaming is interactive because the inline editor can unhide Logic.",
                ],
                "scope":
                    "Read tools and the listed direct operations. Never brings Logic forward in background mode. Installed UI-dependent workflows are isolated from the silent path.",
            ]))
    }
    static func checkElement(_ e: Element, action: String) throws {
        if interactive { return }
        guard !["AXRaise", "AXShowMenu", "AXShowAlternateUI"].contains(action),
            !["AXMenu", "AXMenuBarItem", "AXMenuItem", "AXMenuButton", "AXPopUpButton"].contains(e.role),
            !["AXCloseButton", "AXMinimizeButton", "AXFullScreenButton"].contains(e.subrole)
        else {
            throw blocked("Menu, window and popup actions require interactive mode.")
        }
    }
}

/// Sample only Logic's own state. Do not inspect other apps' windows or users' input.
final class VisibilitySample {
    let pid: pid_t, active: Bool, hidden: Bool
    private var tokens = [NSObjectProtocol]()
    private var activated = 0, unhidden = 0
    private let lock = NSLock()
    private func got(_ notification: Notification) {
        guard let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication,
            app.processIdentifier == pid
        else { return }
        lock.lock()
        if notification.name == NSWorkspace.didActivateApplicationNotification { activated += 1 }
        if notification.name == NSWorkspace.didUnhideApplicationNotification { unhidden += 1 }
        lock.unlock()
    }
    init?() {
        guard let app = Session.running.first else { return nil }
        pid = app.processIdentifier
        active = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        hidden = app.isHidden
        for name in [NSWorkspace.didActivateApplicationNotification, NSWorkspace.didUnhideApplicationNotification] {
            tokens.append(
                NSWorkspace.shared.notificationCenter.addObserver(forName: name, object: nil, queue: nil) {
                    [weak self] event in self?.got(event)
                })
        }
    }
    deinit { for token in tokens { NSWorkspace.shared.notificationCenter.removeObserver(token) } }
    static func changed(
        initialActive: Bool, afterActive: Bool, initialHidden: Bool, afterHidden: Bool, activations: Int, unhides: Int
    ) -> Bool {
        (!initialActive && (afterActive || activations > 0)) || (initialHidden && (!afterHidden || unhides > 0))
    }
    func annotate(_ result: inout Obj) {
        // Native operations are short lived. Drain pending notifications before
        // the bridge exits, without retaining information about any other app.
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.014))
        guard let after = Session.running.first, after.processIdentifier == pid else { return }
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
        lock.lock()
        let count = activated
        let shows = unhidden
        lock.unlock()
        result["interaction"] =
            [
                "mode": ControlMode.name, "frontBefore": active, "frontAfter": front,
                "activations": count, "unhiddenEvents": shows,
                "hiddenBefore": hidden, "hiddenAfter": after.isHidden,
            ] as Obj
        if !ControlMode.interactive
            && Self.changed(
                initialActive: active, afterActive: front, initialHidden: hidden, afterHidden: after.isHidden,
                activations: count, unhides: shows)
        {
            result["priorStatus"] = result["status"]
            result["status"] = "uncertain"
            result["code"] = "visibility_changed"
            result["message"] =
                "Logic's foreground or hidden state changed. Pause and inspect the project before any further action."
            result["retryWithoutInspection"] = false
        }
    }
}
