import AppKit
import CoreMIDI
import CryptoKit
import Foundation

/// A small, named set of control assignments, separate from the channel-16
/// Scripter macros. No arbitrary messages, keyboard shortcuts or menu paths.
struct EditBinding {
    let operation: String, cc: UInt8, zh: String, en: String
    init(_ op: String, _ cc: UInt8, _ zh: String, _ en: String) {
        self.operation = op
        self.cc = cc
        self.zh = zh
        self.en = en
    }
    static let all: [Self] = [
        .init("duplicate", 102, "重复片段/单元格/事件", "Repeat Regions/Cells/Events"),
        .init("split", 103, "在播放头位置拆分片段/事件", "Split Regions/Events at Playhead Position"),
        .init(
            "moveToPlayhead", 104, "将片段/事件移到播放头位置 (Pickup Clock)",
            "Move Region/Event to Playhead Position (Pickup Clock)"),
        .init("trimStart", 105, "将片段开头修剪到播放头位置", "Trim Region Start to Playhead Position"),
        .init("trimEnd", 106, "将片段结尾修剪到播放头位置", "Trim Region End to Playhead Position"),
        .init("duplicateTrack", 107, "使用重复设置新建轨道", "New Track with Duplicate Settings"),
        .init("duplicateContents", 108, "使用重复设置和内容新建轨道", "New Track with Duplicate Settings and Content"),
        .init("nameFromTrack", 109, "按轨道名称给片段/单元格命名", "Name Regions/Cells by Track Name"),
        .init("captureMIDI", 110, "闪回采集为录音", "Flashback Capture as Recording"),
        .init("newInstrument", 111, "新建软件乐器轨道", "New Software Instrument Track"),
        .init("newAudio", 112, "新音频轨道", "New Audio Track"),
        .init("sameInstrument", 113, "使用同一个通道条/乐器新建轨道", "New Track with Same Channel Strip/Instrument"),
        .init("nextInstrument", 114, "使用下一个通道/乐器新建轨道", "New Track with Next Channel/Instrument"),
        .init("folderStack", 115, "创建文件夹堆栈", "Create Folder Stack"),
        .init("summingStack", 116, "创建总和堆栈", "Create Summing Stack"),
        .init("flattenStack", 117, "展平堆栈", "Flatten Stack"),
        .init("deleteEmptyTrack", 118, "删除轨道", "Delete Track"),
    ]
    static func find(_ op: String) throws -> Self {
        guard let match = all.first(where: { $0.operation == op }) else {
            throw Problem("edit_operation", "Unknown named edit.")
        }
        return match
    }
    var clip: Bool {
        ["duplicate", "split", "moveToPlayhead", "trimStart", "trimEnd", "nameFromTrack"].contains(operation)
    }
    var message: [UInt8] { [0xbe, cc, 127] }
    var info: Obj {
        [
            "operation": operation, "label": zh, "english": en, "channel": 15, "controller": cc, "value": 127,
            "clipRequired": clip,
        ]
    }
    func recognizes(_ name: String) -> Bool {
        var aliases = [zh, en]
        if operation == "captureMIDI" { aliases.append("Capture as Recording") }
        return aliases.contains { name == $0 }
    }
    func route(_ s: Session, _ a: Obj) throws -> LogicEndpoint {
        let ports = LogicEndpoint.available()
        guard ports.count == 1, let ep = ports.first, ep.key == a.str("destination") else {
            throw Problem(
                "mapping_port",
                "Read the single Logic virtual input via logic_mapping catalog. No external or broadcast MIDI.")
        }
        return ep
    }
    func signature(_ s: Session, _ a: Obj) throws -> String {
        let ep = try route(s, a)
        guard recognizes(a.str("expectedTitle")) else {
            throw Problem("mapping_title", "Use the exact user-confirmed command name in the named map.")
        }
        // Detect changes only. Never parse, edit or install a controller preferences file.
        let file = fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/Preferences/com.apple.logic.pro.cs")
        let config: String
        if fm.fileExists(atPath: file.path) {
            let values = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
            guard values.isRegularFile == true, values.isSymbolicLink != true,
                (values.fileSize ?? Int.max) <= 16 * 1024 * 1024
            else {
                throw Problem("mapping_config", "Cannot check the saved controller configuration.")
            }
            config = studioDigest(try Data(contentsOf: file))
        } else {
            config = "no-saved-preferences"
        }
        return "map_"
            + hashKey(a.str("project"), s.processStamp, ep.key, config, operation, String(cc), a.str("expectedTitle"))
    }
    func check(_ s: Session, _ a: Obj) throws {
        guard a.flag("learned"), a.str("route") == "assignment", !a.str("binding").isEmpty,
            try signature(s, a) == a.str("binding")
        else {
            throw Problem(
                "mapping_changed",
                "Verify the one-time Logic assignment and attest it again for this project and port.")
        }
    }
    func transmit(to destination: MIDIEndpointRef) throws {
        var client = MIDIClientRef()
        var port = MIDIPortRef()
        guard MIDIClientCreateWithBlock("Logic Pilot Assignments" as CFString, &client, nil) == noErr else {
            throw Problem("mapping_client", "Cannot open CoreMIDI.")
        }
        defer { MIDIClientDispose(client) }
        guard MIDIOutputPortCreate(client, "Logic Pilot Assignment" as CFString, &port) == noErr else {
            throw Problem("mapping_client", "Cannot open a MIDI output port.")
        }
        defer { MIDIPortDispose(port) }
        try ControlMode.checkCooperation()
        Dispatch.mark("assigned CC " + operation)
        try surfaceSend(message, port: port, to: destination)
        ms(25)
    }

    static func catalog(_ a: Obj) -> Obj {
        let entries = (try? CommandCatalog.cached(["limit": 1]))
        let controls = all.filter { a.str("operation").isEmpty || $0.operation == a.str("operation") }
        return observed(
            compact([
                "assignments": controls.map(\.info), "destinations": LogicEndpoint.available().map(\.item),
                "cachedCommandCount": entries?["commands"], "automaticallyLearned": false,
                "scope":
                    "Assign one button to the matching command in Logic first. Channel 15 CC 102–118, one value 127, no release. Review conflicts. A keyboard command cache is not a MIDI binding.",
            ]))
    }
}
extension Session {
    func mapping(_ a: Obj) throws -> Obj {
        let cmd = try EditBinding.find(a.require("operation"))
        let w = try allowProjectWrite(a, stopRequired: true, main: false)
        guard a.flag("confirm"), soleSurfaceProject(w), !app.isHidden, try Toolbar(w).toggle("record") == false else {
            throw Problem("mapping_guard", "Confirm one stopped project and a named operation.")
        }
        let ep = try cmd.route(self, a)
        let signature = try cmd.signature(self, a)
        if a.str("action") == "attest" {
            guard a.flag("learned"), front?.key == w.key, !winList.contains(where: CommandCatalog.isEditor) else {
                throw Problem("mapping_assignment", "Verify the routing and close Learn mode before attesting it.")
            }
            return observed([
                "binding": signature, "project": w.projectRef, "assignment": cmd.info, "destination": ep.key,
                "userDeclared": true,
                "scope":
                    "User-declared assignment. Logic does not publish a live mapping readback here. Recheck the result of every edit.",
            ])
        }
        guard a.str("action") == "learn", a.flag("learning"), let editor = front, CommandCatalog.isEditor(editor),
            let table = editor.element.find(4, limit: 160, { $0.role == "AXOutline" })
        else {
            throw Problem(
                "learn_window",
                "Use the existing Key Command Assignments window with only the requested command selected and Learn active. This tool does not open it."
            )
        }
        let selection = table.elements("AXSelectedRows")
        let names = ["学习新分配", "学习新分配…", "学习新的分配", "Learn New Assignment", "Learn New Assignment…"]
        let learned = editor.element.all(
            7, limit: 900, descend: { !["AXOutline", "AXList", "AXTable"].contains($0.role) },
            {
                ["AXCheckBox", "AXButton"].contains($0.role) && matches($0.label, names) && $0.number == 1
            })
        let title = selection.first?.children.first?.children.first?.string("AXValue") ?? ""
        guard learned.count == 1, selection.count == 1,
            title == a.str("expectedTitle") || title == a.str("expectedTitle") + " *"
        else {
            throw Problem(
                "learn_unconfirmed", "No unique selected command and visible active Learn control. No message sent.")
        }
        try assertWindow(editor)
        guard learned[0].number == 1, table.elements("AXSelectedRows").count == 1,
            table.elements("AXSelectedRows").first?.same(selection[0]) == true,
            try cmd.signature(self, a) == signature
        else {
            throw Problem("learn_changed", "Assignment or routing changed.")
        }
        try cmd.transmit(to: ep.ref)
        return sent(
            ["assignment": cmd.info, "destination": ep.key, "retryWithoutInspection": false],
            "One Learn pulse accepted by CoreMIDI. Check the actual assignment in Logic, turn Learn off and attest separately."
        )
    }
}
