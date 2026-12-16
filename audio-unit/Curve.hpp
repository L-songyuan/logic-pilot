#pragma once
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdint>

namespace pilot {
struct Curve {
    static constexpr uint32_t maxPoints = 48;
    uint32_t count = 0, tag = 0;
    float base = 0;
    uint64_t revision = 0;
    std::array<double, maxPoints> beat{};
    std::array<float, maxPoints> value{};
    bool applicable(double now, int bridgeID, float current, bool playing,
                    bool knownStoppedRecording) const noexcept {
        return count >= 2 && count <= maxPoints && playing && knownStoppedRecording && int(tag) == bridgeID &&
               std::isfinite(now) && std::isfinite(current) && std::abs(current - base) <= 0.00001 &&
               now >= beat[0] && now <= beat[count - 1];
    }
    float interpolate(double now) const noexcept {
        if (count < 2 || count > maxPoints || !std::isfinite(now))
            return base;
        if (now <= beat[0])
            return value[0];
        if (now >= beat[count - 1])
            return value[count - 1];
        uint32_t a = 0, b = count - 1;
        while (b > a + 1) {
            const auto mid = (a + b) / 2;
            if (beat[mid] <= now)
                a = mid;
            else
                b = mid;
        }
        return value[a] + float((now - beat[a]) / (beat[b] - beat[a])) * (value[b] - value[a]);
    }
};

// One serialized command worker writes, the render callback only reads.
// Zero allocations or locks in the render path. A simultaneous publication
// may defer use by one block but cannot expose a partially published curve.
class SharedCurve {
    std::atomic<uint64_t> version{0};
    std::atomic<uint32_t> tag{0}, count{0};
    std::atomic<float> base{0};
    std::array<std::atomic<double>, Curve::maxPoints> beats{};
    std::array<std::atomic<float>, Curve::maxPoints> values{};

  public:
    uint64_t revision() const noexcept { return version.load(std::memory_order_acquire) / 2; }
    void publish(const Curve &c) noexcept {
        version.fetch_add(1, std::memory_order_acq_rel);
        const auto n = std::min(c.count, Curve::maxPoints);
        tag.store(c.tag, std::memory_order_relaxed);
        base.store(c.base, std::memory_order_relaxed);
        count.store(n, std::memory_order_relaxed);
        for (uint32_t i = 0; i < n; i++) {
            beats[i].store(c.beat[i], std::memory_order_relaxed);
            values[i].store(c.value[i], std::memory_order_relaxed);
        }
        version.fetch_add(1, std::memory_order_release);
    }
    bool load(Curve &target) const noexcept {
        const auto seq = version.load(std::memory_order_acquire);
        if (seq & 1)
            return false;
        if (target.revision == seq / 2)
            return true;
        Curve staged{};
        staged.count = count.load(std::memory_order_relaxed);
        staged.tag = tag.load(std::memory_order_relaxed);
        staged.base = base.load(std::memory_order_relaxed);
        if (staged.count > Curve::maxPoints)
            return false;
        for (uint32_t i = 0; i < staged.count; i++) {
            staged.beat[i] = beats[i].load(std::memory_order_relaxed);
            staged.value[i] = values[i].load(std::memory_order_relaxed);
        }
        std::atomic_thread_fence(std::memory_order_acquire);
        if (version.load(std::memory_order_acquire) != seq)
            return false;
        staged.revision = seq / 2;
        target = staged;
        return true;
    }
};
} // namespace pilot
