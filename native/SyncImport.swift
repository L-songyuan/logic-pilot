import CryptoKit
import Foundation

extension Session {
    // Always enter via Logic's File > Import command. Never open an interchange
    // file as a different project. Do not answer secondary prompts or save.
    func importTimeline(_ args: Obj) throws -> Obj {
        try ControlMode.requireInteractive("First timeline import")
        guard args.str("action") == "import", args.flag("confirm") else {
            throw Problem("sync_confirmation", "Explicit import confirmation is required.")
        }
        let target = try allowProjectWrite(args, stopRequired: true)
        guard soleSurfaceProject(target), !target.temporaryProject, try Toolbar(target).toggle("record") == false,
            target.element.ref("AXCloseButton")?.bool("AXEdited") == false
        else {
            throw Problem("sync_project", "Use a single named, saved project with no pending changes or playback.")
        }
        guard try Archive.matches(args.require("checkpoint"), target) else {
            throw Problem("checkpoint_changed", "Make a fresh checkpoint of this target before import.")
        }
        let file = try fileURL(args.require("path"), suffixes: ["fcpxml"])
        let digest = try args.require("expectedSHA")
        func verifyFile() throws {
            guard file.lastPathComponent == "Timeline.fcpxml",
                let size = try file.resourceValues(forKeys: [.fileSizeKey]).fileSize, size < 262145
            else { throw Problem("sync_timeline", "Not a staged timeline.") }
            let bytes = try Data(contentsOf: file)
            guard VitalWorkbench.sha(bytes) == digest else {
                throw Problem("sync_changed", "The XML changed. No further input sent.")
            }
        }
        try verifyFile()
        let item = try menuNamed([["文件", "File"], ["导入", "Import"], ["Final Cut Pro XML"]])
        refresh()
        let current = try allowProjectWrite(args, stopRequired: true)
        guard current.key == target.key, soleSurfaceProject(current), try Toolbar(current).toggle("record") == false,
            current.element.ref("AXCloseButton")?.bool("AXEdited") == false
        else { throw Problem("project_changed", "Recheck the destination.") }
        try runMenu(item)
        guard
            let panel = waitFor(
                2.5, step: 100,
                { () -> Window? in
                    self.refresh()
                    return self.front?.element.identifier == "open-panel" ? self.front : nil
                })
        else {
            return sent(
                ["path": file.path, "retryWithoutInspection": false],
                "Import command requested. Inspect the current window first.")
        }
        guard projectKey == target.projectRef else {
            throw Problem("sync_project", "Target changed after opening the chooser.")
        }
        try verifyFile()
        let receipt = try files(
            [
                "action": "open", "project": target.projectRef, "window": panel.key, "path": file.path,
                "confirm": true,
            ], fromImportMenu: true)
        ms(350)
        refresh()
        return sent(
            ["filePanelStatus": receipt.str("status"), "path": file.path, "retryWithoutInspection": false],
            "Check any Logic prompts and verify new track and region identities. No save was attempted.")
    }
}
