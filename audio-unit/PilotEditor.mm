#import <Cocoa/Cocoa.h>
#import <AudioToolbox/AudioToolbox.h>
#import <AudioToolbox/AUCocoaUIView.h>
#import "PilotDisplay.hpp"
#include <algorithm>
#include <cmath>

namespace {
NSColor *tone(unsigned n) {
    return [NSColor colorWithSRGBRed:((n >> 16) & 255) / 255.0
                               green:((n >> 8) & 255) / 255.0
                                blue:(n & 255) / 255.0
                               alpha:1.0];
}
void box(NSRect rect, CGFloat radius, unsigned rgb) {
    [tone(rgb) setFill];
    [[NSBezierPath bezierPathWithRoundedRect:rect xRadius:radius yRadius:radius] fill];
}
void label(NSString *s, NSRect rect, CGFloat size, unsigned rgb, NSFontWeight weight = NSFontWeightRegular,
           bool right = false, bool digits = false) {
    NSMutableParagraphStyle *p = [NSMutableParagraphStyle new];
    p.lineBreakMode = NSLineBreakByTruncatingTail;
    p.alignment = right ? NSTextAlignmentRight : NSTextAlignmentLeft;
    NSFont *font = digits ? [NSFont monospacedDigitSystemFontOfSize:size weight:weight]
                          : [NSFont systemFontOfSize:size weight:weight];
    [s drawInRect:rect
        withAttributes:@{
            NSFontAttributeName : font,
            NSForegroundColorAttributeName : tone(rgb),
            NSParagraphStyleAttributeName : p
        }];
}
NSString *text(NSDictionary *d, NSString *key) {
    id value = d[key];
    if (![value isKindOfClass:[NSString class]])
        return @"";
    return [(NSString *)value stringByReplacingOccurrencesOfString:@"\n" withString:@" "];
}
int number(NSDictionary *d, NSString *key) {
    id v = d[key];
    return [v isKindOfClass:[NSNumber class]] ? [v intValue] : 0;
}
constexpr unsigned fg = 0xf1f2f4, sub = 0xafb4bc, blue = 0x65b9ff, green = 0x81da71, amber = 0xffc061;
const float low[] = {-60, -100, 0, 0}, high[] = {6, 100, 200, 999};
} // namespace

@interface LPPilotChannelView : NSView
- (instancetype)initWithUnit:(AudioUnit)unit;
- (void)refresh;
@end

@implementation LPPilotChannelView {
    AudioUnit _unit;
    NSSlider *_controls[4];
    NSSegmentedControl *_tabs;
    NSTimer *_clock;
    NSButton *_actions[5];
    uint32_t _requestSequence;
    NSInteger _firstTrack;
    NSString *_notice;
    NSTimeInterval _noticeUntil;
    uint32_t _revision;
    NSDictionary *_task;
    float _levels[2];
    bool _live, _bypassed, _automating;
    unsigned _mask, _audition;
    float _effective[3];
}
- (instancetype)initWithUnit:(AudioUnit)unit {
    if (!(self = [super initWithFrame:NSMakeRect(0, 0, 590, 392)]))
        return nil;
    _unit = unit;
    _task = @{};
    _revision = UINT32_MAX;
    self.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    _tabs = [NSSegmentedControl segmentedControlWithLabels:@[ @"进度", @"记录", @"分轨" ]
                                              trackingMode:NSSegmentSwitchTrackingSelectOne
                                                    target:self
                                                    action:@selector(togglePage:)];
    _tabs.frame = NSMakeRect(174, 11, 169, 24);
    _tabs.segmentStyle = NSSegmentStyleRounded;
    _tabs.controlSize = NSControlSizeSmall;
    _tabs.selectedSegment = 0;
    _tabs.accessibilityLabel = @"任务显示";
    [self addSubview:_tabs];
    NSArray *commands = @[ @"暂停", @"继续", @"接手", @"比较版本", @"请求恢复" ];
    for (int i = 0; i < 5; ++i) {
        NSButton *b = [NSButton buttonWithTitle:commands[i] target:self action:@selector(request:)];
        b.tag = i + 1;
        b.bezelStyle = NSBezelStyleRounded;
        b.frame = NSMakeRect(19 + 112*i, 339, 104, 30);
        b.controlSize = NSControlSizeRegular;
        b.toolTip = @"向当前任务发送请求。继续或恢复需要核对工程。";
        b.accessibilityLabel = commands[i];
        b.enabled = NO;
        [self addSubview:b];
        _actions[i] = b;
    }
    NSArray *keys = @[ @"Trim", @"Balance", @"Stereo Width", @"Bridge ID" ];
    for (int i = 0; i < 4; i++) {
        NSSlider *control = [NSSlider sliderWithValue:i == 2 ? 100 : 0
                                             minValue:low[i]
                                             maxValue:high[i]
                                               target:self
                                               action:@selector(adjust:)];
        control.frame = NSMakeRect(19 + 143 * i, 299, 124, 20);
        control.tag = i;
        control.controlSize = NSControlSizeSmall;
        control.continuous = YES;
        control.accessibilityLabel = keys[i];
        control.trackFillColor = tone(i == 3 ? sub : blue);
        _controls[i] = control;
        [self addSubview:control];
    }
    // Out-of-process hosts can replace the proxy's backing window without
    // reattaching the view. Bind refresh to the lifetime of this editor.
    __weak LPPilotChannelView *weakSelf = self;
    _clock = [NSTimer timerWithTimeInterval:0.10
                                    repeats:YES
                                      block:^(NSTimer *) {
                                        [weakSelf refresh];
                                      }];
    _clock.tolerance = 0.02;
    [[NSRunLoop mainRunLoop] addTimer:_clock forMode:NSRunLoopCommonModes];
    [self refresh];
    return self;
}
- (BOOL)isFlipped {
    return YES;
}
- (BOOL)isOpaque {
    return YES;
}
- (void)dealloc {
    [_clock invalidate];
}
- (void)adjust:(NSSlider *)sender {
    int i = int(sender.tag);
    if (!_unit || i < 0 || i >= 4)
        return;
    float value = sender.floatValue;
    if (i == 3)
        value = std::round(value);
    AudioUnitParameter p{_unit, UInt32(i), kAudioUnitScope_Global, 0};
    if (AudioUnitSetParameter(_unit, i, kAudioUnitScope_Global, 0, value, 0) == noErr) {
        AUParameterListenerNotify(nullptr, nullptr, &p);
    }
    [self refresh];
}
- (void)request:(NSButton *)sender {
    if (!_unit || !sender.enabled || sender.tag < 1 || sender.tag > 5)
        return;
    pilot::UserRequest msg{1, _revision, uint32_t(sender.tag), _requestSequence};
    OSStatus result = AudioUnitSetProperty(_unit, pilot::requestProperty, kAudioUnitScope_Global, 0,
                                           &msg, sizeof(msg));
    _notice = result == noErr ? [NSString stringWithFormat:@"已请求%@，等待任务核对", sender.title] : @"请求未送达，请检查任务连接";
    _noticeUntil = NSDate.timeIntervalSinceReferenceDate + 4;
    [self refresh];
}
- (void)refresh {
    if (!_unit)
        return;
    pilot::DisplayPacket frame{};
    UInt32 bytes = sizeof(frame);
    const auto ok = AudioUnitGetProperty(_unit, pilot::progressProperty, kAudioUnitScope_Global, 0, &frame,
                                         &bytes) == noErr &&
                    bytes == sizeof(frame) && frame.version == 3;
    if (ok && _revision != frame.revision) {
        _revision = frame.revision;
        const size_t n = strnlen(frame.message, sizeof(frame.message));
        NSData *body = [[NSData alloc] initWithBase64EncodedData:[NSData dataWithBytes:frame.message
                                                                                length:n]
                                                         options:0];
        id parsed = body.length ? [NSJSONSerialization JSONObjectWithData:body options:0 error:nil] : nil;
        _task = [parsed isKindOfClass:[NSDictionary class]] ? parsed : @{};
    }
    pilot::UserRequest request{};
    UInt32 size=sizeof(request);
    bool accepts=ok && text(_task,@"id").length && !number(_task,@"finished") &&
        AudioUnitGetProperty(_unit,pilot::requestProperty,kAudioUnitScope_Global,0,&request,&size)==noErr &&
        size==sizeof(request) && request.version==1;
    _requestSequence=request.sequence;
    for (int i=0;i<5;++i) _actions[i].enabled=accepts;
    _audition = ok ? frame.audition : 0;
    _bypassed = ok && frame.bypass;
    _live = ok && frame.channels > 0 && !_bypassed;
    _automating = _live && frame.automation != 0;
    _mask = _live ? frame.automation : 0;
    for (int i = 0; i < 3; ++i)
        _effective[i] = frame.effective[i];
    _levels[0] = _live ? std::max(frame.left, _levels[0] * .74f) : 0;
    _levels[1] = _live ? std::max(frame.right, _levels[1] * .74f) : 0;
    for (int i = 0; i < 4; i++) {
        AudioUnitParameterValue v = 0;
        bool valid =
            AudioUnitGetParameter(_unit, i, kAudioUnitScope_Global, 0, &v) == noErr && std::isfinite(v);
        _controls[i].enabled = valid;
        if (valid)
            _controls[i].floatValue = v;
    }
    self.needsDisplay = YES;
}
- (void)togglePage:(NSSegmentedControl *)sender {
    (void)sender;
    self.needsDisplay = YES;
}
- (void)scrollWheel:(NSEvent *)event {
    if (_tabs.selectedSegment != 2) { [super scrollWheel:event]; return; }
    id rows=_task[@"trackStatus"];
    if (![rows isKindOfClass:NSArray.class]) return;
    NSInteger last=MAX(0,NSInteger([rows count])-4);
    _firstTrack=std::clamp<NSInteger>(_firstTrack+(event.scrollingDeltaY<0 ? 1 : -1),0,last);
    self.needsDisplay=YES;
}
- (void)drawTracks {
    id rows=_task[@"trackStatus"];
    if (![rows isKindOfClass:NSArray.class]||![rows count]) {
        label(@"暂无分轨进度",NSMakeRect(35,104,420,24),15,sub,NSFontWeightMedium);
        return;
    }
    NSInteger count=[rows count];
    _firstTrack=std::clamp<NSInteger>(_firstTrack,0,MAX(0,count-4));
    for (NSInteger i=0;i<4 && _firstTrack+i<count;++i) {
        NSDictionary *track=rows[_firstTrack+i];
        if (![track isKindOfClass:NSDictionary.class]) continue;
        int y=70+24*int(i);
        if(i)box(NSMakeRect(34,y-3,520,1),0,0x30353a);
        label([NSString stringWithFormat:@"%02d",int(_firstTrack+i+1)],NSMakeRect(35,y,29,18),11,blue,NSFontWeightMedium,false,true);
        label(text(track,@"name"),NSMakeRect(64,y,164,19),12,fg,NSFontWeightMedium);
        label(text(track,@"note"),NSMakeRect(232,y,309,19),12,sub);
    }
    if(count>4){
        box(NSMakeRect(560,70,3,92),1.5,0x31363d);
        box(NSMakeRect(560,70+92.*_firstTrack/count,3,368./count),1.5,sub);
    }
}
- (void)drawActivity {
    id raw = _task[@"recent"];
    NSArray *events = [raw isKindOfClass:NSArray.class] ? raw : @[];
    if (!events.count) {
        label(@"暂无操作记录", NSMakeRect(35, 92, 415, 24), 15, fg, NSFontWeightMedium);
        label(@"绑定任务后，这里显示最近的操作和核对结果。", NSMakeRect(35, 119, 503, 20), 12, sub);
        return;
    }
    NSISO8601DateFormatter *iso = [NSISO8601DateFormatter new];
    iso.formatOptions = NSISO8601DateFormatWithInternetDateTime | NSISO8601DateFormatWithFractionalSeconds;
    NSDateFormatter *fmt = [NSDateFormatter new];
    fmt.dateFormat = @"HH:mm:ss";
    for (NSUInteger i = 0; i < std::min<NSUInteger>(events.count, 4); ++i) {
        NSDictionary *item = events[events.count - i - 1];
        if (![item isKindOfClass:NSDictionary.class])
            continue;
        NSString *status = text(item, @"result");
        bool verified = [status isEqualToString:@"verified"],
             observed = [status isEqualToString:@"observed"];
        bool milestone = [status isEqualToString:@"milestone"],
             refused = [status isEqualToString:@"refused"];
        const unsigned color = verified ? green : observed ? blue : milestone ? 0xb8c6d9 : amber;
        NSString *name = verified    ? @"已核对"
                         : observed  ? @"已读取"
                         : milestone ? @"进度"
                         : refused   ? @"未执行"
                                     : @"待复查";
        NSDate *time = [iso dateFromString:text(item, @"at")];
        const int y = 70 + 24 * int(i);
        if (i)
            box(NSMakeRect(34, y - 3, 520, 1), 0, 0x30353a);
        box(NSMakeRect(35, y + 5, 6, 6), 3, color);
        label(name, NSMakeRect(50, y, 55, 18), 11, color, NSFontWeightMedium);
        label(text(item, @"action"), NSMakeRect(114, y, 350, 19), 12, fg, NSFontWeightMedium);
        if (time)
            label([fmt stringFromDate:time], NSMakeRect(465, y, 88, 18), 11, sub, NSFontWeightRegular, true,
                  true);
    }
}
- (void)drawRect:(NSRect)dirty {
    (void)dirty;
    box(self.bounds, 0, 0x202228);
    box(NSMakeRect(0, 0, 590, 46), 0, 0x35373d);
    box(NSMakeRect(0, 45, 590, 1), 0, 0x111318);
    const bool has = text(_task, @"id").length;
    const bool paused = text(_task, @"paused").length;
    const bool done = number(_task, @"finished");
    const bool working = text(_task, @"running").length;
    const unsigned accent = paused ? amber : done ? green : blue;
    const int total = std::clamp(number(_task, @"total"), 1, 999),
              count = std::clamp(number(_task, @"done"), 0, total);
    for (int i = 0; i < 5; i++) {
        int h[] = {7, 14, 21, 13, 6};
        box(NSMakeRect(21 + 5 * i, 23 - h[i] / 2., 3, h[i]), 1.5, green);
    }
    label(@"Pilot Bridge", NSMakeRect(58, 12, 182, 26), 17, fg, NSFontWeightSemibold);
    if (!_audition) label([NSString stringWithFormat:@"ID   %03d", int(std::round(_controls[3].floatValue))],
          NSMakeRect(358, 15, 62, 19), 12, sub, NSFontWeightMedium, false, true);
    if (_audition) {
        box(NSMakeRect(362, 11, 111, 24), 12, 0x492d2d);
        box(NSMakeRect(373, 20, 6, 6), 3, 0xff8880);
        label([NSString stringWithFormat:@"试听取样  %u%%", _audition - 1], NSMakeRect(385, 15, 88, 19), 11,
              0xffb4af, NSFontWeightMedium, false, true);
    }
    NSString *status = !has      ? @"等待连接"
                       : paused  ? @"写入暂停"
                       : done    ? @"任务结束"
                       : working ? @"处理中"
                                 : @"已连接";
    box(NSMakeRect(483, 11, 88, 24), 12, 0x22252a);
    box(NSMakeRect(493, 20, 6, 6), 3, has ? accent : sub);
    label(status, NSMakeRect(505, 15, 61, 19), 11, has ? accent : sub, NSFontWeightMedium);
    box(NSMakeRect(18, 62, 554, 108), 7, 0x121519);
    box(NSMakeRect(19, 63, 552, 106), 6, 0x191e24);
    box(NSMakeRect(18,331,554,1),0,0x111318);
    NSString *hint = !has ? @"在 Codex 中绑定这个 Bridge ID 以接收任务" :
      done ? @"本次任务已结束" : @"在下一步操作前响应，恢复前需核对工程";
    if (_noticeUntil>NSDate.timeIntervalSinceReferenceDate) hint=_notice;
    label(hint,NSMakeRect(20,369,549,16),11,sub);
    if (_tabs.selectedSegment == 2) {
        [self drawTracks];
    } else if (_tabs.selectedSegment == 1) {
        [self drawActivity];
    } else {
        label(has ? text(_task, @"title") : @"制作进度", NSMakeRect(34, 75, 400, 26), 18, fg,
              NSFontWeightSemibold);
        label(has ? [NSString stringWithFormat:@"%d  /  %d", count, total] : @"—",
              NSMakeRect(431, 75, 122, 24), 17, accent, NSFontWeightMedium, true, true);
        box(NSMakeRect(35, 107, 518, 7), 3, 0x090d11);
        if (count)
            box(NSMakeRect(35, 107, 518. * count / total, 7), 3, accent);
        NSString *msg = working ? text(_task, @"running") : text(_task, @"note");
        if (!has)
            msg = @"在 Logic Pilot 中选择此实例，连接进度显示。";
        else if (paused)
            msg = @"已暂停写入，请先核对工程状态。";
        else if (!msg.length)
            msg = done ? @"本次任务已结束。" : @"等待下一步";
        label(msg, NSMakeRect(35, 124, 510, 20), 13, fg, NSFontWeightMedium);
        NSDictionary *states = @{
            @"package" : @"已生成工程副本 · 待载入",
            @"captured" : @"已核对 Logic 输出来源",
            @"staged" : @"分轨已就绪 · 待导入",
            @"visible" : @"已核对工程中的轨道和片段",
            @"offline" : @"离线制作 · 未导入工程",
            @"pending" : @"等待核对工程"
        };
        NSString *state = has ? (states[text(_task, @"evidence")] ?: @"") : @"未绑定任务";
        if (text(_task,@"listeningNote").length) state=text(_task,@"listeningNote");
        if (text(_task,@"versionLabel").length) state=[NSString stringWithFormat:@"%@  ·  %@", text(_task,@"versionLabel"),state];
        label(state, NSMakeRect(35, 144, 390, 17), 11, sub);
        NSDate *date = nil;
        if (has) {
            NSISO8601DateFormatter *f = [NSISO8601DateFormatter new];
            f.formatOptions =
                NSISO8601DateFormatWithInternetDateTime | NSISO8601DateFormatWithFractionalSeconds;
            date = [f dateFromString:text(_task, @"updated")];
        }
        if (date) {
            NSDateFormatter *fmt = [NSDateFormatter new];
            fmt.dateFormat = @"HH:mm:ss";
            label([fmt stringFromDate:date], NSMakeRect(437, 144, 116, 17), 11, sub, NSFontWeightRegular,
                  true, true);
        }
    }
    label(@"输出电平", NSMakeRect(21, 186, 86, 19), 12, fg, NSFontWeightMedium);
    label(_bypassed     ? @"旁通"
          : _automating ? @"自动化中"
          : _live       ? @"渲染中"
                        : @"无新音频块",
          NSMakeRect(21, 207, 89, 16), 11, sub);
    for (int i = 0; i < 2; ++i) {
        int y = 184 + i * 21;
        label(i ? @"R" : @"L", NSMakeRect(105, y + 1, 14, 17), 11, sub);
        const float db = _levels[i] > 0 ? 20.f * std::log10(_levels[i]) : -120;
        for (int j = 0; j < 53; j++) {
            const auto lit = _live && db >= -60. + (j + 1) * 60. / 53.;
            box(NSMakeRect(123 + 7 * j, y + 3, 5, 11), 1,
                lit ? (j > 50   ? 0xff776a
                       : j > 45 ? amber
                                : green)
                    : 0x363a41);
        }
        label(_live && db > -90 ? [NSString stringWithFormat:@"%.1f dB", db] : @"—",
              NSMakeRect(500, y, 69, 19), 11, sub, NSFontWeightRegular, true, true);
    }
    box(NSMakeRect(18, 237, 554, 1), 0, 0x101114);
    box(NSMakeRect(18, 238, 554, 1), 0, 0x3a3d42);
    NSArray *titles = @[ @"增益", @"平衡", @"立体声宽度", @"Bridge ID" ];
    for (int i = 0; i < 4; i++) {
        int x = 21 + i * 143;
        label(titles[i], NSMakeRect(x, 252, 126, 21), 12, sub, NSFontWeightMedium);
        const bool follows = i < 3 && (_mask & (1U << i));
        float v = follows ? _effective[i] : _controls[i].floatValue;
        if (follows)
            box(NSMakeRect(x + 110, 256, 7, 7), 3.5, amber);
        NSString *s = i == 0   ? [NSString stringWithFormat:@"%+.1f dB", v]
                      : i == 3 ? [NSString stringWithFormat:@"%03d", int(std::round(v))]
                               : [NSString stringWithFormat:@"%.0f %%", v];
        label(s, NSMakeRect(x, 273, 126, 21), 15, follows ? amber : (i == 3 ? fg : blue),
              NSFontWeightMedium, false, true);
        if (i < 3)
            box(NSMakeRect(x + 130, 255, 1, 63), 0, 0x404148);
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
