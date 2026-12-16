#import "PilotDisplay.hpp"
#import "PilotTaskView.h"
#import <AudioToolbox/AUCocoaUIView.h>
#import <AudioToolbox/AudioToolbox.h>

// This adapter only receives a task frame and sends user requests. The
// historical AU parameters remain intact for sessions that already use them.
@interface LPPilotChannelView : LPPilotTaskView
- (instancetype)initWithUnit:(AudioUnit)unit;
- (void)refresh;
@end

@implementation LPPilotChannelView {
    AudioUnit _unit;
    NSTimer *_clock;
    uint32_t _revision, _requestSequence;
    NSDictionary *_task;
}
- (instancetype)initWithUnit:(AudioUnit)unit {
    if (!(self = [super init]))
        return nil;
    _unit = unit;
    _task = @{};
    _revision = UINT32_MAX;
    __weak LPPilotChannelView *weakSelf = self;
    self.commandHandler = ^BOOL(NSInteger command) {
      LPPilotChannelView *view = weakSelf;
      if (!view || !view->_unit)
          return NO;
      pilot::UserRequest msg{1, view->_revision, uint32_t(command), view->_requestSequence};
      const OSStatus result =
          AudioUnitSetProperty(view->_unit, pilot::requestProperty, kAudioUnitScope_Global, 0, &msg, sizeof(msg));
      [view refresh];
      return result == noErr;
    };
    _clock = [NSTimer timerWithTimeInterval:0.1
                                    repeats:YES
                                      block:^(NSTimer *) {
                                        [weakSelf refresh];
                                      }];
    _clock.tolerance = 0.02;
    [[NSRunLoop mainRunLoop] addTimer:_clock forMode:NSRunLoopCommonModes];
    [self refresh];
    return self;
}
- (void)dealloc {
    [_clock invalidate];
}
- (void)refresh {
    if (!_unit)
        return;
    pilot::DisplayPacket frame{};
    UInt32 bytes = sizeof(frame);
    const auto ok =
        AudioUnitGetProperty(_unit, pilot::progressProperty, kAudioUnitScope_Global, 0, &frame, &bytes) == noErr &&
        bytes == sizeof(frame) && frame.version == 3;
    const BOOL changed = ok && _revision != frame.revision;
    if (changed) {
        _revision = frame.revision;
        const size_t n = strnlen(frame.message, sizeof(frame.message));
        NSData *body = [[NSData alloc] initWithBase64EncodedData:[NSData dataWithBytes:frame.message length:n]
                                                         options:0];
        id parsed = body.length ? [NSJSONSerialization JSONObjectWithData:body options:0 error:nil] : nil;
        _task = [parsed isKindOfClass:NSDictionary.class] ? parsed : @{};
    }
    pilot::UserRequest request{};
    UInt32 size = sizeof(request);
    const BOOL interactive =
        ok &&
        AudioUnitGetProperty(_unit, pilot::requestProperty, kAudioUnitScope_Global, 0, &request, &size) == noErr &&
        size == sizeof(request) && request.version == 1;
    if (changed || !interactive || request.sequence != _requestSequence) {
        _requestSequence = request.sequence;
        [self presentTask:_task interactive:interactive];
    }
}
@end

@interface LPPilotEditorFactory : NSObject <AUCocoaUIBase>
@end
@implementation LPPilotEditorFactory
- (unsigned)interfaceVersion {
    return 0;
}
- (NSString *)description {
    return @"Pilot Bridge";
}
- (NSView *)uiViewForAudioUnit:(AudioUnit)au withSize:(NSSize)preferred {
    (void)preferred;
    return [[LPPilotChannelView alloc] initWithUnit:au];
}
@end
