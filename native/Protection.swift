import CryptoKit
import Darwin
import Foundation

extension Window {
    var file: URL? {
        guard let u = URL(string: document), u.isFileURL else { return nil }
        return u.standardizedFileURL
    }
    var temporaryProject: Bool {
        guard let url = file else { return true }
        let transient =
            CFPreferencesCopyAppValue("unsavedAutosavedURLs" as CFString, logicBundle as CFString) as? [String] ?? []
        if transient.contains(where: { URL(string: $0)?.standardizedFileURL.path == url.path }) { return true }
        let name = url.deletingPathExtension().lastPathComponent.lowercased()
        return ["untitled", "未命名", "无标题", "未命名專案", "sans titre", "ohne titel", "名称未設定", "sin título", "senza titolo"]
            .contains { name.hasPrefix($0) }
    }
    var projectRef: String {
        let id =
            (file.flatMap { try? fm.attributesOfItem(atPath: $0.path)[.systemFileNumber] } as? NSNumber)?.stringValue
            ?? "-"
        return "p_" + hashKey(key, document, id)
    }
}

struct Archive {
    static func folder() throws -> URL {
        let dir = try fm.url(
            for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true
        )
        .appendingPathComponent("Logic Pilot/Checkpoints", isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        return dir
    }
    static func digest(_ base: URL) throws -> (key: String, count: Int, bytes: Int64) {
        let v = try inventory(base)
        return (v.key, v.count, v.bytes)
    }
    static func inventory(_ base: URL) throws -> (key: String, count: Int, bytes: Int64, durable: String) {
        let base = base.standardizedFileURL.resolvingSymlinksInPath()
        let props: [URLResourceKey] = [.isRegularFileKey, .isDirectoryKey, .isSymbolicLinkKey, .fileSizeKey]
        var readError: Error?
        guard
            let walker = fm.enumerator(
                at: base, includingPropertiesForKeys: props, options: [],
                errorHandler: { _, e in
                    readError = e
                    return false
                })
        else {
            throw Problem("unreadable_bundle", "Cannot enumerate this project.")
        }
        var hashes = [String]()
        var durable = [String]()
        var bytes: Int64 = 0
        for case let url as URL in walker {
            let info = try url.resourceValues(forKeys: Set(props))
            guard info.isSymbolicLink != true else {
                throw Problem(
                    "linked_assets",
                    "The bundle contains a symbolic link. Use Logic Save a Copy As and check its assets.")
            }
            if info.isDirectory == true { continue }
            guard info.isRegularFile == true else {
                throw Problem("non_file", "Unexpected bundle entry. Use Save a Copy As.")
            }
            bytes += Int64(info.fileSize ?? 0)
            guard bytes <= 2_147_483_648 && hashes.count < 60000 else {
                throw Problem("large_project", "Use Logic's Save a Copy As for projects over 2 GiB or 60,000 files.")
            }
            var sha = SHA256()
            let f = try FileHandle(forReadingFrom: url)
            defer { try? f.close() }
            while let part = try f.read(upToCount: 1024 * 1024), !part.isEmpty { sha.update(data: part) }
            // URL.path can spell the same volume as /var or /private/var.
            // The enumerator gives the path depth relative to the exact root.
            guard walker.level > 0 else { throw Problem("path_mismatch", "Project file lacks a relative path.") }
            let name = "/" + url.pathComponents.suffix(walker.level).joined(separator: "/")
            let row = "\(name.utf8.count):\(name):\(Data(sha.finalize()).base64EncodedString())"
            hashes.append(row)
            if !name.hasPrefix("/Alternatives/000/Autosave/") { durable.append(row) }
        }
        if let e = readError { throw e }
        guard !hashes.isEmpty else { throw Problem("empty_bundle", "No files in the bundle.") }
        let h = SHA256.hash(data: Data(hashes.sorted().joined(separator: "\n").utf8))
        let body = SHA256.hash(data: Data(durable.sorted().joined(separator: "\n").utf8))
        return (
            h.map { String(format: "%02x", $0) }.joined(), hashes.count, bytes,
            body.map { String(format: "%02x", $0) }.joined()
        )
    }
    static func source(_ w: Window) throws -> URL {
        guard let path = w.file, path.pathExtension.lowercased() == "logicx",
            (try? path.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink) == false,
            fm.fileExists(atPath: path.appendingPathComponent("Alternatives/000/ProjectData").path)
        else {
            throw Problem("not_bundle", "Use Logic Save As first. A local .logicx bundle is required.")
        }
        return path
    }
    // A saved digest alone is not proof of an intact backup. Ignore missing,
    // changed or redirected entries independently, including legacy receipts.
    private static func intact(
        _ id: UUID, in root: URL, source: URL, project: String, hash: (key: String, count: Int, bytes: Int64)
    ) -> Obj? {
        let dir = root.appendingPathComponent(id.uuidString, isDirectory: true)
        let file = dir.appendingPathComponent("receipt.json")
        let copy = dir.appendingPathComponent(source.lastPathComponent)
        do {
            guard try dir.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == false else { return nil }
            let attrs = try file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
            guard attrs.isRegularFile == true, attrs.isSymbolicLink == false, (attrs.fileSize ?? .max) <= 65536,
                let r = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? Obj,
                r.str("checkpoint") == id.uuidString, r.str("source") == source.path, r.str("path") == copy.path,
                r.str("project") == project, r.str("sha256") == hash.key,
                r.int("files") == hash.count, r.int("bytes") == hash.bytes,
                try copy.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == false,
                try digest(copy).key == hash.key
            else { return nil }
            return [
                "checkpoint": id.uuidString, "path": copy.path, "source": source.path, "project": project,
                "files": hash.count, "bytes": hash.bytes, "sha256": hash.key,
            ]
        } catch { return nil }
    }
    static func make(_ w: Window) throws -> Obj {
        try make(source: source(w), project: w.projectRef, root: folder())
    }
    static func make(source url: URL, project: String, root: URL) throws -> Obj {
        let before = try digest(url)
        guard try root.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == false,
            !root.standardizedFileURL.path.hasPrefix(url.path + "/")
        else { throw Problem("nested_destination", "Choose a separate, local checkpoint folder.") }
        for name in try fm.contentsOfDirectory(atPath: root.path) {
            guard let id = UUID(uuidString: name),
                var receipt = intact(id, in: root, source: url, project: project, hash: before)
            else { continue }
            guard try digest(url).key == before.key else {
                throw Problem("changing_project", "Source changed during checkpoint verification.")
            }
            receipt["reused"] = true
            return verified(
                receipt,
                "Rechecked the same on-disk project and checkpoint. External media and memory edits are excluded.")
        }
        let key = UUID().uuidString
        let dir = root.appendingPathComponent(key, isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        let dst = dir.appendingPathComponent(url.lastPathComponent, isDirectory: true)
        Dispatch.mark("copy project bundle")
        // COPYFILE_CLONE opportunistically clones each file; it falls back
        // to a physical copy when cloning is unavailable (e.g. another volume).
        let flags = copyfile_flags_t(
            COPYFILE_CLONE | COPYFILE_RECURSIVE | COPYFILE_ALL | COPYFILE_NOFOLLOW | COPYFILE_EXCL)
        guard copyfile(url.path, dst.path, nil, flags) == 0 else {
            throw Problem(
                "checkpoint_copy", "Unable to copy the project. Inspect the backup directory.",
                [
                    "copy": dst.path, "errno": errno,
                ])
        }
        let copy = try digest(dst)
        let after = try digest(url)
        guard copy.key == before.key, after.key == before.key else {
            throw Problem("changing_project", "Source changed while copying. Do not switch.", ["copy": dst.path])
        }
        var record: Obj = [
            "checkpoint": key, "path": dst.path, "source": url.path, "project": project,
            "files": copy.count, "bytes": copy.bytes, "sha256": copy.key,
        ]
        try JSONSerialization.data(withJSONObject: record, options: .prettyPrinted).write(
            to: dir.appendingPathComponent("receipt.json"), options: .atomic)
        record["reused"] = false
        return verified(
            record,
            "On-disk .logicx file hashes match before and after copy. Unsaved memory edits and external media are outside this checkpoint."
        )
    }
    static func matches(_ key: String, _ w: Window) throws -> Bool {
        guard let uuid = UUID(uuidString: key) else { return false }
        let url = try source(w)
        return try intact(uuid, in: folder(), source: url, project: w.projectRef, hash: digest(url)) != nil
    }
}

extension Session {
    func protectSwitch(_ args: Obj) throws {
        if winList.contains(where: { $0.isTracks }) && arrange == nil {
            throw Problem("project_ambiguous", "Focus one specific Tracks window first.")
        }
        guard let w = arrange else {
            guard !winList.contains(where: { !$0.document.isEmpty }) else {
                throw Problem("project_not_visible", "Open the current project's main window first.")
            }
            return
        }
        _ = try checkProject(args)
        guard args.flag("confirm") else {
            throw Problem("confirm_switch", "This may close the current project. Check it, then supply confirm=true.")
        }
        if w.element.ref("AXCloseButton")?.bool("AXEdited") == true {
            throw Problem(
                "unsaved_changes",
                "Save the project's current edits before switching. A disk checkpoint does not include changes held in memory."
            )
        }
        if w.temporaryProject {
            guard try Archive.matches(args.str("checkpoint"), w) else {
                throw Problem(
                    "temporary_project",
                    "Logic can silently reuse the unsaved project path. Save As a named project first, or explicitly checkpoint and supply the fresh checkpoint ID. In-memory changes require Save As.",
                    ["project": w.projectRef])
            }
        }
    }
}
