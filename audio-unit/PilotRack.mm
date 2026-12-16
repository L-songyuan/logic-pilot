#include <AudioUnitSDK/MusicDeviceBase.h>
#include <CoreMIDI/CoreMIDI.h>
#include <mach/mach_time.h>
#include <os/log.h>
#include <mutex>
#include <sstream>
#define LOGIC_PILOT_RACK 1
#include "LocalPort.hpp"
#include "NoteMap.hpp"
#include "RackState.hpp"

namespace {
using namespace pilot::rack;
using namespace pilot::midifx;
struct Voice {
    AudioUnit unit = nullptr;
    std::array<float, 4> base{}, last{};
    OSStatus open(AudioComponent c, const AudioStreamBasicDescription &fmt, UInt32 frames) {
        if (auto rc = AudioComponentInstanceNew(c, &unit))
            return rc;
        if (auto rc = AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 0,
                                           &fmt, sizeof(fmt)))
            return rc;
        if (auto rc = AudioUnitSetProperty(unit, kAudioUnitProperty_MaximumFramesPerSlice, 0, 0, &frames,
                                           sizeof(frames)))
            return rc;
        return AudioUnitInitialize(unit);
    }
    void close() {
        if (unit) {
            AudioUnitUninitialize(unit);
            AudioComponentInstanceDispose(unit);
            unit = nullptr;
        }
    }
    ~Voice() { close(); }
    bool macros() {
        for (unsigned i = 0; i < 4; i++) {
            AudioUnitParameterInfo info{};
            UInt32 n = sizeof(info);
            // Fail closed if a future Vital changes its published AU addresses.
            if (AudioUnitGetProperty(unit, kAudioUnitProperty_ParameterInfo, 0, 49618 + i, &info, &n))
                return false;
            bool named = false;
            if (info.flags & kAudioUnitParameterFlag_HasCFNameString) {
                named = [(__bridge NSString *)info.cfNameString
                    isEqual:[NSString stringWithFormat:@"Macro %u", i + 1]];
                if (info.flags & kAudioUnitParameterFlag_CFNameRelease)
                    CFRelease(info.cfNameString);
            }
            if (!named || info.minValue != 0 || info.maxValue != 1 ||
                AudioUnitGetParameter(unit, 49618 + i, 0, 0, &base[i]))
                return false;
            last[i] = base[i];
        }
        return true;
    }
};
double elapsed(uint64_t tick) {
    if (!tick)
        return -1;
    mach_timebase_info_data_t timing{};
    mach_timebase_info(&timing);
    return double(mach_absolute_time() - tick) * timing.numer / timing.denom / 1e6;
}
constexpr unsigned capacity = 512;
} // namespace

class PilotRack final : public ausdk::MusicDeviceBase {
    pilot::LocalPort local;
    // A control thread loads the inaudible slot. Render never locks, parses
    // JSON, allocates a component, touches IPC or updates a class-info preset.
    Voice voices[2];
    std::mutex control;
    std::atomic<int> live{0}, reading{-1}, transport{-1};
    std::atomic<uint64_t> sequence{0}, stamp{0}, midiStamp{0}, failures{0};
    std::atomic<unsigned> held{0};
    std::atomic<bool> reset{false};
    Events<capacity> events;
    NoteMap notes;
    std::array<Event, capacity> block{};
    NSData *state = nil, *previous = nil;
    NSString *revision = nil, *uploadKey = nil;
    NSMutableData *upload = nil;
    NSDictionary *defaults = nil;
    float param(unsigned i) noexcept {
        const float v = GetParameterRT(i);
        return std::isfinite(v) ? (i ? std::clamp(v, -100.f, 100.f) : std::round(std::clamp(v, 0.f, 999.f)))
                                : 0.f;
    }
    NSString *identity() {
        return
            [NSString stringWithFormat:@"%@-%d-%08x-%08x-%08x-%08x", revision, int(param(0)),
                                       std::bit_cast<uint32_t>(param(1)), std::bit_cast<uint32_t>(param(2)),
                                       std::bit_cast<uint32_t>(param(3)), std::bit_cast<uint32_t>(param(4))];
    }
    bool idle() {
        const double age = elapsed(stamp.load()), last = elapsed(midiStamp.load());
        // A suspended instrument may have no transport callback at all.
        return !held.load() && (last < 0 || last > 1800) &&
               (transport.load() == 0 || (transport.load() < 0 && (age < 0 || age > 1800)));
    }
    NSDictionary *info(bool values = false) {
        NSDictionary *doc = parse(state);
        NSMutableDictionary *result = [@{
            @"status" : @"observed",
            @"api" : @1,
            @"rackBuild" : @"3.0.1",
            @"instance" : [NSString stringWithUTF8String:local.id.c_str()],
            @"pid" : @(getpid()),
            @"tag" : @(int(param(0))),
            @"revision" : identity(),
            @"version" : doc[@"synth_version"] ?: @"",
            @"name" : doc[@"preset_name"] ?: @"",
            @"digest" : digest(state),
            @"previous" : previous ? digest(previous) : @"",
            @"macroOffsets" : @[ @(param(1)), @(param(2)), @(param(3)), @(param(4)) ],
            @"ready" : @(idle()),
            @"transport" : @(transport.load()),
            @"ageMs" : @(elapsed(stamp.load())),
            @"held" : @(held.load()),
            @"sequence" : @(sequence.load()),
            @"failures" : @(failures.load())
        } mutableCopy];
        if (values) {
            NSMutableDictionary *fields = [NSMutableDictionary dictionary];
            NSDictionary *s = doc[@"settings"];
            for (NSString *key in s)
                if ([s[key] isKindOfClass:NSNumber.class])
                    fields[key] = s[key];
            result[@"settings"] = fields;
        }
        return result;
    }
    // The old slot may be finishing a prior block immediately after a swap.
    // A render announces its slot and verifies it again before dereferencing.
    NSData *prepare(NSData *bytes, int slot) {
        if (reading.load() == slot || !voices[slot].unit)
            return nil;
        if (AudioUnitReset(voices[slot].unit, 0, 0))
            return nil;
        NSData *out = loadVerified(voices[slot].unit, bytes, defaults);
        if (!out || !voices[slot].macros())
            return nil;
        return out;
    }
    std::string handle(const std::string &msg) {
        @autoreleasepool {
            std::unique_lock l(control);
            if (msg == "GET" || msg == "READ")
                return reply(info(msg == "READ"));
            std::istringstream stream(msg);
            std::string verb, id, token, hash, chunk, extra;
            int tag = 0;
            if (!(stream >> verb >> id >> tag >> token >> hash) || id != local.id || tag <= 0 ||
                int(param(0)) != tag || hash.size() != 64 ||
                hash.find_first_not_of("abcdef0123456789") != std::string::npos ||
                token != identity().UTF8String || !idle())
                return refuse(@"rack_changed");
            NSString *key = [NSString stringWithUTF8String:hash.c_str()];
            if (verb == "DATA") {
                size_t offset = 0;
                if (!(stream >> offset >> chunk) || stream >> extra || chunk.size() > 8192)
                    return refuse(@"rack_frame");
                if (!offset) {
                    uploadKey = key;
                    upload = [NSMutableData data];
                }
                NSData *part =
                    [[NSData alloc] initWithBase64EncodedString:[NSString stringWithUTF8String:chunk.c_str()]
                                                        options:0];
                if (![uploadKey isEqual:key] || !part.length || offset != upload.length ||
                    part.length + offset > MaxPatch)
                    return refuse(@"rack_frame");
                [upload appendData:part];
                return reply(@{@"status" : @"observed", @"received" : @(upload.length)});
            }
            if ((verb != "COMMIT" && verb != "RESTORE") || stream >> extra)
                return refuse(@"rack_action");
            NSData *candidate = verb == "RESTORE" ? previous : [upload copy];
            upload = nil;
            uploadKey = nil;
            if (!candidate || ![digest(candidate) isEqual:key])
                return refuse(@"rack_hash");
            int next = 1 - live.load();
            NSData *back = prepare(candidate, next);
            if (!back)
                return refuse(@"rack_verification");
            if (token != identity().UTF8String || !idle())
                return refuse(@"rack_busy");
            previous = state;
            state = back;
            revision = NSUUID.UUID.UUIDString;
            live.store(next);
            auto response = reply(info());
            l.unlock();
            PropertyChanged(kAudioUnitProperty_ClassInfo, 0, 0);
            return response;
        }
    }
    void release() {
        local.stop();
        for (auto &v : voices)
            v.close();
    }

  public:
    explicit PilotRack(AudioComponentInstance ci) : MusicDeviceBase(ci, 0, 1) {
        CreateElements();
        for (unsigned i = 0; i < 5; i++)
            Globals()->SetParameter(i, 0);
        revision = NSUUID.UUID.UUIDString;
    }
    ~PilotRack() override { release(); }
    bool StreamFormatWritable(AudioUnitScope s, AudioUnitElement e) override {
        return s == kAudioUnitScope_Output && e == 0 && !IsInitialized();
    }
    UInt32 SupportedNumChannels(const AUChannelInfo **out) override {
        static const AUChannelInfo stereo = {0, 2};
        if (out)
            *out = &stereo;
        return 1;
    }
    bool ValidFormat(AudioUnitScope s, AudioUnitElement e, const AudioStreamBasicDescription &fmt) override {
        return s == kAudioUnitScope_Output && !e && fmt.mChannelsPerFrame == 2 && fmt.mSampleRate >= 8000 &&
               fmt.mSampleRate <= 384000 && AUBase::ValidFormat(s, e, fmt);
    }
    bool CanScheduleParameters() const noexcept AUSDK_RTSAFE override { return false; }
    OSStatus Initialize() override {
        // Only the non-render initialization path logs. A registration or an
        // auval pass alone does not mean the host accepted a usable instrument.
        auto fail=[](const char *phase,OSStatus status) {
            os_log_error(OS_LOG_DEFAULT, "Logic Pilot Rack init %{public}s, status %{public}d",phase,int(status));
            return status;
        };
        @autoreleasepool {
            auto rc = AUBase::Initialize();
            if (rc)
                return fail("base",rc);
            const auto fmt = GetStreamFormat(kAudioUnitScope_Output, 0);
            if (!ValidFormat(kAudioUnitScope_Output, 0, fmt))
                return fail("stereo-format",kAudioUnitErr_FormatNotSupported);
            AudioComponentDescription d{'aumu', 'Vita', 'Tyte', 0, 0};
            auto c = AudioComponentFindNext(nullptr, &d);
            if (!c || AudioComponentFindNext(c, &d))
                return fail(c?"ambiguous-vital":"missing-vital",kAudioUnitErr_FailedInitialization);
            for (auto &v : voices) {
                if ((rc = v.open(c, fmt, GetMaxFramesPerSlice())) || !v.macros()) {
                    release();
                    return fail(rc?"vital-open":"macro-map",rc?rc:kAudioUnitErr_FailedInitialization);
                }
            }
            NSData *initial = readState(voices[0].unit);
            defaults = parse(initial);
            if (!defaults) {
                release();
                return fail("vital-defaults",kAudioUnitErr_FailedInitialization);
            }
            live = 0;
            NSData *prepared = state ? prepare(state, 0) : initial;
            if (!prepared) {
                release();
                return fail("restore-state",kAudioUnitErr_InvalidPropertyValue);
            }
            state = prepared;
            notes.reset();
            reset = false;
            held = 0;
            stamp = 0;
            midiStamp = 0;
            sequence = 0;
            transport = -1;
            unsigned n = 0;
            events.drain(block, n);
            previous = nil;
            revision = NSUUID.UUID.UUIDString;
            local.start([this](const std::string &m) { return handle(m); });
            return noErr;
        }
    }
    void Cleanup() override {
        release();
        AUBase::Cleanup();
    }
    OSStatus Reset(AudioUnitScope s, AudioUnitElement e) override {
        unsigned n = 0;
        events.drain(block, n);
        reset = true;
        held = 0;
        return AUBase::Reset(s, e);
    }
    OSStatus GetParameterInfo(AudioUnitScope s, AudioUnitParameterID id, AudioUnitParameterInfo &p) override {
        if (s != 0 || id > 4)
            return kAudioUnitErr_InvalidParameter;
        p = {};
        p.flags = kAudioUnitParameterFlag_IsWritable | kAudioUnitParameterFlag_IsReadable;
        if (!id)
            p.flags |= kAudioUnitParameterFlag_NonRealTime;
        static CFStringRef labels[] = {CFSTR("Bridge ID"), CFSTR("Macro 1 Offset"), CFSTR("Macro 2 Offset"),
                                       CFSTR("Macro 3 Offset"), CFSTR("Macro 4 Offset")};
        FillInParameterName(p, labels[id], false);
        p.unit = id ? kAudioUnitParameterUnit_Percent : kAudioUnitParameterUnit_Indexed;
        p.minValue = id ? -100 : 0;
        p.maxValue = id ? 100 : 999;
        p.defaultValue = 0;
        return noErr;
    }
    OSStatus SaveState(CFPropertyListRef *target) override {
        auto rc = AUBase::SaveState(target);
        if (rc || !target || !*target)
            return rc;
        std::lock_guard l(control);
        if (state) {
            auto copy = CFDictionaryCreateMutableCopy(nullptr, 0, (CFDictionaryRef)*target);
            CFDictionarySetValue(copy, CFSTR("PilotPatch1"), (__bridge CFDataRef)state);
            CFRelease(*target);
            *target = copy;
        }
        return noErr;
    }
    OSStatus RestoreState(CFPropertyListRef data) override {
        @autoreleasepool {
            if (!data || CFGetTypeID(data) != CFDictionaryGetTypeID())
                return kAudio_ParamError;
            NSData *newState = ((__bridge NSDictionary *)data)[@"PilotPatch1"];
            if (newState && (![newState isKindOfClass:NSData.class] || !parse(newState)))
                return kAudioUnitErr_InvalidPropertyValue;
            std::lock_guard l(control);
            const int next = 1 - live.load();
            if (newState && IsInitialized()) {
                newState = prepare(newState, next);
                if (!newState)
                    return kAudioUnitErr_InvalidPropertyValue;
            }
            auto rc = AUBase::RestoreState(data);
            if (!rc) {
                if (newState) {
                    state = newState;
                    if (IsInitialized())
                        live.store(next);
                }
                previous = nil;
                revision = NSUUID.UUID.UUIDString;
            }
            return rc;
        }
    }
    OSStatus MIDIEvent(UInt32 st, UInt32 a, UInt32 b, UInt32 offset) noexcept AUSDK_RTSAFE override {
        if (!IsInitialized())
            return kAudioUnitErr_Uninitialized;
        if ((st & 0xf0) == 0xd0 || (st & 0xf0) == 0xc0)
            b = 0;
        if (st < 0x80 || st > 0xef || a > 127 || b > 127)
            return kAudio_ParamError;
        // Program changes could select a different preset outside the revision.
        if ((st & 0xf0) == 0xc0)
            return noErr;
        midiStamp = mach_absolute_time();
        return events.push({offset == UINT32_MAX ? 0 : offset, uint8_t(st), uint8_t(a), uint8_t(b)})
                   ? OSStatus(noErr)
                   : OSStatus(kAudioUnitErr_CannotDoInCurrentContext);
    }
    OSStatus StartNote(MusicDeviceInstrumentID, MusicDeviceGroupID group, NoteInstanceID *note, UInt32 offset,
                       const MusicDeviceNoteParams &v) noexcept AUSDK_RTSAFE override {
        if (group >= 16 || !(v.mPitch >= 0 && v.mPitch <= 127 && v.mVelocity > 0 && v.mVelocity <= 127))
            return kAudio_ParamError;
        auto pitch = UInt32(lroundf(v.mPitch));
        if (note)
            *note = pitch;
        return MIDIEvent(0x90 | group, pitch, std::max(UInt32(1), UInt32(lroundf(v.mVelocity))), offset);
    }
    OSStatus StopNote(MusicDeviceGroupID group, NoteInstanceID note,
                      UInt32 offset) noexcept AUSDK_RTSAFE override {
        if (group >= 16 || note >= 128)
            return kAudio_ParamError;
        return MIDIEvent(0x80 | group, note, 0, offset);
    }
#if AUSDK_HAVE_MIDI2
    // Accept UMP-encoded MIDI 1.0 channel voice from hosts that use the
    // newer entry point. Never reinterpret data from a different UMP group.
    OSStatus MIDIEventList(UInt32 base, const struct MIDIEventList *list) noexcept AUSDK_RTSAFE override {

        if (!list || list->protocol != kMIDIProtocol_1_0 || list->numPackets > capacity) {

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

                events.invalidate();
                return kAudio_ParamError;
            }
            total += packet->wordCount;
            for (UInt32 j = 0; j < packet->wordCount;) {
                const auto word = packet->words[j];
                const uint32_t width = lengths[word >> 28];
                if (width > packet->wordCount - j) {

                    events.invalidate();
                    return kAudio_ParamError;
                }
                j += width;
                if ((word >> 24) != 0x20) {

                    continue;
                }
                const auto rc = MIDIEvent((word >> 16) & 255, (word >> 8) & 255, word & 255,
                                          base + UInt32(packet->timeStamp));
                if (rc != noErr) {
                    events.invalidate();
                    return rc;
                }
            }
        }
        return noErr;
    }
#endif
    OSStatus Render(AudioUnitRenderActionFlags &flags, const AudioTimeStamp &t,
                    UInt32 n) noexcept AUSDK_RTSAFE override {
        auto out = GetOutput0().GetBufferListOrError();
        if (!out || !n)
            return out ? OSStatus(noErr) : OSStatus(kAudio_ParamError);
        auto &cb = GetHostCallbackInfo();
        Boolean play = 0, rec = 0, change = 0, loop = 0;
        double frame = 0, start = 0, end = 0;
        int mode = -1;
        if (cb.transportStateProc2 &&
            !cb.transportStateProc2(cb.hostUserData, &play, &rec, &change, &frame, &loop, &start, &end))
            mode = rec ? 2 : play ? 1 : 0;
        transport = mode;
        stamp = mach_absolute_time();
        int slot = live.load();
        reading.store(slot);
        if (live.load() != slot) {
            slot = live.load();
            reading.store(slot);
            if (live.load() != slot) {
                reading.store(-1);
                return kAudioUnitErr_CannotDoInCurrentContext;
            }
        }
        auto &v = voices[slot];
        for (unsigned i = 0; i < 4; i++) {
            float value = std::clamp(v.base[i] + param(i + 1) * 0.01f, 0.f, 1.f);
            if (value != v.last[i]) {
                if (!AudioUnitSetParameter(v.unit, 49618 + i, 0, 0, value, 0))
                    v.last[i] = value;
                else
                    ++failures;
            }
        }
        unsigned count = 0;
        const bool intact = events.drain(block, count);
        if (reset.exchange(false) || !intact) {
            for (unsigned ch = 0; ch < 16; ch++) {
                MusicDeviceMIDIEvent(v.unit, 0xb0 | ch, 64, 0, 0);
                MusicDeviceMIDIEvent(v.unit, 0xb0 | ch, 123, 0, 0);
            }
            notes.reset();
        }
        for (unsigned i = 0; i < count; i++) {
            auto e = block[i];
            if (notes.process(e, 0, 100) &&
                MusicDeviceMIDIEvent(v.unit, e.status, e.a, e.b, std::min(e.offset, n - 1))) {
                ++failures;
                reset = true;
            }
        }
        held = notes.liveChannels();
        OSStatus status = AudioUnitRender(v.unit, &flags, &t, 0, n, &*out);
        if (status)
            ++failures;
        reading.store(-1);
        ++sequence;
        return status;
    }
};
AUSDK_COMPONENT_ENTRY(ausdk::AUMusicDeviceFactory, PilotRack)
