import AVFoundation
import AudioToolbox
import Foundation

/// Vital is loaded into an independent Apple AUHostingService. No AVAudioEngine,
/// system output device, global MIDI destination or DAW document is used.
final class VitalHost {
    static let desc = AudioComponentDescription(
        componentType: kAudioUnitType_MusicDevice,
        componentSubType: 0x5669_7461, componentManufacturer: 0x5479_7465, componentFlags: 0, componentFlagsMask: 0)
    static let sampleRate = 48000
    private let node: AVAudioUnit
    let version: String
    let parameters: [AUParameter]
    let catalog: String
    private var unit: AUAudioUnit { node.auAudioUnit }
    private final class Loader {
        private let lock = NSLock()
        private var finished = false
        private var loaded: AVAudioUnit?
        private var message = ""
        func receive(_ u: AVAudioUnit?, _ error: Error?) {
            lock.lock()
            defer { lock.unlock() }
            loaded = u
            message = error?.localizedDescription ?? ""
            finished = true
        }
        func wait() throws -> AVAudioUnit {
            let until = ProcessInfo.processInfo.systemUptime + 10
            repeat {
                lock.lock()
                let complete = finished
                let item = loaded
                let detail = message
                lock.unlock()
                if complete {
                    guard let item else {
                        throw Problem(
                            "vital_open", "Vital could not be loaded in a separate host.", ["detail": detail])
                    }
                    return item
                }
                _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
            } while ProcessInfo.processInfo.systemUptime < until
            throw Problem("vital_timeout", "Timed out waiting for a separate Vital instance.")
        }
    }

    init() throws {
        let found = AVAudioUnitComponentManager.shared().components(matching: Self.desc)
        guard found.count == 1, let registration = found.first, registration.name == "Vital",
            registration.manufacturerName == "Vital Audio"
        else {
            throw Problem(
                "vital_missing",
                "Install a single registered Vital Audio instrument for this Mac. No substitute was loaded.")
        }
        let load = Loader()
        AVAudioUnit.instantiate(with: Self.desc, options: [.loadOutOfProcess]) { unit, error in
            load.receive(unit, error)
        }
        let plugin = try load.wait()
        let audio = plugin.auAudioUnit
        guard let rows = audio.parameterTree?.allParameters, !rows.isEmpty, rows.count <= 12000,
            Set(rows.map { $0.address }).count == rows.count
        else {
            throw Problem("vital_tree", "There is no usable parameter tree in the new instance.")
        }
        node = plugin
        version = registration.versionString
        parameters = rows
        let labels = rows.map { "\($0.address)|\($0.displayName)|\($0.minValue)|\($0.maxValue)" }.joined(
            separator: "\n")
        catalog = "au_" + hashKey(version, labels)
    }

    func directory(_ args: Obj) -> Obj {
        // Do not use string(fromValue: nil). Some AUv2 versions fail on that
        // optional display request. Native numeric ranges come from the AU.
        let rows: [Obj] = parameters.map { p in
            [
                "name": p.displayName, "address": p.address, "minRaw": p.minValue, "maxRaw": p.maxValue,
                "raw": p.value, "writable": p.flags.contains(.flag_IsWritable),
                "readable": p.flags.contains(.flag_IsReadable),
            ]
        }
        return SynthCatalog.select(
            rows, args, collection: "parameters",
            base: [
                "instrument": "vital", "version": version, "catalog": catalog, "view": "audioUnit",
                "scope":
                    "Active parameter tree of a fresh, isolated Vital instance. Not the settings of a track in Logic. AU raw values may differ from native preset units.",
            ])
    }

    func state() throws -> Obj {
        guard let info = unit.fullState, var bytes = info["jucePluginState"] as? Data, bytes.count < 8 * 1024 * 1024
        else {
            throw Problem("vital_state", "Vital did not expose the expected preset data.")
        }
        while bytes.last == 0 { bytes.removeLast() }
        guard let content = try JSONSerialization.jsonObject(with: bytes) as? Obj,
            content.str("synth_version") == version, content["settings"] is Obj
        else {
            throw Problem("vital_format", "The registered version and its state format differ.")
        }
        return content
    }

    /// Input is constructed from a fresh AU's own defaults and validated moves.
    /// Never pass an arbitrary client-provided archive to the plug-in.
    func loadGenerated(_ content: Obj) throws {
        guard var info = unit.fullState, content.str("synth_version") == version else {
            throw Problem("vital_version", "Cannot reload a different version's state.")
        }
        var data = try JSONSerialization.data(
            withJSONObject: content, options: [.sortedKeys, .withoutEscapingSlashes])
        guard data.count <= 8 * 1024 * 1024 else { throw Problem("vital_size", "Unexpected preset size.") }
        data.append(0)
        info.removeValue(forKey: "data")
        info["jucePluginState"] = data
        unit.fullState = info
        _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.025))
        let back = try state()
        guard let wanted = content["settings"] as? Obj, let got = back["settings"] as? Obj else {
            throw Problem("vital_load", "Cannot verify the newly loaded state.")
        }
        try Self.match(wanted, got)
    }

    static func match(_ wanted: Obj, _ actual: Obj) throws {
        for (key, raw) in wanted {
            guard let number = raw as? NSNumber else { continue }
            let expected = number.doubleValue
            guard let val = actual.number(key), val.isFinite,
                abs(val - expected) <= max(0.00002, 0.000002 * abs(expected))
            else {
                throw Problem(
                    "vital_mismatch", "A state parameter did not survive reload.",
                    compact(["parameter": key, "requested": expected, "observed": actual[key]]))
            }
        }
    }

    func apply(_ requested: [Obj]) throws -> [Obj] {
        guard requested.count <= 96 else { throw Problem("vital_changes", "Too many parameter edits.") }
        let lookup = Dictionary(grouping: parameters, by: { $0.displayName })
        var names = Set<String>()
        var accepted = [(AUParameter, Float, Float)]()
        for item in requested {
            let name = try item.require("name")
            guard names.insert(name).inserted, let candidates = lookup[name], candidates.count == 1,
                let p = candidates.first, p.flags.contains(.flag_IsWritable), p.flags.contains(.flag_IsReadable),
                let target = item.number("raw"), target.isFinite, target >= Double(p.minValue),
                target <= Double(p.maxValue)
            else {
                throw Problem(
                    "vital_parameter", "Unknown, ambiguous, duplicate, read-only or out-of-range parameter.",
                    ["name": name])
            }
            if let expected = item.number("expected"), abs(Double(p.value) - expected) > 0.00001 {
                throw Problem("vital_changed", "Preset value changed.", ["name": name, "actual": p.value])
            }
            accepted.append((p, p.value, Float(target)))
        }
        for (p, _, value) in accepted { p.value = value }
        if !accepted.isEmpty {
            _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.05))
        }
        return try accepted.map { p, before, target in
            let value = p.value
            guard abs(value - target) < 0.00002 else {
                throw Problem(
                    "vital_readback", "Vital rounded or rejected the requested raw value.",
                    ["parameter": p.displayName, "requested": target, "actual": value])
            }
            return ["name": p.displayName, "address": p.address, "before": before, "raw": value]
        }
    }

    /// Non-interleaved Float32. Sample offsets are relative to this offline render.
    func render(_ score: VitalScore) throws -> VitalSamples {
        guard let format = AVAudioFormat(standardFormatWithSampleRate: Double(Self.sampleRate), channels: 2),
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 512)
        else { throw Problem("vital_buffer", "Cannot allocate render buffers.") }
        let au = unit
        try au.outputBusses[0].setFormat(format)
        au.maximumFramesToRender = 512
        try au.allocateRenderResources()
        defer { au.deallocateRenderResources() }
        guard let schedule = au.scheduleMIDIEventBlock else {
            throw Problem("vital_midi", "The instrument has no MIDI input.")
        }
        let render = au.renderBlock
        var output = VitalSamples()
        output.left.reserveCapacity(score.frames)
        output.right.reserveCapacity(score.frames)
        var at = 0
        var index = 0
        while at < score.frames {
            let count = min(512, score.frames - at)
            var t = AudioTimeStamp()
            t.mSampleTime = Double(at)
            t.mFlags = .sampleTimeValid
            var flags = AudioUnitRenderActionFlags()
            buffer.frameLength = AVAudioFrameCount(count)
            while index < score.events.count && score.events[index].at < at + count {
                let e = score.events[index]
                schedule(
                    AUEventSampleTimeImmediate + AUEventSampleTime(e.at - at), 0, 3,
                    [e.on ? 0x90 : 0x80, e.pitch, e.velocity])
                index += 1
            }
            let rc = render(&flags, &t, AUAudioFrameCount(count), 0, buffer.mutableAudioBufferList, nil)
            guard rc == noErr, let data = buffer.floatChannelData else {
                throw Problem("vital_render", "Instrument failed offline rendering.", ["code": rc, "position": at])
            }
            for i in 0..<count {
                let a = data[0][i]
                let b = data[1][i]
                guard a.isFinite, b.isFinite else {
                    throw Problem("vital_audio", "Invalid output from the instrument.")
                }
                output.left.append(a)
                output.right.append(b)
            }
            at += count
        }
        return output
    }
}
