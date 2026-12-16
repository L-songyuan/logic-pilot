// Isolated validation host. No visible window, audio device or public MIDI ports.
#import <Cocoa/Cocoa.h>
#import <AVFoundation/AVFoundation.h>
#import <CoreAudioKit/CoreAudioKit.h>
#import <AudioToolbox/AudioToolbox.h>
#import <AudioToolbox/AUCocoaUIView.h>
#include <dlfcn.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <poll.h>
#include "../audio-unit/PilotDisplay.hpp"

static void require(bool condition, const char *label) {
    if (!condition) {
        fprintf(stderr, "Pilot Editor failure: %s\n", label);
        std::exit(3);
    }
}
static void ok(OSStatus rc, const char *label) {
    if (rc) {
        fprintf(stderr, "Pilot Editor %s: %d\n", label, int(rc));
        std::exit(2);
    }
}
static OSStatus input(void *, AudioUnitRenderActionFlags *, const AudioTimeStamp *, UInt32, UInt32 frames,
                      AudioBufferList *list) noexcept {
    for (UInt32 c = 0; c < list->mNumberBuffers; c++) {
        auto *d = (float *)list->mBuffers[c].mData;
        if (!d)
            return -50;
        for (UInt32 n = 0; n < frames; n++)
            d[n] = float(0.35 * std::sin(n * M_PI / 24.) * (c ? 0.67 : 1));
        list->mBuffers[c].mDataByteSize = frames * sizeof(float);
    }
    return noErr;
}
static AVAudioUnit *remoteUnit(AudioComponentDescription desc) {
    __block bool complete = false;
    __block AVAudioUnit *node = nil;
    [AVAudioUnit instantiateWithComponentDescription:desc
                                             options:kAudioComponentInstantiation_LoadOutOfProcess
                                   completionHandler:^(AVAudioUnit *obj, NSError *err) {
                                     if (err)
                                         NSLog(@"%@", err);
                                     dispatch_async(dispatch_get_main_queue(), ^{
                                       node = obj;
                                       complete = true;
                                     });
                                   }];
    for (int i = 0; i < 500 && !complete; ++i)
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.02, true);
    require(complete && node, "remote AU construction");
    return node;
}
static AudioUnit createUnit(AudioComponent component, AVAudioUnit *node, unsigned tag) {
    AudioUnit unit = node.audioUnit;
    if (!node)
        ok(AudioComponentInstanceNew(component, &unit), "open");
    AURenderCallbackStruct cb{input, nullptr};
    ok(AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &cb,
                            sizeof(cb)),
       "input");
    ok(AudioUnitSetParameter(unit, 3, kAudioUnitScope_Global, 0, tag, 0), "tag");
    ok(AudioUnitInitialize(unit), "initialize");
    return unit;
}
static pilot::DisplayPacket getPacket(AudioUnit unit) {
    pilot::DisplayPacket packet{};
    UInt32 bytes = sizeof(packet);
    ok(AudioUnitGetProperty(unit, pilot::progressProperty, kAudioUnitScope_Global, 0, &packet, &bytes),
       "progress packet");
    require(bytes == sizeof(packet) && packet.version == 3, "display protocol");
    return packet;
}
static void render(AudioUnit unit, unsigned position) {
    std::array<float, 512> l{}, r{};
    struct Pair {
        UInt32 count;
        AudioBuffer buffers[2];
    } pair{2, {{1, 2048, l.data()}, {1, 2048, r.data()}}};
    AudioTimeStamp t{};
    t.mSampleTime = position;
    t.mFlags = kAudioTimeStampSampleTimeValid;
    AudioUnitRenderActionFlags flags = 0;
    ok(AudioUnitRender(unit, &flags, &t, 0, 512, reinterpret_cast<AudioBufferList *>(&pair)), "render");
    require(std::abs(l[12] - 0.35f) < 0.0001f, "progress must not change samples");
}
static id<AUCocoaUIBase> factoryFor(AudioUnit unit) {
    AudioUnitCocoaViewInfo info{};
    UInt32 bytes = sizeof(info);
    ok(AudioUnitGetProperty(unit, kAudioUnitProperty_CocoaUI, kAudioUnitScope_Global, 0, &info, &bytes),
       "Cocoa property");
    NSURL *url = CFBridgingRelease(info.mCocoaAUViewBundleLocation);
    NSString *name = CFBridgingRelease(info.mCocoaAUViewClass[0]);
    require([name isEqualToString:@"LPPilotEditorFactory"] &&
                [url.lastPathComponent isEqualToString:@"PilotEditor.bundle"],
            "editor identity");
    NSBundle *ui = [NSBundle bundleWithURL:url];
    NSError *err = nil;
    if (![ui loadAndReturnError:&err]) {
        NSLog(@"%@", err);
        std::exit(1);
    }
    Class factory = [ui classNamed:name] ?: NSClassFromString(name);
    require([factory conformsToProtocol:@protocol(AUCocoaUIBase)], "published view class");
    return [[factory alloc] init];
}
static NSViewController *requestController(AVAudioUnit *node) {
    __block NSViewController *controller = nil;
    [node.AUAudioUnit requestViewControllerWithCompletionHandler:^(NSViewController *v) {
      dispatch_async(dispatch_get_main_queue(), ^{
        controller = v;
      });
    }];
    for (unsigned i = 0; i < 400 && !controller; ++i)
        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.02, true);
    require(controller != nil, "hosted view controller");
    return controller;
}
// Measure both the dark capsule and the dot + visible text in the native render.
// Pixel coordinates here use the bitmap's upper-left origin.
static void checkStatus(NSView *view, int scale, const char *state) {
    const NSInteger width = view.bounds.size.width * scale, height = view.bounds.size.height * scale;
    NSBitmapImageRep *image = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:nullptr
                                                                     pixelsWide:width
                                                                     pixelsHigh:height
                                                                  bitsPerSample:8
                                                                samplesPerPixel:4
                                                                       hasAlpha:YES
                                                                       isPlanar:NO
                                                                 colorSpaceName:NSDeviceRGBColorSpace
                                                                    bytesPerRow:0
                                                                   bitsPerPixel:0];
    image.size = view.bounds.size;
    [view cacheDisplayInRect:view.bounds toBitmapImageRep:image];
    struct Bounds {
        int left = 9999, right = -1, top = 9999, bottom = -1;
        void add(int x, int y) {
            left = std::min(x, left);
            right = std::max(x, right);
            top = std::min(y, top);
            bottom = std::max(y, bottom);
        }
    } bg, ink;
    for (int y = 6 * scale; y < 40 * scale; ++y) {
        for (int x = 476 * scale; x < 578 * scale; ++x) {
            NSColor *c = [[image colorAtX:x y:y] colorUsingColorSpace:NSColorSpace.sRGBColorSpace];
            if (c.alphaComponent < .99) continue;
            if (c.greenComponent < .176) bg.add(x, y);
            if (std::max({c.redComponent, c.greenComponent, c.blueComponent}) > .49) ink.add(x, y);
        }
    }
    const double dx = (ink.left + ink.right - bg.left - bg.right) * .5;
    const double dy = (ink.top + ink.bottom - bg.top - bg.bottom) * .5;
    fprintf(stderr, "Badge %s %dx: center error (%+.1f, %+.1f) px\n", state, scale, dx, dy);
    require(bg.right - bg.left > 70 * scale && ink.right - ink.left > 35 * scale &&
            ink.bottom - ink.top > 6 * scale && ink.left > bg.left && ink.right < bg.right,
            "status badge content and padding");
    require(std::abs(dx) <= 1 && std::abs(dy) <= 1, "status badge centered within one pixel");
}

int main(int argc, char **argv) {
    @autoreleasepool {
        [NSApplication.sharedApplication setActivationPolicy:NSApplicationActivationPolicyProhibited];
        const bool remote = argc > 1 && !strcmp(argv[1], "--oop");
        AudioComponentDescription desc{'aufx', 'Plb2', 'LPil', 0, 0};
        AudioComponent component = nullptr;
        if (remote)
            component = AudioComponentFindNext(nullptr, &desc);
        else {
            void *lib = dlopen("dist/Logic Pilot Bridge.component/Contents/MacOS/PilotBridge",
                               RTLD_NOW | RTLD_LOCAL);
            require(lib != nullptr, "load local AU");
            auto entry = (AudioComponentFactoryFunction)dlsym(lib, "PilotBridgeFactory");
            require(entry, "AU factory");
            component = AudioComponentRegister(&desc, CFSTR("Logic Pilot: Pilot Bridge"), 0x30001, entry);
        }
        require(component, "component");
        AVAudioUnit *node = remote ? remoteUnit(desc) : nil;
        AVAudioUnit *node2 = remote ? remoteUnit(desc) : nil;
        AudioUnit first = createUnit(component, node, 917), second = createUnit(component, node2, 918);
        NSViewController *controller = nil;
        __strong NSView *view = nil;
        @autoreleasepool {
            if (remote) {
                controller = requestController(node);
                view = controller.view;
            } else {
                auto factory = factoryFor(first);
                require([factory interfaceVersion] == 0, "view version");
                view = [factory uiViewForAudioUnit:first withSize:NSMakeSize(590, 378)];
            }
        }
        require(view != nil, "Cocoa view");
        // A hidden parent supplies the responder chain and run loop, never a foreground window.
        NSWindow *parent = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 590, 378)
                                                       styleMask:NSWindowStyleMaskBorderless
                                                         backing:NSBackingStoreBuffered
                                                           defer:YES];
        [parent setReleasedWhenClosed:NO];
        NSViewController *container = [[NSViewController alloc] init];
        container.view = [[NSView alloc] initWithFrame:NSMakeRect(0, 0, 590, 378)];
        parent.contentViewController = container;
        if (remote)
            [container addChildViewController:controller];
        [parent.contentView addSubview:view];
        require(!parent.isVisible, "hidden staging parent");
        unsigned pos = 0;
        char line[48];
        printf("{\"pid\":%d,\"ready\":true}\n", getpid());
        fflush(stdout);
        while (true) {
            pollfd inputWait{STDIN_FILENO, POLLIN, 0};
            while (poll(&inputWait, 1, 0) == 0) {
                @autoreleasepool {
                    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.012, true);
                }
            }
            if (!fgets(line, sizeof(line), stdin))
                break;
            if (!strncmp(line, "exit", 4))
                break;
            @autoreleasepool {
                const bool renew = !strncmp(line, "recreate", 8);
                if (renew || !strncmp(line, "reopen", 6)) {
                    if (remote && renew)
                        [controller removeFromParentViewController];
                    [view removeFromSuperview];
                    view = nil;
                    // Test both window reuse and complete destruction/recreation.
                    for (int i = 0; i < 25; i++)
                        CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.005, false);
                    if (remote) {
                        if (renew) {
                            controller = nil;
                            for (int i = 0; i < 40; i++)
                                CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.01, false);
                            controller = requestController(node);
                            [container addChildViewController:controller];
                        }
                        view = controller.view;
                    } else {
                        view = [factoryFor(first) uiViewForAudioUnit:first withSize:NSZeroSize];
                    }
                    require(view != nil, "reopened editor");
                    view.frame = parent.contentView.bounds;
                    [parent.contentView addSubview:view];
                }
                render(first, pos);
                render(second, pos);
                pos += 512;
                auto a = remote ? pilot::DisplayPacket{} : getPacket(first),
                     b = remote ? pilot::DisplayPacket{} : getPacket(second);
                require(b.revision == 0 && b.message[0] == 0, "other instance updated");
                for (int i = 0; i < 39; ++i)
                    CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.005, false);
                require(![parent isVisible], "test host must stay hidden");
                if (remote) {
                    if (view.frame.size.width != 590 || view.frame.size.height != 378)
                        NSLog(@"Unexpected size %@ host %@", NSStringFromRect(view.frame),
                              NSStringFromRect(parent.frame));
                    require(view.frame.size.width == 590 && view.frame.size.height == 378,
                            "Remote view size");
                } else {
                    require(view != nil && view.frame.size.width == 590 && view.frame.size.height == 378,
                            "native editor dimensions");
                    NSSegmentedControl *tabs = nil;
                    int sliders = 0, buttons = 0;
                    for (NSView *child in view.subviews) {
                        if ([child isKindOfClass:NSSlider.class]) {
                            auto *slider = (NSSlider *)child;
                            require(slider.tag >= 0 && slider.tag < 3, "only audible parameters on display");
                            require(slider.frame.size.width == 168, "mix slider width");
                            sliders++;
                        }
                        if ([child isKindOfClass:NSButton.class]) buttons++;
                        if ([child isKindOfClass:NSSegmentedControl.class]) tabs = (NSSegmentedControl *)child;
                    }
                    require(sliders == 3 && tabs.segmentCount == 3 && buttons == 5, "mix sliders, tabs and actions");
                    AudioUnitParameterValue bridgeID = 0;
                    ok(AudioUnitGetParameter(first, 3, kAudioUnitScope_Global, 0, &bridgeID), "stored tag");
                    require(bridgeID == 917, "hiding the instance tag must preserve its value");
                    const bool request = !strncmp(line, "user", 4);
                    if (request) {
                        const int tag = atoi(line + 4);
                        bool hit = false;
                        for (NSView *child in view.subviews) {
                            if ([child isKindOfClass:NSButton.class] && ((NSButton *)child).tag == tag) {
                                NSButton *button = (NSButton *)child;
                                require(button.enabled, "enabled editor request");
                                [button sendAction:button.action to:button.target];
                                hit = true;
                            }
                        }
                        require(hit, "found editor request button");
                    }
                    const bool activity = !strncmp(line, "history", 7), tracks = !strncmp(line, "tracks", 6);
                    const char *state = tracks ? "tracks" : activity ? "activity" : request ? "request" :
                        !strncmp(line, "idle", 4) ? "idle" : !strncmp(line, "done", 4) ? "done" :
                        !strncmp(line, "paused", 6) ? "paused" : !strncmp(line, "draw", 4) ? "connected" : nullptr;
                    if (state) {
                        tabs.selectedSegment = tracks ? 2 : activity ? 1 : 0;
                        [tabs sendAction:tabs.action to:tabs.target];
                        checkStatus(view, 1, state);
                        checkStatus(view, 2, state);
                        NSBitmapImageRep *bmp = [view bitmapImageRepForCachingDisplayInRect:view.bounds];
                        [view cacheDisplayInRect:view.bounds toBitmapImageRep:bmp];
                        NSData *png = [bmp representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                        NSString *name = !strcmp(state, "connected") ? @".build/editor.png" :
                            [NSString stringWithFormat:@".build/editor-%s.png", state];
                        require([png writeToFile:name atomically:YES], "offscreen image");
                    }
                }
                NSData *payload = [[NSData alloc] initWithBase64EncodedString:@(a.message) options:0];
                NSDictionary *data = payload.length ? [NSJSONSerialization JSONObjectWithData:payload
                                                                                      options:0
                                                                                        error:nil]
                                                    : @{};
                NSDictionary *report = @{
                    @"revision" : @(a.revision),
                    @"other" : @(b.revision),
                    @"progress" : data ?: @{},
                    @"left" : @(a.left),
                    @"right" : @(a.right)
                };
                NSData *j = [NSJSONSerialization dataWithJSONObject:report options:0 error:nil];
                fwrite(j.bytes, 1, j.length, stdout);
                printf("\n");
                fflush(stdout);
            }
        }
        [view removeFromSuperview];
        [controller removeFromParentViewController];
        [parent setContentView:nil];
        view = nil;
        parent = nil;
        ok(AudioUnitUninitialize(first), "stop");
        ok(AudioUnitUninitialize(second), "stop second");
        controller = nil;
        if (!remote) {
            AudioComponentInstanceDispose(first);
            AudioComponentInstanceDispose(second);
        }
        node = nil;
        node2 = nil;
    }
}
