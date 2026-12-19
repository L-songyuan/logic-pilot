import Foundation

/// Work with a complete, user-supplied Logic package as an opaque directory.
/// The destination always has a fresh identity. No ProjectData bytes are edited.
enum TemplatePackage {
    static func check(_ raw: String) throws -> URL {
        guard raw.hasPrefix("/"), !raw.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
        else {
            throw Problem("template_source", "Choose an absolute local .logicx package.")
        }
        let url = URL(fileURLWithPath: raw, isDirectory: true).standardizedFileURL
        let attributes = try url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        guard url.pathExtension.lowercased() == "logicx", attributes.isDirectory == true,
            attributes.isSymbolicLink == false,
            !url.deletingLastPathComponent().resolvingSymlinksInPath().pathComponents.contains(where: { component in
                ["logicx", "app", "component", "vst", "vst3", "plugin", "framework", "bundle", "band"].contains(
                    (component as NSString).pathExtension.lowercased())
            })
        else { throw Problem("template_source", "The project must be a real package outside other bundles.") }
        return url.resolvingSymlinksInPath()
    }
    static func ensureSaved(_ source: URL) throws {
        guard !Session.running.isEmpty else { return }
        let s = try Session()
        guard s.windowsAccessible else { throw Problem("template_visibility", "Unable to check for unsaved edits.") }
        for w in s.winList where w.isTracks && w.file?.resolvingSymlinksInPath().path == source.path {
            guard !w.temporaryProject, w.element.ref("AXCloseButton")?.bool("AXEdited") == false,
                s.modalWindow == nil, try Toolbar(w).toggle("play") == false, try Toolbar(w).toggle("record") == false
            else {
                throw Problem(
                    "template_unsaved",
                    "A live template must be saved, idle and free of pending changes. A checkpoint contains only the disk state."
                )
            }
        }
    }
    static func handle(_ a: Obj) throws -> Obj {
        let source = try check(a.require("source"))
        let action = try a.require("action")
        guard ["inspect", "capture", "instantiate"].contains(action) else {
            throw Problem("template_action", "Inspect or copy an intact project.")
        }
        // Only an immutable, digest-pinned disk copy may proceed independently
        // of the GUI. It never reads/replaces live state or dismisses a prompt.
        let archive = !a.str("diskSnapshot").isEmpty
        if archive {
            guard !a.flag("requireSaved"), a.str("diskSnapshot").count == 64 else {
                throw Problem("disk_snapshot", "Pin the exact disk snapshot digest.")
            }
            let autosave = source.appendingPathComponent("Alternatives/000/Autosave")
            if fm.fileExists(atPath: autosave.path),
                try fm.contentsOfDirectory(atPath: autosave.path).contains(where: { $0 != ".dummy" })
            {
                throw Problem(
                    "disk_autosave", "Pending autosave data. Use a clean saved version or verified checkpoint.")
            }
        } else if a.flag("requireSaved") || action != "inspect" {
            try ensureSaved(source)
        }
        let before = try Archive.inventory(source)
        if archive && a.str("diskSnapshot") != before.key { throw Problem("disk_changed", "Disk snapshot changed.") }
        let core = try SurfaceProjectFile.digest(source)
        var report: Obj = [
            "digest": before.key, "payloadDigest": before.durable,
            "autosaveState": try MasterReload.cacheState(source), "projectDataSHA256": core, "files": before.count,
            "bytes": before.bytes,
        ]
        if action == "inspect" { return observed(report) }
        guard a.flag("confirm"), a.str("expectedDigest") == before.key,
            a.str("destination").lowercased().hasSuffix(".logicx")
        else { throw Problem("template_stale", "The source or confirmed plan changed.") }
        let target = try outputURL(a.require("destination"))
        let base = target.deletingLastPathComponent()
        guard !target.path.hasPrefix(source.path + "/"),
            !base.pathComponents.contains(where: {
                ["logicx", "app", "component", "vst", "vst3", "plugin", "bundle", "band", "framework"].contains(
                    ($0 as NSString).pathExtension.lowercased())
            }),
            try fm.contentsOfDirectory(atPath: base.path).isEmpty
        else {
            throw Problem("template_destination", "Use a new empty directory outside any package.")
        }
        if !archive { try ensureSaved(source) }
        Dispatch.mark("copy intact template")
        try fm.copyItem(at: source, to: target)
        let after = try Archive.digest(source)
        let copy = try Archive.digest(target)
        if !archive { try ensureSaved(source) }
        guard before.key == after.key, before.key == copy.key, try SurfaceProjectFile.digest(target) == core else {
            throw Problem("template_copy", "Project contents changed during duplication. Check the new folder.")
        }
        report["copied"] = true
        return verified(
            report,
            "All files in the new package match the source. External media, plug-in licenses and loading in Logic need separate verification."
        )
    }
}
