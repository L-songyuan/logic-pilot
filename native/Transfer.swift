import AppKit
import Foundation

extension Session {
    func transfer(_ args: Obj) throws -> Obj {
        let action = try args.require("action")
        let path = try args.require("path")
        guard args.flag("confirm") else {
            throw Problem("confirmation_required", "A project transfer requires confirm=true.")
        }
        let w = try allowProjectWrite(args, stopRequired: true)
        let isImport = action == "importMidi" || action == "importAudio"
        let isSMF = ["importMidi", "exportMidi", "exportSelectionMidi"].contains(action)
        let formats = isSMF ? ["mid", "midi"] : isImport ? audioSuffixes : ["logicx"]
        let file = isImport ? try fileURL(path, suffixes: formats) : try outputURL(path)
        guard formats.contains(file.pathExtension.lowercased()) else {
            throw Problem("wrong_format", "Choose the correct file extension.", ["allowed": formats])
        }
        let layout = try Arrangement(w)
        let before = try layout.regions()
        if action == "exportSelectionMidi" && !before.contains(where: { $0.selected && $0.kind == "midi" }) {
            throw Problem("selection_required", "Select at least one MIDI region before export.")
        }
        guard
            ["importAudio", "importMidi", "exportMidi", "exportSelectionMidi", "saveAs", "saveCopy"].contains(action)
        else { throw Problem("unsupported_transfer", "Choose a supported transfer.") }
        let request = try project(args)
        let id = isImport ? "open-panel" : "save-panel"
        let ready = waitFor(2.1, step: 120) { () -> Window? in
            self.refresh()
            return self.front?.element.identifier == id ? self.front : nil
        }
        guard let panel = ready else {
            return sent(
                ["path": file.path, "menuResult": request, "after": overview()],
                "No standard file panel appeared. Inspect Logic; no text was entered.")
        }
        if !isImport
            && !["保存", "另存为", "导出", "Save", "Save As", "Export", "Save MIDI File as", "存储", "存储为"].contains(where: {
                norm(panel.title).hasPrefix(norm($0))
            })
        {
            return sent(
                ["path": file.path, "after": overview()],
                "Unexpected save dialog. Inspect it and use logic_files directly.")
        }
        let receipt = try files(
            [
                "window": panel.key, "project": try args.require("project"), "action": isImport ? "open" : "save",
                "path": file.path, "confirm": true,
            ], fromImportMenu: isImport)
        var d: Obj = ["action": action, "path": file.path, "filePanelStatus": receipt.str("status")]
        if isImport {
            let start = ProcessInfo.processInfo.systemUptime
            var added = [Region]()
            var count = 0
            repeat {
                refresh()
                guard projectKey == args.str("project"), let now = arrange, modalWindow == nil else { break }
                guard let current = try? Arrangement(now), let regions = try? current.regions() else { break }
                count = current.tracks.count
                // Project-wide tokens deliberately expire after a structural change.
                // Compare observable names, times, ordinals and kinds instead.
                func identity(_ region: Region) -> String {
                    hashKey(region.track.name, region.name, region.kind, region.size, String(region.help.prefix(75)))
                }
                var oldCounts = Dictionary(grouping: before, by: identity).mapValues(\.count)
                added = []
                for r in regions {
                    let id = identity(r)
                    if oldCounts[id, default: 0] > 0 { oldCounts[id, default: 0] -= 1 } else { added.append(r) }
                }
                if regions.count > before.count && added.contains(where: { $0.kind == (isSMF ? "midi" : "audio") }) {
                    break
                }
                ms(150)
            } while ProcessInfo.processInfo.systemUptime - start < 4.5
            d["added"] = added.prefix(80).map { $0.item() }
            d["renderedTracksBefore"] = layout.tracks.count
            d["renderedTracksAfter"] = count
            d["after"] = overview()
            if modalWindow == nil && projectKey == args.str("project")
                && added.contains(where: { $0.kind == (isSMF ? "midi" : "audio") })
            {
                let fresh = try Arrangement(w).regions()
                if fresh.count > before.count {
                    return verified(
                        d,
                        "Selected input URL verified. More visible regions of the requested media type appeared. Content equality and instrument assignment are not implied."
                    )
                }
            }
            return sent(d, "Check any tempo, track mapping, media or import prompts. Do not resubmit automatically.")
        }
        d["after"] = overview()
        if isSMF && fm.fileExists(atPath: path),
            let f = try? FileHandle(forReadingFrom: file)
        {
            defer { try? f.close() }
            if (try f.read(upToCount: 4)) == Data("MThd".utf8) {
                return verified(d, "A new SMF header was found. Parse the file with logic_midi read.")
            }
        }
        if action == "saveAs" || action == "saveCopy",
            fm.fileExists(atPath: file.appendingPathComponent("Alternatives/000/ProjectData").path)
        {
            if action == "saveCopy" || arrange?.file?.standardizedFileURL.path == file.path {
                return verified(
                    d,
                    action == "saveAs"
                        ? "New project package exists and is current." : "New project package exists on disk.")
            }
        }
        return sent(d, "Inspect dialogs and the destination before retrying.")
    }
}
