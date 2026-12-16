#pragma once
#include <arpa/inet.h>
#include <atomic>
#include <array>
#if !defined(LOGIC_PILOT_MIDI_FX)
#include <functional>
#endif
#include <cerrno>
#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <poll.h>
#include <pwd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#include <string>
#include <thread>
#include <utility>

namespace pilot {
// The audio callback has no access to this object. A single worker handles
// bounded commands from processes owned by the same local user. No TCP/UDP.
class LocalPort {
    int server{-1};
    int wake[2]{-1, -1};
    std::atomic<bool> running{false};
    std::thread worker;
    std::string path;
    static bool safeDirectory(const std::string &dir) {
        if (::mkdir(dir.c_str(), 0700) != 0 && errno != EEXIST)
            return false;
        struct stat st{};
        return ::lstat(dir.c_str(), &st) == 0 && S_ISDIR(st.st_mode) && st.st_uid == geteuid() &&
               (st.st_mode & 0077) == 0;
    }
    bool prepare() {
        struct passwd record{}, *result = nullptr;
        char storage[16384]{};
        if (getpwuid_r(geteuid(), &record, storage, sizeof(storage), &result) != 0 || !result ||
            !record.pw_dir)
            return false;
        auto parent = std::string(record.pw_dir) + "/Library/Caches/local.logicpilot";
        if (!safeDirectory(parent) || !safeDirectory(parent + "/ipc"))
            return false;
        char nonce[17] = {};
        std::snprintf(nonce, sizeof(nonce), "%08x%08x", arc4random(), arc4random());
#if defined(LOGIC_PILOT_RACK)
        id = std::string("rk-") + nonce;
#elif defined(LOGIC_PILOT_MIDI_FX)
        id = std::string("mf-") + nonce;
#else
        id = std::string("au-") + nonce;
#endif
        auto dest = parent + "/ipc/" + id + ".sock";
        sockaddr_un addr{};
        if (dest.size() >= sizeof(addr.sun_path))
            return false;
        addr.sun_family = AF_UNIX;
        addr.sun_len = sizeof(addr);
        std::memcpy(addr.sun_path, dest.c_str(), dest.size() + 1);
        if (::pipe(wake) != 0)
            return false;
        for (int fd : wake)
            ::fcntl(fd, F_SETFD, FD_CLOEXEC);
        server = ::socket(AF_UNIX, SOCK_STREAM, 0);
        if (server < 0)
            return false;
        ::fcntl(server, F_SETFD, FD_CLOEXEC);
        if (::bind(server, reinterpret_cast<sockaddr *>(&addr), sizeof(addr)) != 0)
            return false;
        path = std::move(dest);
        return ::chmod(path.c_str(), 0600) == 0 && ::listen(server, 8) == 0;
    }
    static void writeFrame(int fd, const std::string &line) {
#if defined(LOGIC_PILOT_MIDI_FX)
        if (line.size() > 8192)
#else
        // Audio excerpts use bounded base64 chunks. MIDI never transfers audio.
        if (line.size() > 65536)
#endif
            return;
        size_t cursor = 0;
        while (cursor < line.size()) {
            auto n = ::send(fd, line.data() + cursor, line.size() - cursor, 0);
            if (n < 0 && errno == EINTR)
                continue;
            if (n <= 0)
                break;
            cursor += static_cast<size_t>(n);
        }
    }
    template <class Handler> void serveOne(int fd, Handler &handle) {
        uid_t uid = 0;
        gid_t gid = 0;
        if (getpeereid(fd, &uid, &gid) != 0 || uid != geteuid())
            return;
        int noSig = 1;
        ::setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSig, sizeof(noSig));
        timeval tv{0, 100000};
        ::setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
        ::setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
#if defined(LOGIC_PILOT_MIDI_FX)
        std::array<char, 256> payload{};
#else
        std::array<char, 8704> payload{};
#endif
        size_t size = 0;
        auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(120);
        while (size < payload.size() && running.load() && std::chrono::steady_clock::now() < deadline) {
            auto n = ::recv(fd, payload.data() + size, payload.size() - size, 0);
            if (n <= 0)
                return;
            size += static_cast<size_t>(n);
            if (payload[size - 1] == '\n') {
                if (!running.load())
                    return;
                std::string line(payload.data(), size - 1);
                if (line.find_first_of("\n\r") != std::string::npos || line.find('\0') != std::string::npos)
                    return;
                writeFrame(fd, handle(line) + "\n");
                return;
            }
        }
    }

  public:
    std::string id;
    LocalPort() = default;
    LocalPort(const LocalPort &) = delete;
    LocalPort &operator=(const LocalPort &) = delete;
#if defined(LOGIC_PILOT_MIDI_FX)
    template <class Handler> void start(Handler handle) noexcept {
#else
    template <class Handler> void start(Handler handle, std::function<int()> housekeeping = {}) noexcept {
#endif
        if (running.load())
            return;
        try {
            if (!prepare()) {
                stop();
                return;
            }
            running.store(true);
#if defined(LOGIC_PILOT_MIDI_FX)
            worker = std::thread([this, handle]() mutable {
#else
            worker = std::thread([this, handle, housekeeping]() mutable {
#endif
                while (running.load()) {
                    pollfd fds[2] = {{server, POLLIN, 0}, {wake[0], POLLIN, 0}};
#if defined(LOGIC_PILOT_MIDI_FX)
                    const auto rc = ::poll(fds, 2, -1);
#else
                    const auto rc = ::poll(fds, 2, housekeeping ? housekeeping() : -1);
#endif
                    if ((rc < 0 && errno != EINTR) || fds[1].revents != 0)
                        break;
                    if (!running.load() || rc <= 0 || !(fds[0].revents & POLLIN))
                        continue;
                    const int fd = ::accept(server, nullptr, nullptr);
                    if (fd < 0)
                        continue;
                    ::fcntl(fd, F_SETFD, FD_CLOEXEC);
                    try {
                        serveOne(fd, handle);
                    } catch (...) {
                    }
                    ::close(fd);
                }
            });
        } catch (...) {
            stop();
        }
    }
    void stop() noexcept {
        running.store(false);
        if (wake[1] >= 0) {
            ::close(wake[1]);
            wake[1] = -1;
        }
        if (worker.joinable())
            worker.join();
        if (wake[0] >= 0) {
            ::close(wake[0]);
            wake[0] = -1;
        }
        if (server >= 0)
            ::close(server);
        server = -1;
        if (!path.empty())
            ::unlink(path.c_str());
        path.clear();
    }
    ~LocalPort() { stop(); }
};
} // namespace pilot
