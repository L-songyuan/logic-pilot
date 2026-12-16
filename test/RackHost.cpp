// Headless AUv2 instrument host. MIDI and audio never leave this process graph.
#include <AudioToolbox/AudioToolbox.h>
#include <AudioUnit/AudioUnit.h>
#include <CoreFoundation/CoreFoundation.h>
#include <algorithm>
#include <cmath>
#include <cstdlib>
#include <cstdio>
#include <csignal>
#include <dlfcn.h>
#include <dispatch/dispatch.h>
#include <poll.h>
#include <unistd.h>

static void check(bool ok, const char *message, int code = 0) {
    if (!ok) {
        fprintf(stderr, "%s (%d)\n", message, code);
        exit(1);
    }
}
static void valid(OSStatus rc, const char *label) { check(rc == 0, label, rc); }
static int mode = 0;
static OSStatus transport(void *, Boolean *p, Boolean *r, Boolean *c, Float64 *at, Boolean *cycle, Float64 *a,
                          Float64 *b) {
    if (p)
        *p = mode > 0;
    if (r)
        *r = mode == 2;
    if (c)
        *c = false;
    if (at)
        *at = 0;
    if (cycle)
        *cycle = false;
    if (a)
        *a = 0;
    if (b)
        *b = 0;
    return noErr;
}
static AudioComponent component() {
    AudioComponentDescription d{'aumu', 'PlRk', 'LPil', 0, 0};
    if (std::getenv("LP_TEST_REMOTE"))
        return AudioComponentFindNext(nullptr, &d);
    auto module = dlopen("dist/Logic Pilot Rack.component/Contents/MacOS/PilotRack", RTLD_LOCAL | RTLD_NOW);
    check(module, "Bundle");
    auto factory = reinterpret_cast<AudioComponentFactoryFunction>(dlsym(module, "PilotRackFactory"));
    check(factory, "Factory");
    return AudioComponentRegister(&d, CFSTR("Logic Pilot: Pilot Rack"), 0x20800, factory);
}
static AudioUnit openRack(AudioComponent c, CFPropertyListRef state) {
    __block AudioUnit u = nullptr;
    if (std::getenv("LP_TEST_REMOTE")) {
        __block bool ready = false;
        AudioComponentInstantiate(c, kAudioComponentInstantiation_LoadOutOfProcess,
                                  ^(AudioComponentInstance x, OSStatus r) {
                                    dispatch_async(dispatch_get_main_queue(), ^{
                                      valid(r, "OOP load");
                                      u = x;
                                      ready = true;
                                    });
                                  });
        for (int i = 0; !ready && i < 900; i++)
            CFRunLoopRunInMode(kCFRunLoopDefaultMode, .02, false);
        check(ready, "Timeout");
    } else
        valid(AudioComponentInstanceNew(c, &u), "Instantiate");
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
    valid(AudioUnitSetProperty(u, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 0, &fmt,
                               sizeof(fmt)),
          "Set format");
    if (state)
        valid(AudioUnitSetProperty(u, 0, 0, 0, &state, sizeof(state)), "Pre-init class info");
    HostCallbackInfo cb{};
    cb.transportStateProc2 = transport;
    valid(AudioUnitSetProperty(u, kAudioUnitProperty_HostCallbacks, 0, 0, &cb, sizeof(cb)), "Callbacks");
    valid(AudioUnitInitialize(u), "Initialize");
    if (!state)
        valid(AudioUnitSetParameter(u, 0, 0, 0, 948, 0), "Bridge ID");
    return u;
}
int main() {
    setbuf(stdout, nullptr);
    auto c = component();
    check(c, "Component");
    AudioUnit u = openRack(c, nullptr);
    CFPropertyListRef saved = nullptr;
    puts("ready");
    double time = 0;
    for (int turn = 0; turn < 12000; turn++) {
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, .006, false);
        struct pollfd f = {STDIN_FILENO, POLLIN, 0};
        if (poll(&f, 1, 5) <= 0)
            continue;
        char command = 'q';
        if (read(STDIN_FILENO, &command, 1) != 1 || command == 'q')
            break;
        if (command == 's') {
            if (saved)
                CFRelease(saved);
            saved = nullptr;
            UInt32 n = sizeof(saved);
            valid(AudioUnitGetProperty(u, 0, 0, 0, &saved, &n), "Save class info");
            check(saved && CFDictionaryContainsKey((CFDictionaryRef)saved, CFSTR("PilotPatch1")),
                  "Missing preset");
            puts("saved");
            continue;
        }
        if (command == 'l' || command == 'z') {
            check(saved, "Need class info");
            if (command == 'z') {
                AudioUnitUninitialize(u);
                AudioComponentInstanceDispose(u);
                u = openRack(c, saved);
            } else
                valid(AudioUnitSetProperty(u, 0, 0, 0, &saved, sizeof(saved)), "Restore class info");
            puts("restored");
            continue;
        }
        if (command == 'm') {
            valid(AudioUnitSetParameter(u, 1, 0, 0, 14, 0), "Macro offset");
            puts("macro");
            continue;
        }
        mode = command == 'p' ? 1 : command == 'r' ? 2 : 0;
        const bool sound = command == 'n';
        double peak = 0, energy = 0;
        for (int i = 0; i < (sound ? 94 : 2); i++) {
            if (sound && (i == 0 || i == 58))
                valid(MusicDeviceMIDIEvent(u, i == 0 ? 0x90 : 0x80, 60, i == 0 ? 76 : 0, 12), "MIDI");
            AudioTimeStamp t{};
            t.mSampleTime = time;
            t.mFlags = kAudioTimeStampSampleTimeValid;
            time += 512;
            AudioUnitRenderActionFlags flags = 0;
            float x[512]{}, y[512]{};
            struct Pair {
                UInt32 count;
                AudioBuffer buffers[2];
            } pair{2, {{1, 2048, x}, {1, 2048, y}}};
            valid(AudioUnitRender(u, &flags, &t, 0, 512, (AudioBufferList *)&pair), "Render");
            for (float *channel : {x, y})
                for (int j = 0; j < 512; j++) {
                    const double v = channel[j];
                    check(std::isfinite(v), "Finite output");
                    peak = std::max(peak, std::abs(v));
                    energy += v * v;
                }
        }
        if (sound)
            check(peak > .0001, "Instrument produced no output");
        printf("render %g %g\n", peak, energy);
    }
    if (saved)
        CFRelease(saved);
    AudioUnitUninitialize(u);
    AudioComponentInstanceDispose(u);
    return 0;
}
