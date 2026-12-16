// Standalone, in-memory Audio Unit host. No output device is opened.
#include <AudioToolbox/AudioToolbox.h>
#include <AudioUnit/AudioUnit.h>
#include <CoreFoundation/CoreFoundation.h>
#include <array>
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <thread>
#include <chrono>
#include <csignal>
#include <unistd.h>
#include <poll.h>
#include <dispatch/dispatch.h>
#include <dlfcn.h>

constexpr UInt32 size = 480;
constexpr double hz = 48000;
static volatile sig_atomic_t stopped = 0;
static void finish(int) { stopped = 1; }
void require(bool condition, const char *field) {
    if (!condition) {
        std::fprintf(stderr, "Audio Unit check failed: %s\n", field);
        std::exit(1);
    }
}
void valid(OSStatus code, const char *field) {
    if (code != noErr) {
        std::fprintf(stderr, "AU error %d: %s\n", (int)code, field);
        std::exit(2);
    }
}
struct Engine {
    AudioUnit au{};
    int channels;
    char transportMode = 'P';
    double cursor{0};
    float peakL{0}, peakR{0}, error{0};
    std::array<float, size> sine{}, left{}, right{};
    struct Pair {
        UInt32 count;
        AudioBuffer buffers[2];
    };
    static OSStatus input(void *p, AudioUnitRenderActionFlags *, const AudioTimeStamp *, UInt32, UInt32 count,
                          AudioBufferList *data) noexcept {
        Engine *e = static_cast<Engine *>(p);
        if (!e || count > size || data->mNumberBuffers != unsigned(e->channels))
            return kAudio_ParamError;
        for (unsigned k = 0; k < data->mNumberBuffers; ++k) {
            auto &b = data->mBuffers[k];
            auto *x = static_cast<float *>(b.mData);
            if (!x)
                return kAudio_ParamError;
            for (UInt32 i = 0; i < count; ++i)
                x[i] = k == 0 ? e->sine[i] : -e->sine[i];
            b.mDataByteSize = count * sizeof(float);
        }
        return noErr;
    }
    static OSStatus beat(void *ctx, Float64 *x, Float64 *t) noexcept {
        auto e = static_cast<Engine *>(ctx);
        if (x)
            *x = 8 + e->cursor / hz * 2;
        if (t)
            *t = 120;
        return noErr;
    }
    static OSStatus location(void *, UInt32 *d, Float32 *n, UInt32 *v, Float64 *bar) noexcept {
        if (d)
            *d = 120;
        if (n)
            *n = 4;
        if (v)
            *v = 4;
        if (bar)
            *bar = 8;
        return noErr;
    }
    static OSStatus transport(void *ctx, Boolean *playing, Boolean *recording, Boolean *change,
                              Float64 *frame, Boolean *cycle, Float64 *l, Float64 *r) noexcept {
        if (playing)
            *playing = static_cast<Engine *>(ctx)->transportMode != 'S';
        if (recording)
            *recording = static_cast<Engine *>(ctx)->transportMode == 'R';
        if (change)
            *change = false;
        if (frame)
            *frame = static_cast<Engine *>(ctx)->cursor;
        if (cycle)
            *cycle = true;
        if (l)
            *l = 8;
        if (r)
            *r = 24;
        return noErr;
    }
    explicit Engine(int ch, float tag) : channels(ch) {
        AudioComponentDescription desc{'aufx', 'Plb2', 'LPil', 0, 0};
        auto component = AudioComponentFindNext(nullptr, &desc);
        if (std::getenv("LP_TEST_LOCAL")) {
            static const auto local = []() {
                auto *module = dlopen("dist/Logic Pilot Bridge.component/Contents/MacOS/PilotBridge",
                                      RTLD_LOCAL | RTLD_NOW);
                require(module != nullptr, "Built AU bundle");
                auto factory =
                    reinterpret_cast<AudioComponentFactoryFunction>(dlsym(module, "PilotBridgeFactory"));
                require(factory != nullptr, "Built AU entry");
                AudioComponentDescription d{'aufx', 'Plb2', 'LPil', 0, 0};
                return AudioComponentRegister(&d, CFSTR("Logic Pilot: Pilot Bridge"), 0x20500, factory);
            }();
            component = local;
        }
        require(component != nullptr, "registered Pilot Bridge");
        if (std::getenv("LP_TEST_REMOTE")) {
            __block AudioUnit result = nullptr;
            __block OSStatus code = -1;
            __block bool complete = false;
            AudioComponentInstantiate(component, kAudioComponentInstantiation_LoadOutOfProcess,
                                      ^(AudioComponentInstance instance, OSStatus err) {
                                        dispatch_async(dispatch_get_main_queue(), ^{
                                          result = instance;
                                          code = err;
                                          complete = true;
                                        });
                                      });
            for (int i = 0; i < 600 && !complete; ++i)
                CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.02, true);
            require(complete, "Audio Unit instantiation time limit");
            valid(code, "remote open");
            au = result;
        } else {
            valid(AudioComponentInstanceNew(component, &au), "open");
        }
        AudioStreamBasicDescription fmt{hz,
                                        kAudioFormatLinearPCM,
                                        UInt32(kAudioFormatFlagsNativeFloatPacked) |
                                            UInt32(kAudioFormatFlagIsNonInterleaved),
                                        4,
                                        1,
                                        4,
                                        UInt32(ch),
                                        32,
                                        0};
        for (const auto scope : {kAudioUnitScope_Input, kAudioUnitScope_Output})
            valid(AudioUnitSetProperty(au, kAudioUnitProperty_StreamFormat, scope, 0, &fmt, sizeof(fmt)),
                  "format");
        AURenderCallbackStruct callback{input, this};
        valid(AudioUnitSetProperty(au, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0,
                                   &callback, sizeof(callback)),
              "input");
        HostCallbackInfo hc{};
        hc.hostUserData = this;
        hc.beatAndTempoProc = beat;
        hc.musicalTimeLocationProc = location;
        hc.transportStateProc2 = transport;
        valid(AudioUnitSetProperty(au, kAudioUnitProperty_HostCallbacks, kAudioUnitScope_Global, 0, &hc,
                                   sizeof(hc)),
              "callbacks");
        for (UInt32 i = 0; i < size; ++i)
            sine[i] = float(.25 * std::sin(2 * M_PI * i / 48.));
        set(3, tag);
        valid(AudioUnitInitialize(au), "initialize");
    }
    ~Engine() {
        AudioUnitUninitialize(au);
        AudioComponentInstanceDispose(au);
    }
    void set(UInt32 idx, float value) {
        valid(AudioUnitSetParameter(au, idx, kAudioUnitScope_Global, 0, value, 0), "set");
    }
    float get(UInt32 idx) {
        float f = 0;
        valid(AudioUnitGetParameter(au, idx, kAudioUnitScope_Global, 0, &f), "get");
        return f;
    }
    void render() {
        Pair pair{UInt32(channels), {{1, size * 4, left.data()}, {1, size * 4, right.data()}}};
        AudioUnitRenderActionFlags flags = 0;
        AudioTimeStamp time{};
        time.mSampleTime = cursor;
        time.mFlags = kAudioTimeStampSampleTimeValid;
        valid(AudioUnitRender(au, &flags, &time, 0, size, reinterpret_cast<AudioBufferList *>(&pair)),
              "render");
        cursor += size;
        peakL = peakR = error = 0;
        for (UInt32 i = 0; i < size; ++i) {
            peakL = std::max(peakL, std::abs(left[i]));
            error = std::max(error, std::abs(left[i] - sine[i]));
            if (channels > 1) {
                peakR = std::max(peakR, std::abs(right[i]));
                error = std::max(error, std::abs(right[i] + sine[i]));
            }
        }
    }
    void check() {
        render();
        render();
        require(error == 0, "bit-transparent default");
        set(0, -6.0206f);
        render();
        render();
        require(std::abs(peakL - .125f) < 1e-6f, "trim signal");
        set(0, 0);
        if (channels == 2) {
            set(2, 0);
            render();
            render();
            require(peakL == 0 && peakR == 0, "width collapse");
            set(2, 100);
            set(1, 100);
            render();
            render();
            require(peakL == 0 && peakR == .25f, "right balance");
            set(1, 0);
        }
        render();
        render();
        require(error == 0, "return to unity");
        set(0, -12);
        UInt32 on = 1;
        valid(AudioUnitSetProperty(au, kAudioUnitProperty_BypassEffect, kAudioUnitScope_Global, 0, &on,
                                   sizeof(on)),
              "enable bypass");
        render();
        require(error == 0, "bypass");
        on = 0;
        valid(AudioUnitSetProperty(au, kAudioUnitProperty_BypassEffect, kAudioUnitScope_Global, 0, &on,
                                   sizeof(on)),
              "disable bypass");
        set(0, 0);
        render();
        render();
        require(error == 0, "restore bypass");
        set(0, -8);
        render();
        render();
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.06, false);
        require(std::abs(get(0) + 8) < 1e-6f, "state source");
        CFPropertyListRef state = nullptr;
        UInt32 len = sizeof(state);
        valid(AudioUnitGetProperty(au, kAudioUnitProperty_ClassInfo, kAudioUnitScope_Global, 0, &state, &len),
              "snapshot");
        require(state != nullptr, "state");
        set(0, 0);
        render();
        render();
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.06, false);
        valid(AudioUnitSetProperty(au, kAudioUnitProperty_ClassInfo, kAudioUnitScope_Global, 0, &state, len),
              "restore");
        CFRelease(state);
        for (int i = 0; i < 35 && std::abs(get(0) + 8) >= 1e-6f; ++i) {
            render();
            CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.01, false);
        }
        if (std::abs(get(0) + 8) >= 1e-6f)
            std::fprintf(stderr, "Restored value: %f\n", get(0));
        require(std::abs(get(0) + 8) < 1e-6f, "state parameter");
        set(0, 0);
        render();
        render();
    }
};
int main(int argc, char **argv) {
    std::signal(SIGTERM, finish);
    std::signal(SIGINT, finish);
    Engine stereo(2, 932);
    Engine mono(1, 931);
    stereo.check();
    mono.check();
    std::printf("{\"ready\":true,\"pid\":%d,\"stereoError\":%g,\"monoError\":%g}\n", getpid(), stereo.error,
                mono.error);
    std::fflush(stdout);
    const int max = argc == 2 ? std::min(180, std::max(0, atoi(argv[1]))) * 100 : 1;
    for (int n = 0; n < max && !stopped; ++n) {
        pollfd input{STDIN_FILENO, POLLIN, 0};
        if (poll(&input, 1, 0) == 1 && (input.revents & POLLIN)) {
            char event = 0;
            if (read(STDIN_FILENO, &event, 1) == 1) {
                if (event == 'Q')
                    break;
                if (event == 'P' || event == 'R' || event == 'S')
                    stereo.transportMode = event;
            }
        }
        stereo.render();
        mono.render();
        if (n % 20 == 0) {
            std::printf(
                "{\"frame\":%.0f,\"trim\":%.8g,\"width\":%g,\"left\":%.9g,\"right\":%.9g,\"other\":%.9g}\n",
                stereo.cursor, stereo.get(0), stereo.get(2), stereo.peakL, stereo.peakR, mono.peakL);
            std::fflush(stdout);
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
}
