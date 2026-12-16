#pragma once

#include <atomic>
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <mach/mach_time.h>

namespace pilot {
static_assert(std::atomic<double>::is_always_lock_free);
static_assert(std::atomic<uint64_t>::is_always_lock_free);
static_assert(std::atomic<float>::is_always_lock_free);

// Fixed storage. Only the AU render thread writes telemetry and DSP state.
// Control traffic, JSON conversion and file operations stay on the listener.
struct Snapshot {
    enum Index : unsigned {
        rate,
        channels,
        beat,
        tempo,
        meterTop,
        meterBottom,
        downBeat,
        nextBeat,
        playing,
        recording,
        cycle,
        timelineFrame,
        loopLeft,
        loopRight,
        inPeakL,
        inPeakR,
        outPeakL,
        outPeakR,
        rmsL,
        rmsR,
        corr,
        peakHold,
        clipCount,
        frameCount,
        blockFrames,
        invalidSamples,
        appliedGain,
        appliedBalance,
        appliedWidth,
        appliedTag,
        smoothing,
        count
    };
    double v[count]{};
    Snapshot() noexcept { std::fill_n(v, count, NAN); }
};

struct Monitor {
    std::atomic<uint64_t> seq{0}, time{0};
    std::array<std::atomic<double>, Snapshot::count> v{};
    void publish(const Snapshot &s) noexcept {
        seq.fetch_add(1, std::memory_order_acq_rel);
        for (unsigned i = 0; i < Snapshot::count; ++i)
            v[i].store(s.v[i], std::memory_order_relaxed);
        time.store(mach_absolute_time(), std::memory_order_relaxed);
        seq.fetch_add(1, std::memory_order_release);
    }
    bool read(Snapshot &s, uint64_t &stamp, uint64_t &generation) const noexcept {
        for (int retry = 0; retry < 10; ++retry) {
            const auto a = seq.load(std::memory_order_acquire);
            if (!a || (a & 1))
                continue;
            for (unsigned i = 0; i < Snapshot::count; ++i)
                s.v[i] = v[i].load(std::memory_order_relaxed);
            stamp = time.load(std::memory_order_relaxed);
            std::atomic_thread_fence(std::memory_order_acquire);
            if (seq.load(std::memory_order_acquire) == a) {
                generation = a / 2;
                return true;
            }
        }
        return false;
    }
};
struct Smooth {
    float target{1}, current{1}, delta{0};
    unsigned pending{0};
    void reset(float value) noexcept {
        target = current = value;
        delta = 0;
        pending = 0;
    }
    void set(float value, unsigned frames) noexcept {
        if (value == target)
            return;
        target = value;
        pending = frames;
        delta = (target - current) / float(frames);
    }
    float step() noexcept {
        if (pending != 0) {
            current += delta;
            if (--pending == 0)
                current = target;
        }
        return current;
    }
};

struct Processor {
    Smooth gain, balance, width;
    double peakHold{0};
    uint64_t clipCount{0}, processed{0}, bad{0};
    bool first{true};
    void reset() noexcept {
        first = true;
        processed = clipCount = bad = 0;
        peakHold = 0;
    }
    static float clean(float v, float fallback) noexcept { return std::isfinite(v) ? v : fallback; }
    void process(const float *l, const float *r, float *outL, float *outR, unsigned frames, double rate,
                 float trim, float pan, float spread, Snapshot &s) noexcept {
        trim = std::clamp(clean(trim, 0), -60.f, 6.f);
        pan = std::clamp(clean(pan, 0), -100.f, 100.f);
        spread = std::clamp(clean(spread, 100), 0.f, 200.f);
        const float amplitude = trim == 0 ? 1.f : std::pow(10.f, trim / 20.f);
        const unsigned smooth = std::clamp(unsigned(rate * 0.005 + 0.5), 1u, 4096u);
        if (first) {
            gain.reset(amplitude);
            balance.reset(pan * .01f);
            width.reset(spread * .01f);
            first = false;
        }
        gain.set(amplitude, smooth);
        balance.set(pan * .01f, smooth);
        width.set(spread * .01f, smooth);
        double ll = 0, rr = 0, lr = 0;
        float maxInL = 0, maxInR = 0, maxL = 0, maxR = 0;
        for (unsigned i = 0; i < frames; i++) {
            float a = l[i], b = r ? r[i] : a;
            if (!std::isfinite(a)) {
                a = 0;
                bad++;
            }
            if (!std::isfinite(b)) {
                b = 0;
                if (r)
                    bad++;
            }
            maxInL = std::max(maxInL, std::abs(a));
            maxInR = std::max(maxInR, std::abs(b));
            const float g = gain.step(), p = balance.step(), w = width.step();
            const float side = r && w != 1.f ? (a - b) * .5f * (w - 1.f) : 0.f;
            float left = r ? (a + side) * g * (1.f - std::max(0.f, p)) : a * g;
            float right = r ? (b - side) * g * (1.f + std::min(0.f, p)) : left;
            if (!std::isfinite(left)) {
                left = 0;
                bad++;
            }
            if (!std::isfinite(right)) {
                right = 0;
                if (r)
                    bad++;
            }
            outL[i] = left;
            if (outR)
                outR[i] = right;
            maxL = std::max(maxL, std::abs(left));
            maxR = std::max(maxR, std::abs(right));
            ll += double(left) * left;
            rr += double(right) * right;
            lr += double(left) * right;
            if (std::abs(left) >= 1.f)
                ++clipCount;
            if (r && std::abs(right) >= 1.f)
                ++clipCount;
        }
        processed += frames;
        peakHold = std::max(peakHold, double(std::max(maxL, maxR)));
        using S = Snapshot;
        s.v[S::rate] = rate;
        s.v[S::channels] = r ? 2 : 1;
        s.v[S::inPeakL] = maxInL;
        s.v[S::outPeakL] = maxL;
        if (frames)
            s.v[S::rmsL] = std::sqrt(ll / frames);
        if (r) {
            s.v[S::inPeakR] = maxInR;
            s.v[S::outPeakR] = maxR;
            if (frames)
                s.v[S::rmsR] = std::sqrt(rr / frames);
            if (ll > 1e-26 && rr > 1e-26)
                s.v[S::corr] = std::clamp(lr / std::sqrt(ll * rr), -1., 1.);
        }
        s.v[S::peakHold] = peakHold;
        s.v[S::clipCount] = double(clipCount);
        s.v[S::frameCount] = double(processed);
        s.v[S::blockFrames] = frames;
        s.v[S::invalidSamples] = double(bad);
        s.v[S::smoothing] = std::max({gain.pending, balance.pending, width.pending});
        s.v[S::appliedGain] = trim;
        s.v[S::appliedBalance] = pan;
        s.v[S::appliedWidth] = spread;
    }
};
} // namespace pilot
