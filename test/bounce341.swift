import AVFoundation
import Foundation

// Synthetic silent files, a temporary private cache and a simulated clock.
// No running Logic instance, UI access or audio output is involved.
func bounce341Checks() throws {
    let root = fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent(UUID().uuidString)
    try fm.createDirectory(at: root, withIntermediateDirectories: false)
    defer { try? fm.removeItem(at: root) }
    let cache = root.appendingPathComponent("cache")
    let bytes = wav(Array(repeating: 0, count: 19200), channels: 2, rate: 48000)
    var presses = 0
    func submit(_ name: String, _ args: Obj = [:], settings: Obj? = nil) throws -> (URL, Obj) {
        let url = root.appendingPathComponent(name)
        let receipt = try BounceReceipt.submit(args, url, settings: settings, cache: cache) { presses += 1 }
        guard receipt.str("status") == "unverified", receipt.str("phase") == "accepted",
            !receipt.str("bounceId").isEmpty, !receipt.flag("retryWithoutInspection")
        else { throw Problem("bounce_test", "Receipt incorrect.") }
        return (url, ["action": "status", "bounceId": receipt.str("bounceId")])
    }
    let start = Date().timeIntervalSince1970
    func poll(_ id: Obj, _ elapsed: Double, _ expected: String) throws -> Obj {
        let result = try BounceReceipt.status(id, cache: cache) { start + elapsed }
        guard result.str("phase") == expected,
            (result.str("status") == "verified") == (expected == "completed"),
            !result.flag("retryWithoutInspection"), JSONSerialization.isValidJSONObject(result)
        else { throw Problem("bounce_test", "Expected \(expected), got \(result)") }
        return result
    }
    let (file, job) = try submit(
        "test.wave", ["expectedFrames": 9600], settings: ["bits": "16 Bit", "rate": "48 kHz"])
    _ = try poll(job, 42, "accepted")
    do {
        _ = try submit("test.wav")
        throw Problem("bounce_test", "Duplicate save was accepted.")
    } catch let p as Problem where p.code == "bounce_pending" {}
    let actual = file.deletingPathExtension().appendingPathExtension("wav")
    try bytes.write(to: actual)
    let openWriter = try FileHandle(forWritingTo: actual)
    _ = try poll(job, 51, "rendering")
    _ = try poll(job, 281, "rendering")
    try openWriter.close()
    _ = try poll(job, 282, "rendering")
    _ = try poll(job, 283.99, "rendering")
    _ = try poll(job, 284, "stable")
    let complete = try poll(job, 285, "completed")
    guard let audio = complete["audio"] as? Obj, audio.str("container") == "WAVE", audio.str("encoding") == "lpcm",
        audio.int("bits") == 16, audio.int("frames") == 9600, audio.int("sampleRate") == 48000,
        audio.int("channels") == 2, complete.str("path") == actual.path, presses == 1
    else { throw Problem("bounce_test", "Native output facts or duplicate handling failed.") }
    _ = try poll(job, 4000, "completed")
    try bytes.write(to: actual, options: .atomic)
    _ = try poll(job, 4001, "failed")
    let (_, late) = try submit("late.wav", ["deadlineSeconds": 60])
    _ = try poll(late, 61, "expired")
    _ = try poll(late, 62, "expired")
    for (name, args, settings, error) in [
        ("too-long.wav", ["expectedFrames": 9599], [:], "bounce_frames"),
        ("too-short.wav", ["expectedFrames": 9601], [:], "bounce_frames"),
        ("wrong.caf", [:], [:], "bounce_format"),
        ("bits.wav", [:], ["bits": "24 位", "rate": "48 kHz"], "bounce_format"),
        ("rate.wav", [:], ["bits": "16 位", "rate": "44.1 kHz"], "bounce_format"),
    ] {
        let (url, ticket) = try submit(name, args, settings: settings.isEmpty ? nil : settings)
        try bytes.write(to: url)
        _ = try poll(ticket, 1, "rendering")
        _ = try poll(ticket, 4, "stable")
        let check = try poll(ticket, 5, "failed")
        guard check.str("code") == error else { throw Problem("bounce_test", "Expected \(error), got \(check)") }
    }
    for ext in ["wav", "aiff", "caf"] {
        let (name, ticket) = try submit(
            "native." + ext, ["expectedFrames": 4800], settings: ["bits": "24 位", "rate": "48 kHz"])
        let url = ext == "aiff" ? name.deletingPathExtension().appendingPathExtension("aif") : name
        try autoreleasepool {
            let writer = try AVAudioFile(
                forWriting: url,
                settings: [
                    AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 48000, AVNumberOfChannelsKey: 2,
                    AVLinearPCMBitDepthKey: 24, AVLinearPCMIsFloatKey: false,
                    AVLinearPCMIsBigEndianKey: ext == "aiff",
                ])
            guard let block = AVAudioPCMBuffer(pcmFormat: writer.processingFormat, frameCapacity: 4800),
                let channels = block.floatChannelData
            else { throw Problem("bounce_test", "Empty test buffer") }
            block.frameLength = 4800
            for channel in 0...1 { channels[channel].update(repeating: 0, count: 4800) }
            try writer.write(from: block)
        }
        _ = try poll(ticket, 1, "rendering")
        _ = try poll(ticket, 4, "stable")
        _ = try poll(ticket, 5, "completed")
    }
    let (partial, partialID) = try submit("partial.wav")
    try bytes.dropLast(16).write(to: partial)
    _ = try poll(partialID, 1, "rendering")
    _ = try poll(partialID, 4, "stable")
    _ = try poll(partialID, 5, "failed")
    let (growing, growingID) = try submit("growing.wav")
    try bytes.prefix(600).write(to: growing)
    _ = try poll(growingID, 1, "rendering")
    _ = try poll(growingID, 4, "stable")
    let append = try FileHandle(forWritingTo: growing)
    try append.seekToEnd()
    try append.write(contentsOf: bytes.dropFirst(600))
    try append.close()
    _ = try poll(growingID, 5, "rendering")
    _ = try poll(growingID, 7, "stable")
    _ = try poll(growingID, 8, "completed")
    let (ambiguous, ticket) = try submit("two.wav")
    try bytes.write(to: ambiguous)
    try bytes.write(to: ambiguous.deletingPathExtension().appendingPathExtension("wave"))
    _ = try poll(ticket, 3, "failed")
    let (link, alias) = try submit("link.wav")
    try fm.createSymbolicLink(at: link, withDestinationURL: actual)
    _ = try poll(alias, 1, "failed")
    print("ok - asynchronous bounce receipts, file closure, actual format, stable frames and expiry")
}
