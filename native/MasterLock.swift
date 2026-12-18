import Darwin
import Foundation

/// Advisory lock on the existing private workspace, without a PID file.
/// fd 3 is duplicated from Node and shares its open file description. A
/// crashed helper cannot release the lock while Node's transaction runs.
enum MasterLock {
    private static let flags = O_RDONLY | O_CLOEXEC | O_DIRECTORY | O_NOFOLLOW_ANY
    private static let borrowed: Int32 = 3

    private static func identity(_ fd: Int32) -> stat? {
        var value = stat()
        guard fstat(fd, &value) == 0, value.st_mode & S_IFMT == S_IFDIR,
            value.st_uid == geteuid(), value.st_mode & 0o7777 == 0o700
        else { return nil }
        return value
    }

    private static func matches(_ path: String, _ original: stat) -> Bool {
        let fd = Darwin.open(path, flags)
        guard fd >= 0 else { return false }
        defer { Darwin.close(fd) }
        guard let current = identity(fd) else { return false }
        return current.st_dev == original.st_dev && current.st_ino == original.st_ino
    }

    private static func send(_ status: String) {
        FileHandle.standardOutput.write(Data((status + "\n").utf8))
    }

    static func run() {
        guard let line = readLine(), line.utf8.count < 16384,
            let packet = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
            let mode = packet["mode"] as? String, mode == "query" || mode == "hold",
            let path = packet["path"] as? String, path.hasPrefix("/"),
            !path.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
            let original = identity(borrowed)
        else { return send("invalid") }
        let key = (path as NSString).lastPathComponent
        let base = (path as NSString).deletingLastPathComponent
        guard base.hasSuffix("/.logic-pilot"), path == base + "/" + key,
            key.utf8.count == 24, key.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) })
        else { return send("invalid") }

        let parent = Darwin.open(base, flags)
        guard parent >= 0 else { return send("invalid") }
        defer { Darwin.close(parent) }
        guard let directory = identity(parent), matches(path, original) else { return send("invalid") }
        let query = mode == "query"
        guard flock(borrowed, (query ? LOCK_SH : LOCK_EX) | LOCK_NB) == 0 else {
            return send(errno == EWOULDBLOCK ? "busy" : "invalid")
        }
        func intact() -> Bool { matches(base, directory) && matches(path, original) }
        // Release a probe immediately. Never unlock a writer explicitly:
        // its lock ends only when both copies of the descriptor are closed.
        if query {
            guard flock(borrowed, LOCK_UN) == 0 else { return send("invalid") }
            return send(intact() ? "free" : "invalid")
        }
        guard intact() else { return send("invalid") }
        send("held")
        guard readLine() == "release" else { return }
        send(intact() ? "released" : "changed")
    }
}
