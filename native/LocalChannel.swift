import Darwin
import Foundation

/// Local-only, length-bounded RPC used by the optional MIDI surface and AU instances.
/// Each side verifies the effective UID. Socket paths never come from tool arguments.
enum LocalChannel {
    static let maxBytes = 128 * 1024
    static var directory: URL {
        let home =
            getpwuid(geteuid()).map { String(cString: $0.pointee.pw_dir) } ?? fm.homeDirectoryForCurrentUser.path
        return URL(fileURLWithPath: home).appendingPathComponent(
            "Library/Caches/local.logicpilot/ipc", isDirectory: true)
    }
    static func ensureDirectory() throws {
        for url in [directory.deletingLastPathComponent(), directory] {
            if mkdir(url.path, 0o700) != 0 && errno != EEXIST {
                throw Problem("ipc_directory", "Cannot create the private IPC folder.")
            }
            var st = stat()
            guard lstat(url.path, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR, st.st_uid == geteuid(),
                (st.st_mode & 0o077) == 0
            else {
                throw Problem(
                    "ipc_permissions", "The IPC folder must be a private directory owned by this user.",
                    ["path": url.path])
            }
        }
    }
    static func socketPath(_ key: String) throws -> String {
        guard
            key == "surface"
                || (key.utf8.count == 19 && (key.hasPrefix("au-") || key.hasPrefix("mf-") || key.hasPrefix("rk-"))
                    && key.utf8.dropFirst(3).allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }))
        else {
            throw Problem("invalid_endpoint", "Use an endpoint from discovery.")
        }
        let name = directory.appendingPathComponent(key + ".sock").path
        guard name.utf8.count < 104 else {
            throw Problem("socket_name", "Home folder path too long for a UNIX socket.")
        }
        return name
    }
    static func addr<T>(_ path: String, _ body: (UnsafePointer<sockaddr>, socklen_t) -> T) -> T {
        var a = sockaddr_un()
        a.sun_family = sa_family_t(AF_UNIX)
        a.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        withUnsafeMutableBytes(of: &a.sun_path) { dst in path.utf8CString.withUnsafeBytes { dst.copyBytes(from: $0) }
        }
        return withUnsafePointer(to: &a) { p in
            p.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                body($0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
    }
    static func socketFD() throws -> Int32 {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Problem("ipc_socket", "Cannot create a UNIX socket.") }
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)
        return fd
    }
    static func prepare(_ fd: Int32, timeoutMs: Int) throws {
        var uid: uid_t = 0
        var gid: gid_t = 0
        guard getpeereid(fd, &uid, &gid) == 0, uid == geteuid() else {
            throw Problem("wrong_peer", "IPC peer belongs to another account.")
        }
        var one: Int32 = 1
        var tv = timeval(tv_sec: timeoutMs / 1000, tv_usec: Int32((timeoutMs % 1000) * 1000))
        _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        for k in [SO_SNDTIMEO, SO_RCVTIMEO] {
            _ = setsockopt(fd, SOL_SOCKET, k, &tv, socklen_t(MemoryLayout<timeval>.size))
        }
    }
    static func sendLine(_ fd: Int32, _ data: Data) throws {
        guard data.count <= maxBytes, !data.contains(10) else {
            throw Problem("ipc_request", "Invalid frame length or line break.")
        }
        let packet = data + Data([10])
        try packet.withUnsafeBytes { buf in
            var offset = 0
            while offset < buf.count {
                let written = Darwin.send(fd, buf.baseAddress!.advanced(by: offset), buf.count - offset, 0)
                if written < 0 && errno == EINTR { continue }
                guard written > 0 else {
                    throw Problem("ipc_send", "Failed to submit a local command. Inspect the target before retrying.")
                }
                offset += written
            }
        }
    }
    static func readLine(_ fd: Int32, max: Int = maxBytes) throws -> Data {
        var buf = [UInt8](repeating: 0, count: 4096)
        var out = Data()
        while out.count <= max {
            let n = Darwin.recv(fd, &buf, 4096, 0)
            if n < 0 && errno == EINTR { continue }
            guard n > 0 else { throw Problem("ipc_no_response", "Local endpoint did not reply. Refresh its status.") }
            if let i = buf.prefix(n).firstIndex(of: 10) {
                guard out.count + i <= max else { break }
                out.append(contentsOf: buf.prefix(i))
                return out
            }
            out.append(contentsOf: buf.prefix(n))
        }
        throw Problem("ipc_response_too_large", "Endpoint returned an oversized frame.")
    }
    static func request(_ endpoint: String, line: Data, timeoutMs: Int = 1200, write: Bool = false) throws -> Obj {
        let path = try socketPath(endpoint)
        var st = stat()
        guard lstat(path, &st) == 0, (st.st_mode & S_IFMT) == S_IFSOCK, st.st_uid == geteuid() else {
            throw Problem("offline", "No local endpoint. Refresh discovery.")
        }
        let fd = try socketFD()
        defer { close(fd) }
        guard addr(path, { Darwin.connect(fd, $0, $1) }) == 0 else {
            throw Problem("offline", "The previous session has ended. Refresh discovery.")
        }
        try prepare(fd, timeoutMs: timeoutMs)
        if write { Dispatch.mark("local command") }
        try sendLine(fd, line)
        let response = try readLine(fd)
        guard let json = try JSONSerialization.jsonObject(with: response) as? Obj else {
            throw Problem("ipc_encoding", "Invalid reply from local endpoint.")
        }
        return json
    }
}
