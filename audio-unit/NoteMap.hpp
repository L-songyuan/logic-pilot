#pragma once
#include <algorithm>
#include <array>
#include <atomic>
#include <cstdint>
#include <limits>

namespace pilot::midifx {

struct Event {
    uint32_t offset = 0;
    uint8_t status = 0, a = 0, b = 0;
    constexpr uint8_t channel() const noexcept { return status & 15; }
    constexpr uint8_t kind() const noexcept { return status & 0xf0; }
    constexpr uint16_t size() const noexcept { return kind() == 0xc0 || kind() == 0xd0 ? 2 : 3; }
    constexpr bool valid() const noexcept { return status >= 0x80 && status < 0xf0 && a < 128 && b < 128; }
};

// Each incoming channel/key has its own FIFO. A release and polyphonic
// aftertouch follow the pitch used at attack even when automation or bypass
// has changed. Out-of-range pitches consume their own matching release.
class NoteMap {
    static constexpr uint8_t silent = 0xff;
    struct Voices {
        static constexpr uint8_t limit = 8;
        std::array<uint8_t, limit> pitches{};
        uint8_t begin = 0, count = 0;
        uint32_t excess = 0;
        bool push(uint8_t pitch) noexcept {
            if (count == limit || excess) {
                if (excess != std::numeric_limits<uint32_t>::max())
                    ++excess;
                return false;
            }
            pitches[(begin + count) % limit] = pitch;
            ++count;
            return true;
        }
        int take() noexcept {
            if (!count) {
                if (excess) {
                    --excess;
                    return silent;
                }
                return -1;
            }
            --count;
            const auto value = pitches[begin];
            begin = (begin + 1) % limit;
            return value;
        }
        int current() const noexcept {
            if (count)
                return pitches[(begin + count - 1) % limit];
            return excess ? silent : -1;
        }
    };
    std::array<std::array<Voices, 128>, 16> notes{};
    std::array<uint32_t, 16> active{};
    uint16_t sustainMask = 0;

  public:
    uint64_t dropped = 0, unmatched = 0;
    void clear(unsigned ch) noexcept {
        for (auto &v : notes[ch]) {
            v.begin = v.count = 0;
            v.excess = 0;
        }
        active[ch] = 0;
    }
    uint16_t liveChannels() const noexcept {
        uint16_t mask = sustainMask;
        for (unsigned ch = 0; ch < 16; ch++)
            if (active[ch])
                mask |= uint16_t(1u << ch);
        return mask;
    }
    unsigned held() const noexcept {
        unsigned n = 0;
        for (const auto count : active)
            n += count;
        return n;
    }
    void reset() noexcept {
        for (unsigned ch = 0; ch < 16; ch++)
            clear(ch);
        sustainMask = 0;
    }
    bool process(Event &e, int transpose, int velocity) noexcept {
        if (!e.valid()) {
            ++dropped;
            return false;
        }
        const auto ch = e.channel();
        auto &voice = notes[ch][e.a];
        if (e.kind() == 0x90 && e.b != 0) {
            const int pitch = int(e.a) + std::clamp(transpose, -24, 24);
            const bool inRange = pitch >= 0 && pitch <= 127;
            if (!voice.push(inRange ? uint8_t(pitch) : silent) || !inRange) {
                ++dropped;
                return false;
            }
            e.a = uint8_t(pitch);
            e.b = uint8_t(std::clamp((int(e.b) * std::clamp(velocity, 1, 200) + 50) / 100, 1, 127));
            ++active[ch];
        } else if (e.kind() == 0x80 || e.kind() == 0x90) {
            const auto pitch = voice.take();
            if (pitch == silent)
                return false;
            if (pitch < 0) {
                ++unmatched;
                return true;
            }
            e.a = uint8_t(pitch);
            --active[ch];
        } else if (e.kind() == 0xa0) {
            const auto pitch = voice.current();
            if (pitch == silent)
                return false;
            if (pitch >= 0)
                e.a = uint8_t(pitch);
        } else if (e.kind() == 0xb0) {
            const uint16_t bit = uint16_t(1u << ch);
            if (e.a == 64) {
                if (e.b >= 64)
                    sustainMask |= bit;
                else
                    sustainMask &= ~bit;
            }
            if (e.a == 121 || e.a == 120)
                sustainMask &= ~bit;
            if (e.a == 120 || e.a >= 123)
                clear(ch);
        }
        return true;
    }
};

// Bounded producer queue. Typical hosts supply events on the render thread.
// A concurrent producer or overrun never locks or allocates. The next render
// releases active channels in this instance's output stream on a discontinuity.
template <uint32_t Capacity> class Events {
    static_assert(Capacity >= 2 && !(Capacity & (Capacity - 1)));
    static_assert(std::atomic<uint32_t>::is_always_lock_free);
    std::array<Event, Capacity> queue{};
    std::atomic<uint32_t> head{0}, tail{0};
    std::atomic_flag producer = ATOMIC_FLAG_INIT;
    std::atomic<bool> lost{false};

  public:
    std::atomic<uint32_t> overruns{0};
    void invalidate() noexcept { lost.store(true, std::memory_order_release); }
    bool push(Event e) noexcept {
        if (!e.valid())
            return false;
        if (!producer.test_and_set(std::memory_order_acquire)) {
            const auto h = head.load(std::memory_order_relaxed);
            if (h - tail.load(std::memory_order_acquire) < Capacity) {
                queue[h & (Capacity - 1)] = e;
                head.store(h + 1, std::memory_order_release);
                producer.clear(std::memory_order_release);
                return true;
            }
            producer.clear(std::memory_order_release);
        }
        overruns.fetch_add(1, std::memory_order_relaxed);
        invalidate();
        return false;
    }
    // Consumers see one finite snapshot. Newer events go to the next block.
    bool drain(std::array<Event, Capacity> &dest, unsigned &count) noexcept {
        count = 0;
        const auto h = head.load(std::memory_order_acquire);
        if (lost.exchange(false, std::memory_order_acq_rel)) {
            tail.store(h, std::memory_order_release);
            return false;
        }
        for (auto t = tail.load(std::memory_order_relaxed); t != h; ++t)
            dest[count++] = queue[t & (Capacity - 1)];
        tail.store(h, std::memory_order_release);
        return true;
    }
};
} // namespace pilot::midifx
