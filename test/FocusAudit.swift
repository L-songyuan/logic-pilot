import AppKit
import Foundation

// Only record whether Logic takes focus, never the names of other applications.
let length = max(1, min(1800, Double(CommandLine.arguments.dropFirst().first ?? "60") ?? 60))
let start = ProcessInfo.processInfo.systemUptime
let workspace = NSWorkspace.shared
var samples = 0
var foreground = 0
var activated = 0
var unhidden = 0
func isLogic(_ app: NSRunningApplication?) -> Bool { app?.bundleIdentifier == "com.apple.logic10" }
let events = workspace.notificationCenter
let watch = events.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) {
    n in
    if isLogic(n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication) { activated += 1 }
}
let show = events.addObserver(forName: NSWorkspace.didUnhideApplicationNotification, object: nil, queue: .main) { n in
    if isLogic(n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication) { unhidden += 1 }
}
while ProcessInfo.processInfo.systemUptime - start < length {
    samples += 1
    if isLogic(workspace.frontmostApplication) { foreground += 1 }
    _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.015))
}
events.removeObserver(watch)
events.removeObserver(show)
let data: [String: Any] = [
    "seconds": length, "samples": samples, "logicFrontSamples": foreground, "activations": activated,
    "unhidden": unhidden,
]
print(String(data: try JSONSerialization.data(withJSONObject: data, options: .sortedKeys), encoding: .utf8)!)
