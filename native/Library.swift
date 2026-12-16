import AVFoundation
import Foundation
import SQLite3

private func fourCC(_ value: UInt32) -> String {
    let b: [UInt8] = [24, 16, 8, 0].map { UInt8(truncatingIfNeeded: value >> UInt32($0)) }
    return String(bytes: b, encoding: .macOSRoman) ?? String(value)
}
func audioUnits(_ args: Obj) -> Obj {
    let component = AudioComponentDescription(
        componentType: 0, componentSubType: 0, componentManufacturer: 0, componentFlags: 0, componentFlagsMask: 0)
    let q = norm(args.str("query"))
    let all = AVAudioUnitComponentManager.shared().components(matching: component).filter { unit in
        q.isEmpty || norm(unit.name + " " + unit.manufacturerName + " " + unit.typeName).contains(q)
    }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    let page = all.dropFirst(max(0, args.int("offset"))).prefix(max(1, min(200, args.int("limit", 40))))
    let list = page.map { unit -> Obj in
        let d = unit.audioComponentDescription
        return [
            "name": unit.name, "manufacturer": unit.manufacturerName, "type": unit.typeName,
            "version": unit.versionString,
            "id": [fourCC(d.componentType), fourCC(d.componentSubType), fourCC(d.componentManufacturer)],
        ]
    }
    return observed([
        "matched": all.count, "units": list,
        "scope":
            "Registered Audio Units, without instantiating them. Logic-only stock plug-ins are best discovered via mixer options.",
    ])
}

/// Best-effort read of the local Logic 13 content index. Read-only handle, fixed queries,
/// prepared inputs. Index presence is never interpreted as a successful preset load.
func library(_ args: Obj) throws -> Obj {
    if args.str("action") == "audioUnits" { return audioUnits(args) }
    let music = fm.homeDirectoryForCurrentUser.appendingPathComponent("Music")
    let store = music.appendingPathComponent("Logic Pro Library.bundle")
    let url = music.appendingPathComponent("Audio Music Apps/Databases/ContentDatabaseV02.db/index.db")
    var handle: OpaquePointer?
    let status = sqlite3_open_v2(url.path, &handle, SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX, nil)
    defer { if let db = handle { sqlite3_close(db) } }
    guard status == SQLITE_OK, let db = handle, sqlite3_db_readonly(db, "main") == 1 else {
        throw Problem(
            "content_index_unavailable",
            "The local Logic content index is missing. Open the content browser in Logic or use mixer options.")
    }
    sqlite3_busy_timeout(db, 500)
    let kind = args.str("kind")
    let roots = [
        "patch": "Patches/", "instrument": "Patches/Instrument/", "audio": "Patches/Audio/",
        "loop": "Apple Loops/", "sample": "Samples/", "preset": "Plug-In Settings/", "impulse": "Impulse Responses/",
        "template": "Projects/",
    ]
    let prefix = roots[kind] ?? ""
    func escaped(_ value: String) -> String {
        value.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "%", with: "\\%")
            .replacingOccurrences(of: "_", with: "\\_")
    }
    let needle = escaped(args.str("query"))
    let query = """
        SELECT ZTITLE,ZUNIQUEID,ZFILEPATH,ZAVAILABLE,ZTEMPO,ZBEATCOUNT,ZLENGTHINSECONDS,ZPREVIEWAVAILABLE,COUNT(*) OVER ()
        FROM ZITEM WHERE (ZAVAILABLE=1 OR ?1=1)
        AND ZFILEPATH LIKE ?2 ESCAPE '\\'
        AND (ZTITLE LIKE ?3 ESCAPE '\\' OR ZUNIQUEID LIKE ?3 ESCAPE '\\' OR ZFILEPATH LIKE ?3 ESCAPE '\\')
        AND (?4=0 OR ZTEMPO=?4)
        ORDER BY (ZTITLE=?5 COLLATE NOCASE) DESC,ZAVAILABLE DESC,ZTITLE COLLATE NOCASE,ZFILEPATH LIMIT ?6 OFFSET ?7
        """
    var statement: OpaquePointer?
    guard sqlite3_prepare_v2(db, query, -1, &statement, nil) == SQLITE_OK, let stmt = statement else {
        throw Problem("content_index_version", "The expected read-only Logic 13 library schema is unavailable.")
    }
    defer { sqlite3_finalize(stmt) }
    let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    sqlite3_bind_int(stmt, 1, args.flag("includeUnavailable") ? 1 : 0)
    sqlite3_bind_text(stmt, 2, "ADDI\\_CNT/" + escaped(prefix) + "%", -1, transient)
    sqlite3_bind_text(stmt, 3, "%" + needle + "%", -1, transient)
    sqlite3_bind_int(stmt, 4, Int32(args.int("bpm")))
    sqlite3_bind_text(stmt, 5, args.str("query"), -1, transient)
    sqlite3_bind_int(stmt, 6, Int32(max(1, min(200, args.int("limit", 25)))))
    sqlite3_bind_int(stmt, 7, Int32(max(0, args.int("offset"))))
    func column(_ index: Int32) -> String { sqlite3_column_text(stmt, index).map { String(cString: $0) } ?? "" }
    var items = [Obj]()
    var total = 0
    while true {
        let rc = sqlite3_step(stmt)
        if rc == SQLITE_DONE { break }
        guard rc == SQLITE_ROW else {
            throw Problem("content_busy", "Could not finish reading the library. Try later.")
        }
        let relative = String(column(2).dropFirst("ADDI_CNT/".count))
        guard !relative.split(separator: "/").contains("..") else { continue }
        let path = store.appendingPathComponent(relative)
        let present = fm.fileExists(atPath: path.path)
        let preview = path.appendingPathComponent("prelisten.caf")
        var d: Obj = [
            "name": column(0), "sourceName": path.deletingPathExtension().lastPathComponent, "relative": relative,
            "indexedAvailable": sqlite3_column_int(stmt, 3) == 1, "fileFound": present,
        ]
        if present { d["path"] = path.path }
        if fm.fileExists(atPath: preview.path) {
            d["preview"] = preview.path
        } else if present && audioSuffixes.contains(path.pathExtension.lowercased()) {
            d["preview"] = path.path
        }
        for (col, label) in [(4, "bpm"), (5, "beats"), (6, "seconds")] {
            if sqlite3_column_type(stmt, Int32(col)) != SQLITE_NULL {
                d[label] = sqlite3_column_double(stmt, Int32(col))
            }
        }
        total = Int(sqlite3_column_int(stmt, 8))
        items.append(d)
    }
    return observed([
        "items": items, "matched": total, "offset": args.int("offset"),
        "scope":
            "Logic's indexed additional content. Names can be localized. fileFound checks the standard Music library location. Use logic_audio preview only for an authorized local file.",
    ])
}

func packageInfo(_ args: Obj) throws -> Obj {
    let url = try fileURL(args.require("path"), suffixes: ["logicx"])
    func plist(_ name: String) -> Obj? {
        let file = url.appendingPathComponent(name).resolvingSymlinksInPath()
        guard file.path.hasPrefix(url.path + "/"),
            let size = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize, size < 16_777_216,
            let bytes = try? Data(contentsOf: file)
        else { return nil }
        return try? PropertyListSerialization.propertyList(from: bytes, options: [], format: nil) as? Obj
    }
    guard let p = plist("Resources/ProjectInformation.plist") else {
        throw Problem("not_logic_bundle", "Select a Logic project package with ProjectInformation.plist.")
    }
    let alts = try fm.contentsOfDirectory(atPath: url.appendingPathComponent("Alternatives").path).filter {
        $0.range(of: #"^\d{3,6}$"#, options: .regularExpression) != nil
    }.sorted()
    let allowed = [
        "BeatsPerMinute", "SongKey", "SongGenderKey", "SongSignatureNumerator", "SongSignatureDenominator",
        "SampleRate", "NumberOfTracks", "HasGrid", "HasARAPlugins", "SurroundModeIndex", "FrameRateIndex",
    ]
    let names = p["VariantNames"] as? [String: String] ?? [:]
    let variants = alts.prefix(150).map { id -> Obj in
        let m = plist("Alternatives/\(id)/MetaData.plist") ?? [:]
        var v = m.filter { allowed.contains($0.key) && Element.sanitized($0.value) != nil }
        v["id"] = id
        v["name"] = names[String(Int(id) ?? -1)]
        return v
    }
    let base = url.appendingPathComponent("Media").resolvingSymlinksInPath()
    var media = [String]()
    if base.path.hasPrefix(url.path + "/"),
        let e = fm.enumerator(
            at: base, includingPropertiesForKeys: [.isRegularFileKey],
            options: [.skipsHiddenFiles, .skipsPackageDescendants])
    {
        for case let f as URL in e where audioSuffixes.contains(f.pathExtension.lowercased()) && media.count < 20000 {
            if f.resolvingSymlinksInPath().path.hasPrefix(base.path + "/") { media.append(f.path) }
        }
    }
    let list = media.sorted().dropFirst(max(0, args.int("offset"))).prefix(max(1, min(200, args.int("limit", 35))))
    return observed(
        compact([
            "path": url.path, "lastSavedFrom": p["LastSavedFrom"] as? String, "variants": variants,
            "mediaCount": media.count, "media": Array(list),
            "scope":
                "Saved public plist fields and bundled audio files only. NumberOfTracks may include folded/internal tracks. No ProjectData parsing, live changes or external assets.",
        ]))
}
