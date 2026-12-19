import AppKit
import CoreAudio
import Foundation

/// Fixed storage owned by the serial IO queue. No files or unbounded history.
final class OutputBuffer: @unchecked Sendable {
    let capacity: Int
    let left: UnsafeMutablePointer<Float>, right: UnsafeMutablePointer<Float>
    var armed = false, broken = false
    var frames = 0, blocks = 0, received = 0
    var first: Double?, last: Double?
    init(_ capacity: Int) {
        self.capacity = capacity
        left = .allocate(capacity: capacity)
        right = .allocate(capacity: capacity)
        left.initialize(repeating: 0, count: capacity)
        right.initialize(repeating: 0, count: capacity)
    }
    deinit {
        left.deallocate()
        right.deallocate()
    }
    func accept(_ input: UnsafePointer<AudioBufferList>, _ time: AudioTimeStamp) {
        let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input))
        guard list.count == 1 || list.count == 2, let firstData = list[0].mData,
            let secondData = list[list.count - 1].mData,
            list[0].mNumberChannels == (list.count == 1 ? 2 : 1),
            list[list.count - 1].mNumberChannels == list[0].mNumberChannels,
            list[0].mDataByteSize == list[list.count - 1].mDataByteSize
        else {
            broken = true
            return
        }
        let stride = list.count == 1 ? 2 : 1
        let bytes = Int(list[0].mDataByteSize)
        guard bytes % (4 * stride) == 0, bytes > 0 else {
            broken = true
            return
        }
        received += 1
        guard armed && !broken && frames < capacity else { return }
        let now = time.mSampleTime
        guard time.mFlags.contains(.sampleTimeValid), now.isFinite, last == nil || abs(now - last!) < 0.51 else {
            broken = true
            return
        }
        let n = min(bytes / (4 * stride), capacity - frames)
        let l = firstData.assumingMemoryBound(to: Float.self)
        let r = secondData.assumingMemoryBound(to: Float.self)
        for i in 0..<n {
            let x = l[i * stride]
            let y = r[i * stride + stride - 1]
            if !x.isFinite || !y.isFinite || abs(x) > 128 || abs(y) > 128 {
                broken = true
                return
            }
            left[frames + i] = x
            right[frames + i] = y
        }
        if first == nil { first = now }
        last = now + Double(n)
        frames += n
        blocks += 1
    }
    func finish(_ rate: Int) throws -> StudioPCM {
        armed = false
        guard !broken, frames == capacity, let first, let last, abs(last - first - Double(frames)) < 0.51 else {
            throw Problem("hear_gap", "Audio stream was interrupted or incomplete. No audio returned.")
        }
        return StudioPCM(
            rate: rate, left: Array(UnsafeBufferPointer(start: left, count: frames)),
            right: Array(UnsafeBufferPointer(start: right, count: frames)))
    }
    func clear() {
        armed = false
        left.update(repeating: 0, count: capacity)
        right.update(repeating: 0, count: capacity)
    }
}

@available(macOS 14.2, *)
struct LogicAudioRoute: Equatable {
    let pid: Int32
    let object: AudioObjectID
    let device: AudioObjectID
    let routeInstance: String?
    static func address(
        _ key: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
    ) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: key, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    }
    static func ok(_ rc: OSStatus, _ op: String) throws {
        guard rc == noErr else {
            throw Problem(
                "hear_audio_route", "Core Audio operation failed. No alternate audio source is allowed.",
                ["operation": op, "osStatus": rc])
        }
    }
    static func read<T>(_ id: AudioObjectID, _ key: AudioObjectPropertySelector, _ value: T) throws -> T {
        var result = value
        var size = UInt32(MemoryLayout<T>.size)
        var a = address(key)
        let rc = withUnsafeMutableBytes(of: &result) {
            AudioObjectGetPropertyData(id, &a, 0, nil, &size, $0.baseAddress!)
        }
        try ok(rc, "read \(key)")
        guard size == MemoryLayout<T>.size else {
            throw Problem("hear_audio_format", "Unexpected Core Audio property size.")
        }
        return result
    }
    static func property(_ id: AudioObjectID, _ key: AudioObjectPropertySelector) throws -> AnyObject {
        let obj: Unmanaged<AnyObject>? = try read(id, key, nil as Unmanaged<AnyObject>?)
        guard let obj else { throw Problem("hear_audio_property", "Missing property on the active audio route.") }
        return obj.takeRetainedValue()
    }
    static func ids(
        _ id: AudioObjectID, _ key: AudioObjectPropertySelector,
        scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
    ) throws -> [AudioObjectID] {
        var a = address(key, scope)
        var size: UInt32 = 0
        try ok(AudioObjectGetPropertyDataSize(id, &a, 0, nil, &size), "route size")
        if size == 0 { return [] }
        guard size <= 512, size % 4 == 0 else { throw Problem("hear_audio_devices", "Unexpected device list.") }
        var list = [AudioObjectID](repeating: 0, count: Int(size) / 4)
        try ok(AudioObjectGetPropertyData(id, &a, 0, nil, &size, &list), "route list")
        guard size == list.count * 4 else { throw Problem("hear_audio_devices", "Audio device changed.") }
        return list
    }
    init(_ session: Session) throws {
        try session.verifyPID()
        var target = session.pid
        var ref: AudioObjectID = 0
        var property = Self.address(kAudioHardwarePropertyTranslatePIDToProcessObject)
        var size: UInt32 = 4
        try Self.ok(
            AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &property, 4, &target, &size, &ref),
            "Logic process")
        guard size == 4, ref != 0, try Self.read(ref, kAudioProcessPropertyPID, Int32(0)) == target,
            try Self.property(ref, kAudioProcessPropertyBundleID) as? String == logicBundle,
            try Self.read(ref, kAudioProcessPropertyIsRunningOutput, UInt32(0)) == 1
        else {
            throw Problem(
                "hear_logic_output", "Only the exact running Logic Pro process with an active output is eligible.")
        }
        let devices = try Self.ids(ref, kAudioProcessPropertyDevices, scope: kAudioObjectPropertyScopeOutput)
        guard devices.count == 1, let output = devices.first, output != 0 else {
            throw Problem("hear_device", "Require one stable Logic output device.")
        }
        pid = target
        object = ref
        device = output
        // Never expose raw hardware IDs. A missing stable identity disables
        // transfers across reloads without blocking single-clip listening.
        if session.app.launchDate != nil,
            let uid = (try? Self.property(output, kAudioDevicePropertyDeviceUID)) as? String, !uid.isEmpty
        {
            routeInstance = hashKey(logicBundle, session.processStamp, uid)
        } else {
            routeInstance = nil
        }
    }
}

@available(macOS 14.2, *)
final class LogicOutputTap {
    typealias CA = LogicAudioRoute
    let route: CA
    let muted: Bool
    private var tap: AudioObjectID = 0, aggregate: AudioObjectID = 0
    private var proc: AudioDeviceIOProcID?
    private var started = false
    private let queue = DispatchQueue(label: "local.logicpilot.logic-output", qos: .userInitiated)
    private var storage: OutputBuffer?
    private(set) var rate = 0
    init(route: CA, muted: Bool) {
        self.route = route
        self.muted = muted
    }
    deinit { _ = close() }
    func check() throws {
        guard let desc = try CA.property(tap, kAudioTapPropertyDescription) as? CATapDescription,
            !desc.isExclusive, desc.isPrivate, desc.isMixdown, !desc.isMono,
            desc.processes == [route.object], desc.muteBehavior == (muted ? .mutedWhenTapped : .unmuted)
        else {
            throw Problem(
                "hear_scope", "Tap readback is not a private stereo stream restricted to the exact Logic process.")
        }
        if #available(macOS 26, *) {
            // macOS 26 reflects the matched bundle ID even for an explicit PID-only tap.
            guard !desc.isProcessRestoreEnabled && (desc.bundleIDs.isEmpty || desc.bundleIDs == [logicBundle]) else {
                throw Problem("hear_scope", "Unexpected process restoration or bundle identity.")
            }
        }
        if aggregate != 0 {
            guard let uid = try CA.property(tap, kAudioTapPropertyUID) as? String,
                let keys = try CA.property(aggregate, kAudioAggregateDevicePropertyTapList) as? [String],
                keys == [uid],
                try CA.ids(aggregate, kAudioAggregateDevicePropertyActiveSubDeviceList).isEmpty
            else {
                throw Problem("hear_scope", "Unexpected input in the private tap device. No audio delivered.")
            }
            let format = try CA.read(tap, kAudioTapPropertyFormat, AudioStreamBasicDescription())
            guard format.mFormatID == kAudioFormatLinearPCM, format.mFormatFlags & kAudioFormatFlagIsFloat != 0,
                format.mBitsPerChannel == 32, format.mChannelsPerFrame == 2, format.mSampleRate == Double(rate),
                try CA.read(aggregate, kAudioDevicePropertyNominalSampleRate, Double(0)) == Double(rate)
            else {
                throw Problem("hear_format", "The device format changed or is not stereo Float32.")
            }
        }
    }
    func start(_ durationMs: Int) throws {
        let d = CATapDescription(stereoMixdownOfProcesses: [route.object])
        d.name = "Logic Pilot · Logic Pro"
        d.isPrivate = true
        d.muteBehavior = muted ? .mutedWhenTapped : .unmuted
        if #available(macOS 26, *) { d.isProcessRestoreEnabled = false }
        try CA.ok(AudioHardwareCreateProcessTap(d, &tap), "create private Logic tap")
        try check()
        let fmt = try CA.read(tap, kAudioTapPropertyFormat, AudioStreamBasicDescription())
        guard let uid = try CA.property(tap, kAudioTapPropertyUID) as? String, !uid.isEmpty,
            (8000...192000).contains(fmt.mSampleRate), fmt.mSampleRate.rounded() == fmt.mSampleRate
        else {
            throw Problem("hear_format", "Unknown output stream rate or tap identity.")
        }
        rate = Int(fmt.mSampleRate)
        let frames = (rate * durationMs + 500) / 1000
        guard (400...60000).contains(durationMs), frames <= 5_760_000 else {
            throw Problem("hear_length", "Shorten the project excerpt.")
        }
        let spec: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Logic Pilot · Private Output",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: false,
            kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: uid]],
        ]
        try CA.ok(AudioHardwareCreateAggregateDevice(spec as CFDictionary, &aggregate), "create private tap device")
        try check()
        let memory = OutputBuffer(frames)
        storage = memory
        try CA.ok(
            AudioDeviceCreateIOProcIDWithBlock(&proc, aggregate, queue) { _, input, stamp, _, _ in
                memory.accept(input, stamp.pointee)
            }, "create input callback")
        guard let proc else { throw Problem("hear_tap", "No Core Audio callback.") }
        try CA.ok(AudioDeviceStart(aggregate, proc), "start Logic-only tap")
        started = true
        guard
            waitFor(2, step: 20, { self.queue.sync { memory.received >= 2 && !memory.broken ? true : nil } }) == true
        else {
            throw Problem(
                "hear_tap", "No valid stereo stream. Check macOS system audio access. No playback requested.",
                ["callbacks": queue.sync { memory.received }, "formatError": queue.sync { memory.broken }])
        }
        try check()
    }
    func arm() { queue.sync { storage?.armed = true } }
    var count: Int { queue.sync { storage?.frames ?? 0 } }
    var complete: Bool {
        queue.sync {
            guard let b = storage else { return false }
            return b.frames == b.capacity || b.broken
        }
    }
    func finish() throws -> (StudioPCM, Obj) {
        try check()
        guard let storage else { throw Problem("hear_tap", "Missing output tap.") }
        return try queue.sync {
            let pcm = try storage.finish(rate)
            return (
                pcm,
                compact([
                    "firstDeviceFrame": storage.first, "endDeviceFrame": storage.last,
                    "capturedBlocks": storage.blocks,
                ])
            )
        }
    }
    func close() -> Bool {
        var clean = true
        if let proc {
            if started && AudioDeviceStop(aggregate, proc) != noErr { clean = false }
            started = false
            if AudioDeviceDestroyIOProcID(aggregate, proc) != noErr { clean = false }
            self.proc = nil
        }
        queue.sync { storage?.clear() }
        storage = nil
        if aggregate != 0 {
            if AudioHardwareDestroyAggregateDevice(aggregate) != noErr { clean = false }
            aggregate = 0
        }
        if tap != 0 {
            if AudioHardwareDestroyProcessTap(tap) != noErr { clean = false }
            tap = 0
        }
        return clean
    }
}
