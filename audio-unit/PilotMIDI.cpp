#include <AudioUnitSDK/AUBase.h>
#include <AudioToolbox/AudioToolbox.h>
#include <AudioUnit/AudioUnit.h>
#include <CoreMIDI/CoreMIDI.h>
#include <mach/mach_time.h>
#define LOGIC_PILOT_MIDI_FX 1
#include "LocalPort.hpp"
#include "NoteMap.hpp"
#include <cmath>
#include <locale>
#include <sstream>

namespace {
using namespace pilot::midifx;
struct Parameter {
    const char *key, *label;
    AudioUnitParameterUnit unit;
    int lo, hi, initial;
};
constexpr Parameter params[] = {
    {"transpose", "Transpose", kAudioUnitParameterUnit_RelativeSemiTones, -24, 24, 0},
    {"velocity", "Velocity", kAudioUnitParameterUnit_Percent, 1, 200, 100},
    {"tag", "Bridge ID", kAudioUnitParameterUnit_Indexed, 0, 999, 0}};
constexpr unsigned capacity = 512;
static_assert(std::atomic<AUMIDIOutputCallbackStruct>::is_always_lock_free);
static_assert(std::atomic<uint64_t>::is_always_lock_free);
} // namespace

// MIDI 1.0 channel voice in/out. The processor never opens CoreMIDI ports,
// schedules its own notes, starts playback, or writes a region into a document.
class PilotMIDI final : public ausdk::AUBase {
    pilot::LocalPort local;
    Events<capacity> queue;
    NoteMap notes;
    std::array<Event, capacity> block{};
    std::atomic<AUMIDIOutputCallbackStruct> output{AUMIDIOutputCallbackStruct{}};
    std::atomic<bool> bypass{false};
    std::atomic<int> recording{-1}, lastShift{0}, lastVelocity{100}, lastTag{0};
    std::atomic<uint64_t> generation{0}, time{0}, inputs{0}, outputs{0}, suppressed{0}, orphans{0}, active{0},
        errors{0}, late{0}, recoveries{0}, umpLists{0}, voiceCalls{0}, rejected{0}, ignored{0};
    std::atomic<uint16_t> release{0};
    int value(unsigned index) noexcept {
        const auto p = params[index];
        const float n = GetParameterRT(index);
        return std::isfinite(n) ? int(std::round(std::clamp(n, float(p.lo), float(p.hi)))) : p.initial;
    }
    double age() const noexcept {
        const auto stamp = time.load();
        if (!stamp)
            return -1;
        mach_timebase_info_data_t timing{};
        mach_timebase_info(&timing);
        return double(mach_absolute_time() - stamp) * double(timing.numer) / double(timing.denom) / 1e6;
    }
    std::string info() {
        std::ostringstream o;
        o.imbue(std::locale::classic());
        o << R"({"status":"observed","api":2,"instance":")" << local.id << R"(","pid":)" << getpid()
          << R"(,"bypass":)" << (bypass.load() ? "true" : "false") << R"(,"parameters":{)";
        for (unsigned i = 0; i < std::size(params); ++i) {
            if (i)
                o << ',';
            o << '"' << params[i].key << "\":" << value(i);
        }
        o << "},\"outputConnected\":" << (output.load().midiOutputCallback ? "true" : "false")
          << ",\"sequence\":" << generation.load();
        const double elapsed = age();
        if (elapsed >= 0)
            o << ",\"ageMs\":" << elapsed;
        o << ",\"render\":{\"appliedTranspose\":" << lastShift.load()
          << ",\"appliedVelocity\":" << lastVelocity.load() << ",\"appliedTag\":" << lastTag.load()
          << ",\"eventsIn\":" << inputs.load() << ",\"eventsOut\":" << outputs.load()
          << ",\"held\":" << active.load() << ",\"suppressed\":" << suppressed.load()
          << ",\"unmatchedReleases\":" << orphans.load() << ",\"overruns\":" << queue.overruns.load()
          << ",\"offsetAdjustments\":" << late.load() << ",\"outputErrors\":" << errors.load()
          << ",\"recoveries\":" << recoveries.load() << ",\"umpLists\":" << umpLists.load()
          << ",\"voiceCalls\":" << voiceCalls.load() << ",\"rejectedInputs\":" << rejected.load()
          << ",\"ignoredMessages\":" << ignored.load();
        const int rec = recording.load();
        if (rec >= 0)
            o << ",\"recording\":" << rec;
        o << "}}";
        return o.str();
    }
    std::string handle(const std::string &request) {
        if (request == "GET")
            return info();
        std::istringstream stream(request);
        stream.imbue(std::locale::classic());
        std::string verb, token, extra;
        unsigned index = 0;
        int expected = 0, desired = 0, tag = 0;
        if (!(stream >> verb >> token >> index >> expected >> desired >> tag) || verb != "SET" ||
            token != local.id || index >= std::size(params) || (stream >> extra) ||
            desired < params[index].lo || desired > params[index].hi) {
            return R"({"status":"refused","code":"invalid_parameter","message":"Invalid MIDI FX control."})";
        }
        if (value(index) != expected || value(2) != tag)
            return R"({"status":"refused","code":"changed","message":"The parameter or Bridge ID changed."})";
        if (recording.load() == 1)
            return R"({"status":"refused","code":"recording","message":"No parameter change while the host reports recording."})";
        if (AUBase::SetParameter(index, kAudioUnitScope_Global, 0, float(desired), 0) != noErr)
            return R"({"status":"uncertain","code":"host_parameter","message":"Host parameter write could not be verified."})";
        AudioUnitParameter param{GetComponentInstance(), index, kAudioUnitScope_Global, 0};
        AUParameterListenerNotify(nullptr, nullptr, &param);
        return info();
    }
    bool send(const AUMIDIOutputCallbackStruct &dest, const AudioTimeStamp &t, Event e) noexcept {
        MIDIPacketList packets{};
        packets.numPackets = 1;
        auto &p = packets.packet[0];
        p.timeStamp = e.offset;
        p.length = e.size();
        p.data[0] = e.status;
        p.data[1] = e.a;
        p.data[2] = e.b;
        if (dest.midiOutputCallback(dest.userData, &t, 0, &packets) != noErr) {
            ++errors;
            return false;
        }
        ++outputs;
        return true;
    }
    void flush(const AUMIDIOutputCallbackStruct &dest, const AudioTimeStamp &t, uint16_t mask) noexcept {
        if (!mask)
            return;
        for (unsigned ch = 0; ch < 16; ++ch)
            if (mask & (1u << ch)) {
                const auto status = uint8_t(0xb0 | ch);
                const bool a = send(dest, t, {0, status, 64, 0});
                const bool b = send(dest, t, {0, status, 123, 0});
                if (!a || !b)
                    release.fetch_or(uint16_t(1u << ch));
            }
        ++recoveries;
    }

  public:
    explicit PilotMIDI(AudioComponentInstance ci) : AUBase(ci, 0, 1) {
        CreateElements();
        for (unsigned i = 0; i < std::size(params); ++i)
            Globals()->SetParameter(i, float(params[i].initial));
    }
    ~PilotMIDI() override { local.stop(); }
    bool StreamFormatWritable(AudioUnitScope scope, AudioUnitElement element) override {
        return scope == kAudioUnitScope_Output && element == 0 && !IsInitialized();
    }
    bool CanScheduleParameters() const noexcept AUSDK_RTSAFE override { return false; }
    OSStatus Initialize() override {
        const auto rc = AUBase::Initialize();
        if (rc == noErr) {
            notes.reset();
            notes.dropped = notes.unmatched = 0;
            unsigned n = 0;
            queue.drain(block, n);
            recording = -1;
            release = 0;
            generation = 0;
            time = 0;
            inputs = 0;
            outputs = 0;
            active = 0;
            suppressed = 0;
            orphans = 0;
            errors = 0;
            late = 0;
            recoveries = 0;
            umpLists = 0;
            voiceCalls = 0;
            rejected = 0;
            ignored = 0;
            queue.overruns = 0;
            local.start([this](const std::string &line) { return handle(line); });
        }
        return rc;
    }
    void Cleanup() override {
        local.stop();
        AUBase::Cleanup();
    }
    OSStatus Reset(AudioUnitScope scope, AudioUnitElement element) override {
        unsigned n = 0;
        queue.drain(block, n);
        release.fetch_or(notes.liveChannels());
        notes.reset();
        active = 0;
        return AUBase::Reset(scope, element);
    }
    OSStatus GetParameterInfo(AudioUnitScope scope, AudioUnitParameterID index,
                              AudioUnitParameterInfo &out) override {
        if (scope != kAudioUnitScope_Global || index >= std::size(params))
            return kAudioUnitErr_InvalidParameter;
        const auto &p = params[index];
        out = {};
        out.flags = kAudioUnitParameterFlag_IsReadable | kAudioUnitParameterFlag_IsWritable;
        FillInParameterName(
            out, CFStringCreateWithCString(kCFAllocatorDefault, p.label, kCFStringEncodingUTF8), true);
        if (index == 2)
            out.flags |= kAudioUnitParameterFlag_NonRealTime;
        out.unit = p.unit;
        out.minValue = float(p.lo);
        out.maxValue = float(p.hi);
        out.defaultValue = float(p.initial);
        return noErr;
    }
    OSStatus GetPropertyInfo(AudioUnitPropertyID prop, AudioUnitScope scope, AudioUnitElement element,
                             UInt32 &bytes, bool &write) override {
        if (scope == kAudioUnitScope_Global && element == 0) {
            if (prop == kAudioUnitProperty_AudioUnitMIDIProtocol) {
                bytes = sizeof(SInt32);
                write = false;
                return noErr;
            }
            if (prop == kAudioUnitProperty_MIDIOutputCallbackInfo) {
                bytes = sizeof(CFArrayRef);
                write = false;
                return noErr;
            }
            if (prop == kAudioUnitProperty_MIDIOutputCallback) {
                bytes = sizeof(AUMIDIOutputCallbackStruct);
                write = true;
                return noErr;
            }
            if (prop == kAudioUnitProperty_BypassEffect) {
                bytes = sizeof(UInt32);
                write = true;
                return noErr;
            }
        }
        return AUBase::GetPropertyInfo(prop, scope, element, bytes, write);
    }
    OSStatus GetProperty(AudioUnitPropertyID prop, AudioUnitScope scope, AudioUnitElement element,
                         void *data) override {
        if (scope == kAudioUnitScope_Global && element == 0 && data) {
            if (prop == kAudioUnitProperty_AudioUnitMIDIProtocol) {
                *static_cast<SInt32 *>(data) = kMIDIProtocol_1_0;
                return noErr;
            }
            if (prop == kAudioUnitProperty_MIDIOutputCallbackInfo) {
                const void *names[] = {CFSTR("Pilot MIDI")};
                *static_cast<CFArrayRef *>(data) =
                    CFArrayCreate(kCFAllocatorDefault, names, 1, &kCFTypeArrayCallBacks);
                return noErr;
            }
            if (prop == kAudioUnitProperty_BypassEffect) {
                *static_cast<UInt32 *>(data) = bypass.load();
                return noErr;
            }
        }
        return AUBase::GetProperty(prop, scope, element, data);
    }
    OSStatus SetProperty(AudioUnitPropertyID prop, AudioUnitScope scope, AudioUnitElement element,
                         const void *data, UInt32 bytes) override {
        if (scope == kAudioUnitScope_Global && element == 0 && data) {
            if (prop == kAudioUnitProperty_MIDIOutputCallback) {
                if (bytes != sizeof(AUMIDIOutputCallbackStruct))
                    return kAudio_ParamError;
                output.store(*static_cast<const AUMIDIOutputCallbackStruct *>(data));
                return noErr;
            }
            if (prop == kAudioUnitProperty_BypassEffect) {
                if (bytes != sizeof(UInt32))
                    return kAudio_ParamError;
                bypass.store(*static_cast<const UInt32 *>(data) != 0);
                return noErr;
            }
        }
        return AUBase::SetProperty(prop, scope, element, data, bytes);
    }
    OSStatus MIDIEvent(UInt32 status, UInt32 a, UInt32 b, UInt32 offset) noexcept AUSDK_RTSAFE override {
        ++voiceCalls;
        // Channel pressure and program change have one data byte. A host bridge may
        // leave the unused second data slot uninitialized.
        if ((status & 0xf0) == 0xc0 || (status & 0xf0) == 0xd0)
            b = 0;
        if (status < 0x80 || status > 0xef || a > 127 || b > 127) {
            ++rejected;
            return kAudio_ParamError;
        }
        if (!IsInitialized())
            return kAudioUnitErr_Uninitialized;
        if (offset == UINT32_MAX)
            offset = 0;
        if (!queue.push({offset, uint8_t(status), uint8_t(a), uint8_t(b)}))
            return kAudioUnitErr_CannotDoInCurrentContext;
        return noErr;
    }
#if AUSDK_HAVE_MIDI2
    // Accept UMP-encoded MIDI 1.0 channel voice from hosts that use the
    // newer entry point. Never reinterpret data from a different UMP group.
    OSStatus MIDIEventList(UInt32 base, const struct MIDIEventList *list) noexcept AUSDK_RTSAFE override {
        ++umpLists;
        if (!list || list->protocol != kMIDIProtocol_1_0 || list->numPackets > capacity) {
            ++rejected;
            return kAudio_ParamError;
        }
        if (base == UINT32_MAX)
            base = 0;
        // System/utility packets can accompany a valid channel-voice event.
        // Skip each unsupported message by its full UMP width. Ignoring the
        // entire list would also discard a preceding two-byte program change.
        static constexpr uint8_t lengths[16] = {1, 1, 1, 2, 2, 4, 1, 1, 2, 2, 2, 3, 3, 4, 4, 4};
        const auto *packet = &list->packet[0];
        unsigned total = 0;
        for (UInt32 i = 0; i < list->numPackets; ++i, packet = MIDIEventPacketNext(packet)) {
            if (packet->wordCount > capacity - total || packet->timeStamp > UINT32_MAX - base) {
                ++rejected;
                queue.invalidate();
                return kAudio_ParamError;
            }
            total += packet->wordCount;
            for (UInt32 j = 0; j < packet->wordCount;) {
                const auto word = packet->words[j];
                const uint32_t width = lengths[word >> 28];
                if (width > packet->wordCount - j) {
                    ++rejected;
                    queue.invalidate();
                    return kAudio_ParamError;
                }
                j += width;
                if ((word >> 24) != 0x20) {
                    ++ignored;
                    continue;
                }
                const auto rc = MIDIEvent((word >> 16) & 255, (word >> 8) & 255, word & 255,
                                          base + UInt32(packet->timeStamp));
                if (rc != noErr) {
                    queue.invalidate();
                    return rc;
                }
            }
        }
        return noErr;
    }
#endif
    OSStatus Render(AudioUnitRenderActionFlags &flags, const AudioTimeStamp &stamp,
                    UInt32 frames) noexcept AUSDK_RTSAFE override {
        // AUv2 hosts still pull a render bus to deliver the timeline. It carries only silence.
        auto buffers = GetOutput0().GetBufferListOrError();
        if (!buffers)
            return kAudio_ParamError;
        for (unsigned i = 0; i < buffers->mNumberBuffers; ++i) {
            auto &b = buffers->mBuffers[i];
            if (b.mData)
                std::memset(b.mData, 0, b.mDataByteSize);
        }
        flags |= kAudioUnitRenderAction_OutputIsSilence;
        if (!frames)
            return noErr;
        auto &cb = GetHostCallbackInfo();
        Boolean play = 0, rec = 0, change = 0, loop = 0;
        double pos = 0, start = 0, end = 0;
        if (cb.transportStateProc2 &&
            cb.transportStateProc2(cb.hostUserData, &play, &rec, &change, &pos, &loop, &start, &end) == noErr)
            recording = rec ? 1 : 0;
        else
            recording = -1;
        const auto dest = output.load();
        const bool bypassed = bypass.load();
        const int shift = bypassed ? 0 : value(0), velocity = bypassed ? 100 : value(1);
        unsigned count = 0;
        const bool intact = queue.drain(block, count);
        if (!intact || !dest.midiOutputCallback) {
            release.fetch_or(notes.liveChannels());
            notes.reset();
            if (!dest.midiOutputCallback)
                errors.fetch_add(count);
            count = 0;
        }
        if (dest.midiOutputCallback)
            flush(dest, stamp, release.exchange(0));
        // Insertion sort preserves input order for coincident messages and uses
        // no heap. The common path (ordered sample offsets) is linear.
        for (unsigned i = 1; i < count; ++i) {
            auto e = block[i];
            unsigned j = i;
            while (j && block[j - 1].offset > e.offset) {
                block[j] = block[j - 1];
                --j;
            }
            block[j] = e;
        }
        inputs.fetch_add(count);
        for (unsigned i = 0; i < count; ++i) {
            auto e = block[i];
            if (e.offset >= frames) {
                e.offset = frames - 1;
                ++late;
            }
            if (!notes.process(e, shift, velocity))
                continue;
            if (!send(dest, stamp, e)) {
                release.fetch_or(notes.liveChannels() | uint16_t(1u << e.channel()));
                notes.reset();
                break;
            }
        }
        active = notes.held();
        suppressed = notes.dropped;
        orphans = notes.unmatched;
        lastShift = shift;
        lastVelocity = velocity;
        lastTag = value(2);
        time = mach_absolute_time();
        ++generation;
        return noErr;
    }
};
AUSDK_COMPONENT_ENTRY(ausdk::AUMIDIEffectFactory, PilotMIDI)
