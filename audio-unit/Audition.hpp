#pragma once
#include "Monitor.hpp"
#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstring>
#include <iomanip>
#include <sstream>
#include <string>
#include <vector>

namespace pilot {
// One explicit, forward-only excerpt. No rolling buffer. The control worker
// owns allocation, encoding, expiry and destruction. The audio callback gets
// exclusive ownership of the pre-touched buffer for one block at a time.
class Audition {
    enum class Phase : uint32_t { idle, ready, filling, complete, aborted };
    static_assert(std::atomic<Phase>::is_always_lock_free);
    std::atomic<Phase> phase{Phase::idle};
    std::atomic<uint64_t> heartbeat{0};
    std::atomic<bool> cancel{false};
    std::atomic<uint32_t> progress{0};
    std::vector<float> pcm;
    std::string lease;
    uint64_t lifetime{}, grace{};
    uint32_t tag{}, rate{}, channels{}, length{}, cursor{};
    double firstFrame{}, firstBeat{};

    static uint64_t ticks(double ms) {
        mach_timebase_info_data_t tb{};
        mach_timebase_info(&tb);
        return uint64_t(ms * 1e6 * double(tb.denom) / double(tb.numer));
    }
    static std::string encode(const uint8_t *p, size_t count) {
        constexpr const char *abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        std::string out;
        out.reserve(4 * ((count + 2) / 3));
        for (size_t i = 0; i < count; i += 3) {
            const uint32_t a = p[i], b = i + 1 < count ? p[i + 1] : 0, c = i + 2 < count ? p[i + 2] : 0;
            const uint32_t n = (a << 16) | (b << 8) | c;
            out += abc[n >> 18];
            out += abc[(n >> 12) & 63];
            out += i + 1 < count ? abc[(n >> 6) & 63] : '=';
            out += i + 2 < count ? abc[n & 63] : '=';
        }
        return out;
    }
    void erase() {
        if (!pcm.empty()) {
            volatile float *p = pcm.data();
            for (size_t i = 0; i < pcm.size(); ++i) p[i] = 0;
            std::vector<float>().swap(pcm);
        }
        lease.clear();
        progress.store(0);
    }
    void release() {
        cancel.store(true, std::memory_order_release);
        Phase s = phase.load(std::memory_order_acquire);
        if (s == Phase::filling)
            return; // control worker retries after the current block
        if (s == Phase::idle || phase.compare_exchange_strong(s, Phase::idle, std::memory_order_acq_rel))
            erase();
    }

  public:
    ~Audition() { erase(); }
    bool active() const noexcept {
        const auto p = phase.load(std::memory_order_acquire);
        return p == Phase::filling || p == Phase::ready;
    }
    uint32_t indicator() const noexcept { return active() ? 1 + progress.load() : 0; }
    void interrupt() noexcept { cancel.store(true, std::memory_order_release); }
    // Invoked by the command worker even when the client disappears. No
    // timer wakes an unused instance, and no expired request may be resumed.
    int service() {
        auto s = phase.load(std::memory_order_acquire);
        if (s == Phase::idle)
            return -1;
        const auto now = mach_continuous_time();
        if (cancel.load() || now >= lifetime || now >= heartbeat.load() || s == Phase::aborted)
            release();
        return phase.load() == Phase::idle ? -1 : 60;
    }
    void resetAfterRenderStopped() {
        phase.store(Phase::idle);
        erase();
    }
    std::string command(const std::string &line, const std::string &id, float currentTag, bool bypassed,
                        const Monitor &monitor) {
        static constexpr const char *refused =
            R"({"status":"refused","code":"sample_unavailable","message":"Check the exact instance, ID, uninterrupted playback and capture consent."})";
        service();
        std::istringstream in(line);
        in.imbue(std::locale::classic());
        std::string verb, target, key, extra;
        uint32_t expected = 0;
        if (!(in >> verb >> target >> expected >> key) || target != id || expected == 0 || expected > 999 ||
            key.size() != 36 || key.find_first_not_of("0123456789abcdef-") != std::string::npos)
            return refused;
        if (verb == "DISCARD") {
            if (key != lease || expected != tag || (in >> extra))
                return refused;
            release();
            return R"({"status":"verified"})";
        }
        if (bypassed || currentTag != float(expected))
            return refused;
        if (verb == "EXCERPT") {
            unsigned ms = 0;
            std::string intent;
            if (!(in >> ms >> intent) || (in >> extra) || intent != "ALLOW" || ms < 400 || ms > 12000 ||
                phase.load() != Phase::idle)
                return refused;
            Snapshot s;
            uint64_t when{}, seq{};
            if (!monitor.read(s, when, seq) || mach_absolute_time() - when > ticks(300) ||
                s.v[Snapshot::playing] != 1 || s.v[Snapshot::recording] != 0 ||
                s.v[Snapshot::appliedTag] != currentTag || !std::isfinite(s.v[Snapshot::timelineFrame]) ||
                !(s.v[Snapshot::rate] >= 8000 && s.v[Snapshot::rate] <= 192000) ||
                !(s.v[Snapshot::channels] == 1 || s.v[Snapshot::channels] == 2))
                return refused;
            rate = uint32_t(s.v[Snapshot::rate]);
            channels = uint32_t(s.v[Snapshot::channels]);
            length = uint32_t((uint64_t(rate) * ms + 500) / 1000);
            if (rate != s.v[Snapshot::rate] || !length || length > 1152000)
                return refused;
            pcm.assign(size_t(length) * channels, 0);
            cursor = 0;
            progress.store(0);
            lease = key;
            tag = expected;
            grace = ticks(700);
            const auto now = mach_continuous_time();
            lifetime = now + ticks(ms + 2500);
            heartbeat.store(now + grace);
            cancel.store(false);
            phase.store(Phase::ready, std::memory_order_release);
            return R"({"status":"observed","armed":true})";
        }
        uint32_t offset = 0;
        if (verb != "FETCH" || !(in >> offset) || (in >> extra) || key != lease || tag != expected ||
            offset >= length || cancel.load())
            return refused;
        const auto s = phase.load(std::memory_order_acquire);
        if (s == Phase::aborted || s == Phase::idle)
            return refused;
        heartbeat.store(mach_continuous_time() + grace);
        if (s != Phase::complete)
            return R"({"status":"observed","ready":false})";
        const auto n = std::min(4096u, length - offset);
        std::ostringstream out;
        out.imbue(std::locale::classic());
        out << std::setprecision(17) << "{\"status\":\"observed\",\"ready\":true,\"rate\":" << rate
            << ",\"channels\":" << channels << ",\"total\":" << length << ",\"firstFrame\":" << firstFrame
            << ",\"offset\":" << offset << ",\"count\":" << n;
        if (std::isfinite(firstBeat))
            out << ",\"firstBeat\":" << firstBeat;
        out << ",\"pcm\":\""
            << encode(reinterpret_cast<const uint8_t *>(pcm.data() + offset * channels),
                      size_t(n) * channels * sizeof(float))
            << "\"}";
        return out.str();
    }
    void append(const Snapshot &s, const float *left, const float *right, uint32_t count) noexcept {
        if (phase.load(std::memory_order_relaxed) != Phase::ready)
            return;
        Phase expected = Phase::ready;
        if (!phase.compare_exchange_strong(expected, Phase::filling, std::memory_order_acquire))
            return;
        const auto now = mach_continuous_time();
        const double frame = s.v[Snapshot::timelineFrame];
        if (cancel.load() || now >= heartbeat.load() || now >= lifetime || !std::isfinite(frame) ||
            s.v[Snapshot::appliedTag] != tag || s.v[Snapshot::playing] != 1 ||
            s.v[Snapshot::recording] != 0 || s.v[Snapshot::channels] != channels ||
            s.v[Snapshot::rate] != rate || !left || (channels == 2 && !right) ||
            (cursor && std::abs(frame - firstFrame - cursor) > 0.5)) {
            phase.store(Phase::aborted, std::memory_order_release);
            return;
        }
        if (!cursor) {
            firstFrame = frame;
            firstBeat = s.v[Snapshot::beat];
        }
        const auto n = std::min(count, length - cursor);
        if (channels == 1)
            std::copy_n(left, n, pcm.data() + cursor);
        else {
            float *p = pcm.data() + 2 * cursor;
            for (uint32_t i = 0; i < n; ++i) {
                p[2 * i] = left[i];
                p[2 * i + 1] = right[i];
            }
        }
        cursor += n;
        progress.store(uint32_t(100ull * cursor / length));
        phase.store(cursor == length ? Phase::complete : Phase::ready, std::memory_order_release);
    }
};
} // namespace pilot
