#include <AudioUnitSDK/AUEffectBase.h>
#include <AudioToolbox/AudioToolbox.h>
#include <AudioUnit/AudioUnit.h>
#include "LocalPort.hpp"
#include "Monitor.hpp"
#include "PilotDisplay.hpp"
#include "Curve.hpp"
#include "Audition.hpp"
#include <dlfcn.h>
#include <mutex>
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
    pilot::Audition audition;
    pilot::Processor dsp;
    pilot::LocalPort local;
    std::atomic<bool> bypass{false};
    std::array<pilot::SharedCurve, 3> automation;
    std::array<pilot::Curve, 3> activeCurves;
    std::atomic<unsigned> moving{0};
    std::string curveCommand(const std::string &request) {
        std::istringstream in(request);
        in.imbue(std::locale::classic());
        std::string verb, token, extra;
        unsigned index = 0;
        static constexpr const char *invalid =
            R"({"status":"refused","code":"curve_input","message":"Check the lane, ordered points and current identifier."})";
        if (!(in >> verb >> token >> index) || token != local.id || index >= 3)
            return invalid;
        if (verb == "DRAW") {
            unsigned tag = 0, n = 0;
            uint64_t revision = 0;
            double base = 0;
            if (!(in >> tag >> revision >> base >> n) || n > pilot::Curve::maxPoints || n == 1 ||
                !std::isfinite(base) || tag > 999 || base < params[index].low || base > params[index].high)
                return invalid;
            pilot::Curve c{};
            c.count = n;
            c.base = float(base);
            c.tag = tag;
            for (unsigned i = 0; i < n; ++i) {
                if (!(in >> c.beat[i] >> c.value[i]) || !std::isfinite(c.beat[i]) ||
                    !std::isfinite(c.value[i]) || c.beat[i] < 0 || c.beat[i] > 1000000 ||
                    c.value[i] < params[index].low || c.value[i] > params[index].high ||
                    (i > 0 && c.beat[i] <= c.beat[i - 1]))
                    return invalid;
            }
            if ((in >> extra) || revision != automation[index].revision() ||
                GetParameterRT(3) != float(tag) || std::abs(GetParameterRT(index) - c.base) > 0.00001)
                return invalid;
            pilot::Snapshot last;
            uint64_t when{}, seq{};
            if (n > 0 && monitor.read(last, when, seq) && last.v[pilot::Snapshot::recording] == 1)
                return R"({"status":"refused","code":"recording","message":"No curve edit while recording."})";
            automation[index].publish(c);
        } else if (verb != "CURVE" || (in >> extra))
            return invalid;
        pilot::Curve c{};
        if (!automation[index].load(c))
            return invalid;
        std::ostringstream reply;
        reply.imbue(std::locale::classic());
        reply << std::setprecision(16) << "{\"status\":\"observed\",\"instance\":\"" << local.id
              << "\",\"parameter\":\"" << params[index].key << "\",\"revision\":" << c.revision
              << ",\"tag\":" << c.tag << ",\"base\":" << c.base << ",\"points\":[";
        for (unsigned i = 0; i < c.count; ++i) {
            if (i)
                reply << ',';
            reply << "{\"beat\":" << c.beat[i] << ",\"value\":" << c.value[i] << '}';
        }
        reply << "]}";
        return reply.str();
    }
    // Deliberately not part of presets, project state or render resources.
    std::mutex uiLock;
    std::string job, display;
    pilot::UserRequest pending{};
    std::string requestJSON() const {
        return ",\"requestsUI\":true,\"requestSequence\":" + std::to_string(pending.sequence) +
            ",\"requestCommand\":" + std::to_string(pending.command) + ",\"requestJob\":\"" + job + "\"";
    }
    std::atomic<uint32_t> displayRevision{0}, editorRead{0};
    std::chrono::steady_clock::time_point lastUpdate{};
    std::string progress(const std::string &line) {
        std::istringstream s(line);
        s.imbue(std::locale::classic());
        std::string verb, instance, key, payload, other;
        unsigned expected = 0, finished = 0;
        if (!(s >> verb >> instance >> expected >> key >> finished >> payload) || (s >> other) ||
            instance != local.id || verb != "PROGRESS" || expected > 999 || finished > 1 ||
            key.size() != 36 || key.find_first_not_of("0123456789abcdef-") != std::string::npos ||
            payload.size() > 8188 ||
            payload.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=") !=
                std::string::npos ||
            float(expected) != GetParameterRT(3)) {
            return R"({"status":"refused","code":"progress_identity","message":"Check the exact Bridge ID and instance."})";
        }
        std::lock_guard guard(uiLock);
        const auto now = std::chrono::steady_clock::now();
        if (!job.empty() && job != key && now - lastUpdate < std::chrono::minutes(5))
            return R"({"status":"refused","code":"progress_busy","message":"Another job is attached to this editor."})";
        lastUpdate = now;
        if (job != key || finished) pending = {};
        job = finished ? "" : key;
        display = payload;
        const auto rev = ++displayRevision;
        return "{\"status\":\"verified\",\"instance\":\"" + local.id +
               "\",\"revision\":" + std::to_string(rev) + requestJSON() + "}";
    }
    static OSStatus cocoa(void *out) {
        Dl_info location{};
        if (!dladdr(reinterpret_cast<const void *>(&cocoa), &location) || !location.dli_fname)
            return kAudioUnitErr_InvalidProperty;
        auto path = std::string(location.dli_fname);
        const auto pos = path.rfind("/Contents/MacOS/");
        if (pos == std::string::npos)
            return kAudioUnitErr_InvalidProperty;
        path.resize(pos);
        path += "/Contents/Resources/PilotEditor.bundle";
        auto *v = static_cast<AudioUnitCocoaViewInfo *>(out);
        v->mCocoaAUViewBundleLocation = CFURLCreateFromFileSystemRepresentation(
            kCFAllocatorDefault, reinterpret_cast<const UInt8 *>(path.data()), path.size(), true);
        if (!v->mCocoaAUViewBundleLocation)
            return kAudioUnitErr_InvalidProperty;
        v->mCocoaAUViewClass[0] = CFStringCreateCopy(kCFAllocatorDefault, CFSTR("LPPilotEditorFactory"));
        return noErr;
    }

    std::string info() {
        std::ostringstream o;
        o.imbue(std::locale::classic());
        o << std::setprecision(15) << "{\"status\":\"observed\",\"api\":2,\"instance\":\"" << local.id
          << "\",\"pid\":" << getpid();
        o << ",\"sampleAPI\":1,\"sampling\":" << (audition.active() ? "true" : "false");
        o << ",\"curveAPI\":1,\"curveMask\":" << moving.load();
        {
            std::lock_guard guard(uiLock);
            o << requestJSON();
        }
        o << ",\"progressUI\":true,\"activityUI\":true,\"progressRevision\":" << displayRevision.load()
          << ",\"editorReadRevision\":" << editorRead.load();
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
        if (request.starts_with("EXCERPT ") || request.starts_with("FETCH ") || request.starts_with("DISCARD "))
            return audition.command(request, local.id, GetParameterRT(3), bypass.load(), monitor);
        if (request.starts_with("DRAW ") || request.starts_with("CURVE "))
            return curveCommand(request);
        if (request.starts_with("PROGRESS "))
            return progress(request);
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
    OSStatus SetProperty(AudioUnitPropertyID prop, AudioUnitScope scope, AudioUnitElement element,
                         const void *data, UInt32 size) override {
        if (prop != pilot::requestProperty)
            return AUEffectBase::SetProperty(prop, scope, element, data, size);
        if (scope != kAudioUnitScope_Global || element != 0 || !data || size != sizeof(pilot::UserRequest))
            return kAudioUnitErr_InvalidPropertyValue;
        pilot::UserRequest request;
        std::memcpy(&request, data, size);
        std::lock_guard guard(uiLock);
        if (request.version != 1 || request.command < 1 || request.command > 5 || job.empty() ||
            request.revision != displayRevision.load() || request.sequence != pending.sequence ||
            std::chrono::steady_clock::now() - lastUpdate > std::chrono::minutes(5))
            return kAudioUnitErr_InvalidPropertyValue;
        pending = request;
        ++pending.sequence;
        return noErr;
    }
    OSStatus GetPropertyInfo(AudioUnitPropertyID prop, AudioUnitScope scope, AudioUnitElement element,
                             UInt32 &size, bool &writable) override {
        if (scope == kAudioUnitScope_Global && element == 0 && prop == pilot::requestProperty) {
            size = sizeof(pilot::UserRequest);
            writable = true;
            return noErr;
        }
        if (scope == kAudioUnitScope_Global && element == 0 &&
            (prop == kAudioUnitProperty_CocoaUI || prop == pilot::progressProperty)) {
            size = prop == kAudioUnitProperty_CocoaUI ? sizeof(AudioUnitCocoaViewInfo)
                                                      : sizeof(pilot::DisplayPacket);
            writable = false;
            return noErr;
        }
        return AUEffectBase::GetPropertyInfo(prop, scope, element, size, writable);
    }
    OSStatus GetProperty(AudioUnitPropertyID prop, AudioUnitScope scope, AudioUnitElement element,
                         void *out) override {
        if (scope == kAudioUnitScope_Global && element == 0 && out) {
            if (prop == pilot::requestProperty) {
                std::lock_guard guard(uiLock);
                std::memcpy(out, &pending, sizeof(pending));
                return noErr;
            }
            if (prop == kAudioUnitProperty_CocoaUI)
                return cocoa(out);
            if (prop == pilot::progressProperty) {
                pilot::DisplayPacket packet{};
                {
                    std::lock_guard guard(uiLock);
                    packet.revision = displayRevision.load();
                    std::memcpy(packet.message, display.data(), display.size());
                }
                packet.bypass = bypass.load();
                packet.automation = moving.load();
                packet.audition = audition.indicator();
                pilot::Snapshot snapshot;
                uint64_t time{}, seq{};
                if (!packet.bypass && monitor.read(snapshot, time, seq)) {
                    mach_timebase_info_data_t tb{};
                    mach_timebase_info(&tb);
                    if (double(mach_absolute_time() - time) * tb.numer / tb.denom < 300000000.0) {
                        packet.channels = uint32_t(snapshot.v[pilot::Snapshot::channels]);
                        packet.effective[0] = float(snapshot.v[pilot::Snapshot::appliedGain]);
                        packet.effective[1] = float(snapshot.v[pilot::Snapshot::appliedBalance]);
                        packet.effective[2] = float(snapshot.v[pilot::Snapshot::appliedWidth]);
                        packet.left = float(snapshot.v[pilot::Snapshot::outPeakL]);
                        packet.right =
                            packet.channels == 2 ? float(snapshot.v[pilot::Snapshot::outPeakR]) : packet.left;
                    }
                }
                std::memcpy(out, &packet, sizeof(packet));
                editorRead.store(packet.revision);
                return noErr;
            }
        }
        return AUEffectBase::GetProperty(prop, scope, element, out);
    }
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
            local.start([this](const std::string &line) { return handle(line); }, [this]() { return audition.service(); });
        }
        return rc;
    }
    void Cleanup() override {
        local.stop();
        audition.resetAfterRenderStopped();
        for (auto &lane : automation)
            lane.publish(pilot::Curve{});
        moving = 0;
        AUEffectBase::Cleanup();
    }
    OSStatus Reset(AudioUnitScope scope, AudioUnitElement element) override {
        audition.interrupt();
        dsp.reset();
        return AUEffectBase::Reset(scope, element);
    }
    void SetBypassEffect(bool value) override {
        if (value) audition.interrupt();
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
        float values[3] = {GetParameterRT(0), GetParameterRT(1), GetParameterRT(2)};
        const double tag = data.v[pilot::Snapshot::appliedTag], beat = data.v[pilot::Snapshot::beat];
        unsigned mask = 0;
        if (std::isfinite(tag) && tag >= 0 && tag <= 999 && std::trunc(tag) == tag) {
            for (unsigned i = 0; i < (channels == 1 ? 1u : 3u); ++i) {
                auto &curve = activeCurves[i];
                if (automation[i].load(curve) &&
                    curve.applicable(beat, int(tag), values[i], data.v[pilot::Snapshot::playing] == 1,
                                     data.v[pilot::Snapshot::recording] == 0)) {
                    values[i] = curve.interpolate(beat);
                    mask |= 1u << i;
                }
            }
        }
        moving.store(mask, std::memory_order_release);
        dsp.process(l, r, a, b, frames, GetSampleRate(), values[0], values[1], values[2], data);
        audition.append(data, a, b, frames);
        monitor.publish(data);
        return noErr;
    }
};
AUSDK_COMPONENT_ENTRY(ausdk::AUBaseFactory, PilotBridge)
