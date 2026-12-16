#include <AudioUnitSDK/AUEffectBase.h>
#include <AudioToolbox/AudioToolbox.h>
#include <AudioUnit/AudioUnit.h>
#include "LocalPort.hpp"
#include "Monitor.hpp"
#include <locale>
#include <sstream>
#include <iomanip>

namespace {
struct Descriptor {
    const char *key;
    const char *label;
    AudioUnitParameterUnit unit;
    float low, high, initial;
};
constexpr Descriptor params[] = {
    {"trim", "Trim", kAudioUnitParameterUnit_Decibels, -60.f, 6.f, 0.f},
    {"balance", "Balance", kAudioUnitParameterUnit_Percent, -100.f, 100.f, 0.f},
    {"width", "Stereo Width", kAudioUnitParameterUnit_Percent, 0.f, 200.f, 100.f},
    {"tag", "Bridge ID", kAudioUnitParameterUnit_Indexed, 0.f, 999.f, 0.f}};
constexpr const char *telemetry[] = {
    "rate",           "channels",       "beat",        "tempo",          "meterTop",     "meterBottom",
    "downBeat",       "nextBeat",       "playing",     "recording",      "cycle",        "timelineFrame",
    "loopLeft",       "loopRight",      "inPeakL",     "inPeakR",        "outPeakL",     "outPeakR",
    "rmsL",           "rmsR",           "correlation", "peakHold",       "clipCount",    "frameCount",
    "blockFrames",    "invalidSamples", "appliedTrim", "appliedBalance", "appliedWidth", "appliedTag",
    "smoothingFrames"};
static_assert(std::size(telemetry) == pilot::Snapshot::count);
} // namespace

class PilotBridge final : public ausdk::AUEffectBase {
    pilot::Monitor monitor;
    pilot::Processor dsp;
    pilot::LocalPort local;
    std::atomic<bool> bypass{false};

    std::string info() {
        std::ostringstream o;
        o.imbue(std::locale::classic());
        o << std::setprecision(15) << "{\"status\":\"observed\",\"api\":2,\"instance\":\"" << local.id
          << "\",\"pid\":" << getpid();
        o << ",\"bypass\":" << (bypass.load() ? "true" : "false") << ",\"parameters\":{";
        for (unsigned i = 0; i < std::size(params); ++i) {
            const float val = GetParameterRT(i);
            if (i)
                o << ',';
            o << '"' << params[i].key << "\":";
            if (std::isfinite(val))
                o << val;
            else
                o << "null";
        }
        o << '}';
        uint64_t time{}, serial{};
        pilot::Snapshot s;
        if (monitor.read(s, time, serial)) {
            mach_timebase_info_data_t timing{};
            mach_timebase_info(&timing);
            const auto age =
                double(mach_absolute_time() - time) * double(timing.numer) / double(timing.denom) / 1e6;
            o << ",\"sequence\":" << serial << ",\"ageMs\":" << age << ",\"render\":{";
            bool comma = false;
            for (unsigned i = 0; i < pilot::Snapshot::count; ++i) {
                if (!std::isfinite(s.v[i]))
                    continue;
                if (comma)
                    o << ',';
                o << '"' << telemetry[i] << "\":" << s.v[i];
                comma = true;
            }
            o << '}';
        }
        o << '}';
        return o.str();
    }
    std::string handle(const std::string &request) {
        if (request == "GET")
            return info();
        std::istringstream i(request);
        i.imbue(std::locale::classic());
        std::string verb, token, extra;
        unsigned idx = 0;
        double expected = 0, value = 0;
        if (!(i >> verb >> token >> idx >> expected >> value) || verb != "SET" || token != local.id ||
            idx >= std::size(params) || (i >> extra) || !std::isfinite(expected) || !std::isfinite(value) ||
            value < params[idx].low || value > params[idx].high || (idx == 3 && std::trunc(value) != value)) {
            return R"({"status":"refused","code":"invalid_parameter","message":"Choose a valid bridge parameter and value."})";
        }
        if (std::abs(double(GetParameterRT(idx)) - expected) > 0.00001) {
            return R"({"status":"refused","code":"changed","message":"Parameter changed. Read the instance again."})";
        }
        // These parameters live in AUBase's RT-safe global parameter storage.
        // Notify the host outside rendering. Host automation may overwrite them.
        const auto rc = AUBase::SetParameter(idx, kAudioUnitScope_Global, 0, static_cast<float>(value), 0);
        if (rc != noErr)
            return R"({"status":"uncertain","code":"host_parameter","message":"Could not set parameter."})";
        AudioUnitParameter param{GetComponentInstance(), idx, kAudioUnitScope_Global, 0};
        AUParameterListenerNotify(nullptr, nullptr, &param);
        return info();
    }
    void host(pilot::Snapshot &s) noexcept {
        using S = pilot::Snapshot;
        double beat = 0, tempo = 0, down = 0;
        UInt32 delta = 0, den = 0;
        float top = 0;
        if (CallHostBeatAndTempo(&beat, &tempo) == noErr) {
            s.v[S::beat] = beat;
            if (tempo > 0)
                s.v[S::tempo] = tempo;
        }
        if (CallHostMusicalTimeLocation(&delta, &top, &den, &down) == noErr && top > 0 && den > 0) {
            s.v[S::meterTop] = top;
            s.v[S::meterBottom] = den;
            s.v[S::downBeat] = down;
            s.v[S::nextBeat] = delta;
        }
        Boolean play = 0, rec = 0, changed = 0, cycle = 0;
        double sample = 0, left = 0, right = 0;
        auto &cb = GetHostCallbackInfo();
        OSStatus rc = -1;
        if (cb.transportStateProc2) {
            rc = cb.transportStateProc2(cb.hostUserData, &play, &rec, &changed, &sample, &cycle, &left,
                                        &right);
            if (rc == noErr)
                s.v[S::recording] = rec ? 1 : 0;
        }
        if (rc != noErr)
            rc = CallHostTransportState(&play, &changed, &sample, &cycle, &left, &right);
        if (rc == noErr) {
            s.v[S::playing] = play ? 1 : 0;
            s.v[S::cycle] = cycle ? 1 : 0;
            s.v[S::timelineFrame] = sample;
            if (cycle) {
                s.v[S::loopLeft] = left;
                s.v[S::loopRight] = right;
            }
        }
    }

  public:
    explicit PilotBridge(AudioComponentInstance ci) : AUEffectBase(ci, true) {
        CreateElements();
        for (unsigned n = 0; n < std::size(params); ++n)
            Globals()->SetParameter(n, params[n].initial);
    }
    ~PilotBridge() override { local.stop(); }
    OSStatus Initialize() override {
        const auto rc = AUEffectBase::Initialize();
        if (rc == noErr) {
            dsp.reset();
            local.start([this](const std::string &line) { return handle(line); });
        }
        return rc;
    }
    void Cleanup() override {
        local.stop();
        AUEffectBase::Cleanup();
    }
    OSStatus Reset(AudioUnitScope scope, AudioUnitElement element) override {
        dsp.reset();
        return AUEffectBase::Reset(scope, element);
    }
    void SetBypassEffect(bool value) override {
        bypass.store(value);
        AUEffectBase::SetBypassEffect(value);
    }
    bool SupportsTail() noexcept AUSDK_RTSAFE override { return true; }
    Float64 GetTailTime() noexcept AUSDK_RTSAFE override { return 0.0; }
    UInt32 SupportedNumChannels(const AUChannelInfo **info) override {
        static constexpr AUChannelInfo channels[] = {{1, 1}, {2, 2}};
        if (info)
            *info = channels;
        return 2;
    }
    bool CanScheduleParameters() const noexcept AUSDK_RTSAFE override { return false; }
    OSStatus GetParameterInfo(AudioUnitScope scope, AudioUnitParameterID index,
                              AudioUnitParameterInfo &out) override {
        if (scope != kAudioUnitScope_Global || index >= std::size(params))
            return kAudioUnitErr_InvalidParameter;
        const auto &p = params[index];
        out = {};

        out.flags = kAudioUnitParameterFlag_IsReadable | kAudioUnitParameterFlag_IsWritable;
        FillInParameterName(
            out, CFStringCreateWithCString(kCFAllocatorDefault, p.label, kCFStringEncodingUTF8), true);
        if (index == 3)
            out.flags |= kAudioUnitParameterFlag_NonRealTime;
        out.unit = p.unit;
        out.minValue = p.low;
        out.maxValue = p.high;
        out.defaultValue = p.initial;
        return noErr;
    }
    OSStatus ProcessBufferLists(AudioUnitRenderActionFlags &flags, const AudioBufferList &in,
                                AudioBufferList &out, UInt32 frames) noexcept AUSDK_RTSAFE override {
        if (!frames)
            return noErr;
        const auto channels = GetNumberOfChannels();
        if (channels < 1 || channels > 2 || in.mNumberBuffers != channels || out.mNumberBuffers != channels)
            return kAudioUnitErr_FormatNotSupported;
        for (unsigned i = 0; i < channels; i++) {
            if (!in.mBuffers[i].mData || !out.mBuffers[i].mData ||
                in.mBuffers[i].mDataByteSize < frames * sizeof(float) ||
                out.mBuffers[i].mDataByteSize < frames * sizeof(float))
                return kAudio_ParamError;
        }
        pilot::Snapshot data;
        host(data);
        auto l = static_cast<const float *>(in.mBuffers[0].mData);
        auto r = channels == 2 ? static_cast<const float *>(in.mBuffers[1].mData) : nullptr;
        auto a = static_cast<float *>(out.mBuffers[0].mData);
        auto b = channels == 2 ? static_cast<float *>(out.mBuffers[1].mData) : nullptr;
        data.v[pilot::Snapshot::appliedTag] = GetParameterRT(3);
        if ((flags & kAudioUnitRenderAction_OutputIsSilence) != 0) {
            std::fill_n(a, frames, 0.f);
            if (b)
                std::fill_n(b, frames, 0.f);
            l = a;
            r = b;
        }
        dsp.process(l, r, a, b, frames, GetSampleRate(), GetParameterRT(0), GetParameterRT(1),
                    GetParameterRT(2), data);
        monitor.publish(data);
        return noErr;
    }
};
AUSDK_COMPONENT_ENTRY(ausdk::AUBaseFactory, PilotBridge)
