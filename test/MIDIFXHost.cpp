// Offline AU host. Default tests load the built bundle privately. The optional
// registered run uses Apple's AUHostingService without any sound or external ports.
#include <dispatch/dispatch.h>
#include <AudioToolbox/AudioToolbox.h>
#include <AudioUnit/AudioUnit.h>
#include <CoreMIDI/CoreMIDI.h>
#include <CoreFoundation/CoreFoundation.h>
#include <array>
#include <cassert>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <source_location>
#include <csignal>
#include <dlfcn.h>
#include <thread>
#include <unistd.h>
#include "../audio-unit/NoteMap.hpp"

using pilot::midifx::Event;
static const bool remoteHost = std::getenv("LP_MIDI_TEST_OOP") != nullptr;
#undef assert
#define assert(condition)                                                                                    \
    do {                                                                                                     \
        if (!(condition)) {                                                                                  \
            std::fprintf(stderr, "MIDI host assertion at %u: %s\n", __LINE__, #condition);                   \
            std::exit(2);                                                                                    \
        }                                                                                                    \
    } while (false)
static volatile sig_atomic_t done = 0;
static void finish(int) { done = 1; }
static void ok(OSStatus code, const std::source_location here = std::source_location::current()) {
    if (code) {
        std::fprintf(stderr, "Host OSStatus %d at line %u\n", int(code), here.line());
        std::exit(1);
    }
}
constexpr unsigned blockSize = 512;

struct MIDIHost {
    AudioUnit unit{};
    std::array<Event, 1024> events{};
    unsigned count = 0;
    double time = 0;
    bool recording = false, fail = false;
    static OSStatus midi(void *opaque, const AudioTimeStamp *stamp, UInt32 port,
                         const MIDIPacketList *data) noexcept {
        auto &h = *static_cast<MIDIHost *>(opaque);
        assert(port == 0 && (stamp->mFlags & kAudioTimeStampSampleTimeValid));
        if (h.fail)
            return -1;
        auto p = &data->packet[0];
        for (unsigned n = 0; n < data->numPackets; ++n) {
            // The remote host may put the absolute time in the packet and use
            // a timestamp origin of zero. Verify the exact combined time.
            const double offset = stamp->mSampleTime + double(p->timeStamp) - h.time;
            assert(p->length >= 2 && p->length <= 3 && offset >= 0 && offset < blockSize &&
                   h.count < h.events.size());
            h.events[h.count++] = {uint32_t(offset), p->data[0], p->data[1],
                                   uint8_t(p->length == 3 ? p->data[2] : 0)};
            p = MIDIPacketNext(p);
        }
        return noErr;
    }
    static OSStatus transport(void *ctx, Boolean *play, Boolean *rec, Boolean *change, Float64 *pos,
                              Boolean *cycle, Float64 *l, Float64 *r) noexcept {
        auto &h = *static_cast<MIDIHost *>(ctx);
        if (play)
            *play = true;
        if (rec)
            *rec = h.recording;
        if (change)
            *change = false;
        if (pos)
            *pos = h.time;
        if (cycle)
            *cycle = false;
        if (l)
            *l = 0;
        if (r)
            *r = 0;
        return noErr;
    }
    MIDIHost(AudioComponent component, int tag) {
        if (remoteHost) {
            __block bool complete = false;
            __block AudioUnit remote = nullptr;
            __block OSStatus code = 0;
            AudioComponentInstantiate(component, kAudioComponentInstantiation_LoadOutOfProcess,
                                      ^(AudioComponentInstance instance, OSStatus rc) {
                                        dispatch_async(dispatch_get_main_queue(), ^{
                                          code = rc;
                                          remote = instance;
                                          complete = true;
                                        });
                                      });
            for (int i = 0; i < 480 && !complete; ++i)
                CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.02, true);
            assert(complete);
            ok(code);
            unit = remote;
        } else {
            ok(AudioComponentInstanceNew(component, &unit));
        }
        CFArrayRef outputs{};
        UInt32 bytes = sizeof(outputs);
        ok(AudioUnitGetProperty(unit, kAudioUnitProperty_MIDIOutputCallbackInfo, kAudioUnitScope_Global, 0,
                                &outputs, &bytes));
        assert(outputs && CFArrayGetCount(outputs) == 1);
        CFRelease(outputs);
        AUMIDIOutputCallbackStruct cb{midi, this};
        ok(AudioUnitSetProperty(unit, kAudioUnitProperty_MIDIOutputCallback, kAudioUnitScope_Global, 0, &cb,
                                sizeof(cb)));
        HostCallbackInfo hc{};
        hc.hostUserData = this;
        hc.transportStateProc2 = transport;
        ok(AudioUnitSetProperty(unit, kAudioUnitProperty_HostCallbacks, kAudioUnitScope_Global, 0, &hc,
                                sizeof(hc)));
        AudioStreamBasicDescription fmt{48000,
                                        kAudioFormatLinearPCM,
                                        UInt32(kAudioFormatFlagsNativeFloatPacked) |
                                            UInt32(kAudioFormatFlagIsNonInterleaved),
                                        4,
                                        1,
                                        4,
                                        2,
                                        32,
                                        0};
        ok(AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 0, &fmt,
                                sizeof(fmt)));
        set(2, tag);
        ok(AudioUnitInitialize(unit));
    }
    ~MIDIHost() {
        ok(AudioUnitUninitialize(unit));
        ok(AudioComponentInstanceDispose(unit));
    }
    void set(UInt32 index, float value) {
        ok(AudioUnitSetParameter(unit, index, kAudioUnitScope_Global, 0, value, 0));
    }
    void input(uint8_t s, uint8_t a, uint8_t b, uint32_t delta) {
        const auto rc = MusicDeviceMIDIEvent(unit, s, a, b, delta);
        if (rc)
            std::fprintf(stderr, "Input %02x, %u, %u, offset %u\n", s, a, b, delta);
        ok(rc);
    }
    void render() {
        std::array<float, blockSize> left{}, right{};
        left.fill(1);
        right.fill(1);
        struct Pair {
            UInt32 count;
            AudioBuffer buffers[2];
        };
        Pair pair{2, {{1, blockSize * 4, left.data()}, {1, blockSize * 4, right.data()}}};
        AudioTimeStamp stamp{};
        stamp.mSampleTime = time;
        stamp.mFlags = kAudioTimeStampSampleTimeValid;
        AudioUnitRenderActionFlags flags = 0;
        count = 0;
        ok(AudioUnitRender(unit, &flags, &stamp, 0, blockSize, reinterpret_cast<AudioBufferList *>(&pair)));
        assert(flags & kAudioUnitRenderAction_OutputIsSilence);
        for (unsigned i = 0; i < blockSize; i++)
            assert(left[i] == 0 && right[i] == 0);
        time += blockSize;
    }
    void verify() {
        render();
        assert(count == 0);
        input(0x92, 60, 100, 34);
        render();
        assert(count == 1 && events[0].a == 60 && events[0].b == 100 && events[0].offset == 34);
        set(0, 7);
        set(1, 50);
        input(0x82, 60, 23, 130);
        input(0xa2, 60, 12, 63);
        input(0x92, 60, 110, 159);
        render();
        assert(count == 3 && events[0].a == 60 && events[0].offset == 63 && events[1].a == 60 &&
               events[1].b == 23 && events[2].a == 67 && events[2].b == 55);
        set(0, -12);
        input(0x92, 60, 0, 6);
        render();
        assert(count == 1 && events[0].a == 67 && events[0].b == 0);
        input(0x99, 5, 100, 2);
        input(0x89, 5, 0, 12);
        render();
        assert(count == 0);
        input(0xb0, 64, 127, 6);
        input(0xc8, 55, 0, 6);
        input(0xe4, 0, 63, 11);
        render();
        assert(count == 3 && events[0].b == 127 && events[1].a == 55 && events[1].size() == 2 &&
               events[2].b == 63);
        ok(MusicDeviceMIDIEvent(unit, 0xc8, 55, 0, 5));
        ok(MusicDeviceMIDIEvent(unit, 0xd4, 41, 0, 7));
        render();
        assert(count == 2 && events[0].a == 55 && events[1].a == 41 && events[1].size() == 2);
        ok(AudioUnitReset(unit, kAudioUnitScope_Global, 0));
        render();
        assert(count == 2 && events[0].a == 64 && events[0].b == 0 && events[1].a == 123);
        UInt32 on = 1;
        ok(AudioUnitSetProperty(unit, kAudioUnitProperty_BypassEffect, kAudioUnitScope_Global, 0, &on,
                                sizeof(on)));
        input(0x90, 64, 100, 44);
        render();
        assert(events[0].a == 64 && events[0].b == 100);
        on = 0;
        ok(AudioUnitSetProperty(unit, kAudioUnitProperty_BypassEffect, kAudioUnitScope_Global, 0, &on,
                                sizeof(on)));
        input(0x80, 64, 0, 90);
        render();
        assert(events[0].a == 64);
        // Process-isolated callbacks do not propagate the return code to the plug-in.
        if (!remoteHost) {
            fail = true;
            input(0x95, 65, 110, 4);
            render();
            fail = false;
            render();
            assert(count == 2 && events[0].status == 0xb5 && events[1].a == 123);
        }
        set(0, 0);
        set(1, 100);
        MIDIEventList list{};
        auto *packet = MIDIEventListInit(&list, kMIDIProtocol_1_0);
        const UInt32 attack = 0x20944a20, release = 0x20844a00;
        packet = MIDIEventListAdd(&list, sizeof(list), packet, 6, 1, &attack);
        assert(packet);
        packet = MIDIEventListAdd(&list, sizeof(list), packet, 69, 1, &release);
        assert(packet);
        ok(MusicDeviceMIDIEventList(unit, 12, &list));
        render();
        assert(count == 2 && events[0].offset == 18 && events[1].offset == 81 && events[0].a == 74 &&
               events[1].a == 74);
        assert(events[0].status == 0x94 && events[1].status == 0x84);
        if (remoteHost)
            return;
        // A non-channel UMP can follow program change in the same callback.
        // Its trailing data word must not be decoded as a second note.
        packet = MIDIEventListInit(&list, kMIDIProtocol_1_0);
        const UInt32 mixed[] = {0x20c83700, 0x30210000, 0x2093417f, 0x20d83400};
        packet = MIDIEventListAdd(&list, sizeof(list), packet, 9, 4, mixed);
        assert(packet);
        ok(MusicDeviceMIDIEventList(unit, 7, &list));
        render();
        assert(count == 2 && events[0].status == 0xc8 && events[0].a == 55 && events[1].status == 0xd8 &&
               events[1].a == 52);
        assert(events[0].offset == 16 && events[1].offset == 16);
    }
    void example() {
        input(0x93, 60, 88, 23);
        input(0x83, 60, 40, 389);
        render();
        assert(count == 2 && events[0].a == events[1].a && events[0].offset == 23 && events[1].offset == 389);
    }
};

int main(int argc, char **) {
    AudioComponentDescription desc{kAudioUnitType_MIDIProcessor, 'Plm2', 'LPil', 0, 0};
    AudioComponent component = nullptr;
    if (remoteHost) {
        component = AudioComponentFindNext(nullptr, &desc);
    } else {
        auto module =
            dlopen("dist/Logic Pilot MIDI.component/Contents/MacOS/PilotMIDI", RTLD_LOCAL | RTLD_NOW);
        if (!module) {
            std::fprintf(stderr, "%s\n", dlerror());
            return 1;
        }
        auto factory = reinterpret_cast<AudioComponentFactoryFunction>(dlsym(module, "PilotMIDIFactory"));
        assert(factory);
        component = AudioComponentRegister(&desc, CFSTR("Logic Pilot: Pilot MIDI"), 0x20100, factory);
    }
    assert(component);
    std::signal(SIGTERM, finish);
    std::signal(SIGINT, finish);
    MIDIHost first(component, 941), second(component, 942);
    first.verify();
    second.verify();
    second.recording = true;
    for (unsigned i = 0; i < (argc == 1 ? 1u : 3000u) && !done; ++i) {
        first.example();
        second.example();
        if (i % 5 == 0) {
            std::printf("{\"pid\":%d,\"pitch\":%d,\"velocity\":%d,\"other\":%d}\n", getpid(),
                        first.events[0].a, first.events[0].b, second.events[0].a);
            std::fflush(stdout);
        }
        if (argc > 1)
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
}
