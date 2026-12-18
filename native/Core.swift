import AppKit
import ApplicationServices
import CryptoKit
import Foundation

typealias Obj = [String: Any]
let logicBundle = "com.apple.logic10"
let fm = FileManager.default
func hashKey(_ parts: String...) -> String {
    let data = (try? JSONSerialization.data(withJSONObject: parts)) ?? Data()
    return SHA256.hash(data: data).prefix(10).map { String(format: "%02x", $0) }.joined()
}
func ms(_ n: Int) { if n > 0 { Thread.sleep(forTimeInterval: Double(n) / 1000) } }
func waitFor<T>(_ seconds: Double, step: Int = 55, _ body: () -> T?) -> T? {
    let end = ProcessInfo.processInfo.systemUptime + seconds
    repeat {
        if let value = body() { return value }
        if ProcessInfo.processInfo.systemUptime >= end { break }
        ms(step)
    } while true
    return nil
}
func compact(_ input: [String: Any?]) -> Obj { input.compactMapValues { $0 } }
func norm(_ text: String) -> String {
    text.folding(options: [.caseInsensitive, .widthInsensitive], locale: Locale(identifier: "en_US_POSIX"))
        .components(separatedBy: .whitespacesAndNewlines).joined()
        .replacingOccurrences(of: "…", with: "").replacingOccurrences(of: "...", with: "")
        .replacingOccurrences(of: "“", with: "").replacingOccurrences(of: "”", with: "")
        .replacingOccurrences(of: "\"", with: "")
}
func matches(_ text: String, _ candidates: [String]) -> Bool {
    candidates.contains(where: { norm($0) == norm(text) })
}
func decimal(_ v: Any?) -> Double? {
    if let n = v as? NSNumber { return n.doubleValue }
    guard let s = v as? String else { return nil }
    let t = s.replacingOccurrences(of: "−", with: "-").replacingOccurrences(of: ",", with: ".")
    guard let r = t.range(of: #"[+-]?[0-9]+(?:\.[0-9]+)?"#, options: .regularExpression) else { return nil }
    return Double(t[r])
}
extension Dictionary where Key == String, Value == Any {
    func str(_ k: String) -> String { self[k] as? String ?? "" }
    func int(_ k: String, _ fallback: Int = 0) -> Int { (self[k] as? NSNumber)?.intValue ?? fallback }
    func number(_ k: String) -> Double? { (self[k] as? NSNumber)?.doubleValue }
    func flag(_ k: String) -> Bool { (self[k] as? NSNumber)?.boolValue == true }
    func strings(_ k: String) -> [String] { self[k] as? [String] ?? [] }
    func require(_ k: String) throws -> String {
        let s = str(k)
        guard !s.isEmpty else { throw Problem("missing_argument", "Provide \(k).") }
        return s
    }
}
struct Problem: Error {
    let code: String, message: String, details: Obj
    init(_ code: String, _ message: String, _ details: Obj = [:]) {
        self.code = code
        self.message = message
        self.details = details
    }
}
func result(_ status: String, _ data: Obj, _ evidence: String = "") -> Obj {
    var o = data
    o["status"] = status
    if !evidence.isEmpty { o["evidence"] = evidence }
    return o
}
func verified(_ data: Obj, _ evidence: String) -> Obj { result("verified", data, evidence) }
func observed(_ data: Obj) -> Obj { result("observed", data) }
func sent(_ data: Obj, _ detail: String) -> Obj { result("unverified", data, detail) }

/// Track dispatch, separately from verification. Any failure after a write is ambiguous.
enum Dispatch {
    static var writes: [String] = []
    static func mark(_ label: String) {
        if writes.count < 32 { writes.append(label) }
    }
    static func failure(_ problem: Problem) -> Obj {
        let status = writes.isEmpty ? "refused" : "uncertain"
        return result(
            [
                "code": problem.code, "message": problem.message, "details": problem.details,
                "dispatched": writes, "retryWithoutInspection": false,
            ], status: status)
    }
    private static func result(_ dict: Obj, status: String) -> Obj {
        var o = dict
        o["status"] = status
        return o
    }
}

/// A lock lasts only for the native call. No PID file ownership, no lingering daemon.
struct ExclusiveAccess {
    let fd: Int32
    init() throws {
        let dir = try fm.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("local.logicpilot")
        try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        fd = open(dir.appendingPathComponent("logic.lock").path, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw Problem("lock_failed", "Cannot create the per-user Logic control lock.") }
        if flock(fd, LOCK_EX | LOCK_NB) != 0 {
            close(fd)
            throw Problem(
                "busy", "Another Logic Pilot command is in progress. Inspect the current state before retrying.")
        }
    }
    func release() {
        _ = flock(fd, LOCK_UN)
        close(fd)
    }
}

extension CGRect {
    var json: [Double] { [minX, minY, width, height].map { (Double($0) * 10).rounded() / 10 } }
    var center: CGPoint { CGPoint(x: midX, y: midY) }
}

struct Element {
    let ax: AXUIElement
    let route: [Int]
    init(_ ax: AXUIElement, _ route: [Int] = []) {
        self.ax = ax
        self.route = route
    }
    func raw(_ key: String) -> CFTypeRef? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(ax, key as CFString, &value) == .success else { return nil }
        return value
    }
    func ref(_ key: String) -> Element? {
        guard let v = raw(key), CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
        return Element(v as! AXUIElement)
    }
    func string(_ key: String) -> String { raw(key) as? String ?? "" }
    func bool(_ key: String) -> Bool? { (raw(key) as? NSNumber)?.boolValue }
    var role: String { string("AXRole") }
    var subrole: String { string("AXSubrole") }
    var title: String { string("AXTitle") }
    var desc: String { string("AXDescription") }
    var identifier: String { string("AXIdentifier") }
    var vd: String { string("AXValueDescription") }
    var label: String {
        let d = desc
        return d.isEmpty ? title : d
    }
    var value: Any? { Self.sanitized(raw("AXValue")) }
    var number: Double? { decimal(value) }
    // Some Logic custom views return false for *any* unsupported boolean
    // attribute. Honor AXEnabled when it is actually advertised.
    var enabled: Bool { bool("AXEnabled") != false || !attributes.contains("AXEnabled") }
    var actions: [String] {
        var arr: CFArray?
        AXUIElementCopyActionNames(ax, &arr)
        return arr as? [String] ?? []
    }
    var attributes: [String] {
        var arr: CFArray?
        AXUIElementCopyAttributeNames(ax, &arr)
        return arr as? [String] ?? []
    }
    var frame: CGRect? {
        guard let v = raw("AXFrame"), CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
        var r = CGRect.zero
        guard AXValueGetValue(v as! AXValue, .cgRect, &r), r.minX.isFinite, r.minY.isFinite, r.width.isFinite,
            r.height.isFinite
        else { return nil }
        return r
    }
    static func sanitized(_ raw: Any?) -> Any? {
        if let s = raw as? String { return String(s.prefix(2048)) }
        if let n = raw as? NSNumber, n.doubleValue.isFinite { return n }
        if let u = raw as? URL { return u.absoluteString }
        return nil
    }
    func batch(_ keys: [String]) -> Obj {
        var arr: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(ax, keys as CFArray, [], &arr) == .success,
            let data = arr as? [Any], data.count == keys.count
        else {
            return Dictionary(
                uniqueKeysWithValues: keys.compactMap { k -> (String, Any)? in
                    guard let v = Self.sanitized(raw(k)) else { return nil }
                    return (k, v)
                })
        }
        var o = Obj()
        for (k, v) in zip(keys, data) { o[k] = Self.sanitized(v) }
        return o
    }
    func elements(_ key: String) -> [Element] {
        if let arr = raw(key) as? [AXUIElement] { return arr.enumerated().map { Element($1, route + [$0]) } }
        guard key == "AXChildren" else { return [] }
        // Automation lanes can leave holes in AXChildren. Preserve AX indices,
        // and never substitute the next track for an inaccessible row.
        let n = count
        guard n > 0, n <= 5000 else { return [] }
        var result = [Element]()
        func range(_ index: Int, _ length: Int) {
            var answer: CFArray?
            let e = AXUIElementCopyAttributeValues(ax, key as CFString, index, length, &answer)
            if e == .success, let items = answer as? [AXUIElement], items.count == length {
                result += items.enumerated().map { Element($1, route + [index + $0]) }
            } else if length > 1 && e != .cannotComplete && e != .invalidUIElement {
                let left = length / 2
                range(index, left)
                range(index + left, length - left)
            }
        }
        range(0, n)
        return result
    }
    var children: [Element] { elements("AXChildren") }
    var count: Int {
        var n = 0
        guard AXUIElementGetAttributeValueCount(ax, "AXChildren" as CFString, &n) == .success else { return 0 }
        return max(n, 0)
    }
    func at(_ path: [Int]) -> Element? {
        var e = self
        for i in path {
            guard i >= 0 else { return nil }
            var arr: CFArray?
            guard AXUIElementCopyAttributeValues(e.ax, "AXChildren" as CFString, i, 1, &arr) == .success,
                let child = (arr as? [AXUIElement])?.first
            else {
                guard let candidate = e.children.first(where: { $0.route.last == i }) else { return nil }
                e = candidate
                continue
            }
            e = Element(child, e.route + [i])
        }
        return e
    }
    func canSet(_ attr: String = "AXValue") -> Bool {
        var set = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(ax, attr as CFString, &set) == .success && set.boolValue
    }
    func action(_ key: String = "AXPress", stoppingTransport: Bool = false) throws {
        try ControlMode.checkElement(self, action: key)
        if !stoppingTransport { try ControlMode.checkCooperation(force: true) }
        guard enabled, actions.contains(key) else {
            throw Problem(
                "action_unavailable", "\(key) unavailable or disabled.",
                ["role": role, "label": label, "actions": actions])
        }
        Dispatch.mark(key)
        let err = AXUIElementPerformAction(ax, key as CFString)
        guard err == .success else { throw Problem("ax_action", "\(key) returned \(err.rawValue). Reread state.") }
    }
    func set(_ val: Any, attr: String = "AXValue") throws {
        if !ControlMode.interactive && !["AXValue", "AXSelected", "AXSelectedRows"].contains(attr) {
            throw ControlMode.blocked("Changing focus, visibility or geometry is disabled.")
        }
        guard enabled, canSet(attr) else {
            throw Problem("not_writable", "\(attr) is not writable.", ["role": role, "label": label])
        }
        try ControlMode.checkCooperation(force: true)
        Dispatch.mark("set \(attr)")
        let err = AXUIElementSetAttributeValue(ax, attr as CFString, val as CFTypeRef)
        guard err == .success else { throw Problem("ax_set", "\(attr) returned \(err.rawValue). Reread state.") }
    }
    func same(_ other: Element) -> Bool { CFEqual(ax, other.ax) }
    func isInside(_ ancestor: Element) -> Bool {
        var cur: Element? = self
        for _ in 0...45 {
            guard let c = cur else { break }
            if c.same(ancestor) { return true }
            cur = c.ref("AXParent")
        }
        return false
    }
    /// Breadth-first with explicit bounds. Do not enumerate the entire patch library or piano roll for a toolbar lookup.
    func scan(depth: Int, limit: Int = 900, descend: (Element) -> Bool = { _ in true }, visit: (Element) -> Bool) -> (
        count: Int, cut: Bool
    ) {
        var queue = [self]
        var pos = 0
        var cut = false
        while pos < queue.count && pos < limit {
            let e = queue[pos]
            pos += 1
            if !visit(e) { return (pos, true) }
            if e.route.count - route.count >= depth || !descend(e) { continue }
            let room = max(0, limit - queue.count)
            if room == 0 {
                if e.count > 0 { cut = true }
                continue
            }
            let cs = e.children
            if cs.count > room { cut = true }
            queue.append(contentsOf: cs.prefix(room))
        }
        return (pos, cut)
    }
    func find(_ depth: Int, limit: Int = 900, descend: (Element) -> Bool = { _ in true }, _ test: (Element) -> Bool)
        -> Element?
    {
        var found: Element?
        _ = scan(depth: depth, limit: limit, descend: descend) { el in
            if test(el) {
                found = el
                return false
            }
            return true
        }
        return found
    }
    func all(_ depth: Int, limit: Int = 900, descend: (Element) -> Bool = { _ in true }, _ test: (Element) -> Bool)
        -> [Element]
    {
        var out: [Element] = []
        _ = scan(depth: depth, limit: limit, descend: descend) { el in
            if test(el) { out.append(el) }
            return true
        }
        return out
    }
}
