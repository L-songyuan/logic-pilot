#import "PilotTaskView.h"
#import <CoreText/CoreText.h>
#include <algorithm>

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
constexpr CGFloat margin = 19, panelWidth = 590, panelHeight = 322;

// Center the dot and the visible glyphs as one group. Font ascent and
// advance width alone leave noticeably different margins for CJK labels.
void statusBadge(NSString *title, NSRect frame, unsigned fill, unsigned ink) {
    NSDictionary *style = @{
        NSFontAttributeName : [NSFont systemFontOfSize:11 weight:NSFontWeightMedium],
        NSForegroundColorAttributeName : tone(ink)
    };
    NSAttributedString *text = [[NSAttributedString alloc] initWithString:title attributes:style];
    CTLineRef line = CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)text);
    const CGRect bounds = CTLineGetBoundsWithOptions(line, kCTLineBoundsUseGlyphPathBounds);
    const CGFloat dot = 6, space = 6;
    const CGFloat left = NSMidX(frame) - (dot + space + CGRectGetWidth(bounds)) / 2;
    box(frame, NSHeight(frame) / 2, fill);
    box(NSMakeRect(left, NSMidY(frame) - dot / 2, dot, dot), dot / 2, ink);
    CGContextRef cg = NSGraphicsContext.currentContext.CGContext;
    CGContextSaveGState(cg);
    const CGAffineTransform saved = CGContextGetTextMatrix(cg);
    CGContextTranslateCTM(cg, left + dot + space - CGRectGetMinX(bounds), NSMidY(frame) + CGRectGetMidY(bounds));
    CGContextScaleCTM(cg, 1, -1);
    CGContextSetTextMatrix(cg, CGAffineTransformIdentity);
    CGContextSetTextPosition(cg, 0, 0);
    CTLineDraw(line, cg);
    CGContextSetTextMatrix(cg, saved);
    CGContextRestoreGState(cg);
    CFRelease(line);
}
} // namespace

@interface LPTaskButton : NSButton
@end
@implementation LPTaskButton
- (BOOL)acceptsFirstMouse:(NSEvent *)event {
    (void)event;
    return YES;
}
@end

@implementation LPPilotTaskView {
    NSSegmentedControl *_tabs;
    NSButton *_actions[5];
    NSInteger _firstTrack, _firstEvent;
    NSString *_notice;
    NSTimeInterval _noticeUntil;
    NSDictionary *_task;
}
- (instancetype)init {
    if (!(self = [super initWithFrame:NSMakeRect(0, 0, panelWidth, panelHeight)]))
        return nil;
    _task = @{};
    self.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
    _tabs = [NSSegmentedControl segmentedControlWithLabels:@[ @"进度", @"记录", @"分轨" ]
                                              trackingMode:NSSegmentSwitchTrackingSelectOne
                                                    target:self
                                                    action:@selector(togglePage:)];
    _tabs.frame = NSMakeRect(211, 11, 168, 24);
    _tabs.segmentStyle = NSSegmentStyleRounded;
    _tabs.controlSize = NSControlSizeSmall;
    _tabs.selectedSegment = 0;
    _tabs.accessibilityLabel = @"任务显示";
    [self addSubview:_tabs];
    NSArray *commands = @[ @"暂停", @"继续", @"接手", @"比较版本", @"请求恢复" ];
    for (int i = 0; i < 5; ++i) {
        NSButton *b = [LPTaskButton buttonWithTitle:commands[i] target:self action:@selector(request:)];
        b.tag = i + 1;
        b.bezelStyle = NSBezelStyleRounded;
        b.frame = NSMakeRect(margin + 112 * i, 283, 104, 30);
        b.controlSize = NSControlSizeRegular;
        b.toolTip = @"向当前任务发送请求。继续或恢复需要核对工程。";
        b.accessibilityLabel = commands[i];
        b.enabled = NO;
        [self addSubview:b];
        _actions[i] = b;
    }
    return self;
}
- (BOOL)isFlipped {
    return YES;
}
- (BOOL)isOpaque {
    return YES;
}
- (void)presentTask:(NSDictionary *)task interactive:(BOOL)interactive {
    if (![text(_task, @"id") isEqualToString:text(task, @"id")]) {
        _firstTrack = 0;
        _firstEvent = 0;
        _noticeUntil = 0;
        _tabs.selectedSegment = 0;
    }
    _task = [task copy];
    for (int i = 0; i < 5; i++)
        _actions[i].enabled = interactive && text(_task, @"id").length && !number(task, @"finished");
    self.needsDisplay = YES;
}
- (void)request:(NSButton *)sender {
    if (!sender.enabled || sender.tag < 1 || sender.tag > 5 || !self.commandHandler)
        return;
    NSArray *ack = @[ @"已请求暂停", @"已请求继续", @"已请求接手", @"已请求比较", @"已请求恢复" ];
    _notice = self.commandHandler(sender.tag) ? ack[sender.tag - 1] : @"发送失败";
    _noticeUntil = NSDate.timeIntervalSinceReferenceDate + 2;
    self.needsDisplay = YES;
    __weak LPPilotTaskView *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
      weakSelf.needsDisplay = YES;
    });
}
- (void)togglePage:(NSSegmentedControl *)sender {
    (void)sender;
    _firstEvent = 0;
    _firstTrack = 0;
    self.needsDisplay = YES;
}
- (NSArray *)rows:(NSString *)key {
    id rows = _task[key];
    return [rows isKindOfClass:NSArray.class] ? rows : @[];
}
- (void)scrollWheel:(NSEvent *)event {
    if (_tabs.selectedSegment == 0) {
        [super scrollWheel:event];
        return;
    }
    const BOOL tracks = _tabs.selectedSegment == 2;
    NSInteger *top = tracks ? &_firstTrack : &_firstEvent;
    NSInteger count = [self rows:tracks ? @"trackStatus" : @"recent"].count;
    if (event.scrollingDeltaY != 0)
        *top = std::clamp<NSInteger>(*top + (event.scrollingDeltaY < 0 ? 1 : -1), 0, MAX(0, count - 7));
    self.needsDisplay = YES;
}
- (void)scrollBar:(NSInteger)top count:(NSInteger)count {
    if (count <= 7)
        return;
    box(NSMakeRect(562, 86, 3, 170), 1.5, 0x373a40);
    box(NSMakeRect(562, 86 + 170. * top / count, 3, 1190. / count), 1.5, sub);
}
- (void)drawTracks {
    NSArray *rows = [self rows:@"trackStatus"];
    NSInteger count = rows.count;
    _firstTrack = std::clamp<NSInteger>(_firstTrack, 0, MAX(0, count - 7));
    label(@"分轨状态", NSMakeRect(32, 60, 170, 21), 13, fg, NSFontWeightSemibold);
    const int omitted = number(_task, @"moreTracks");
    if (omitted > 0)
        label([NSString stringWithFormat:@"另有 %d 轨 · 见协作窗口", omitted], NSMakeRect(238, 60, 317, 21), 11,
              sub, NSFontWeightRegular, true);
    if (!count) {
        label(@"等待轨道操作", NSMakeRect(33, 99, 450, 22), 13, sub);
        return;
    }
    for (NSInteger i = 0; i < 7 && _firstTrack + i < count; ++i) {
        NSDictionary *track = rows[_firstTrack + i];
        if (![track isKindOfClass:NSDictionary.class])
            continue;
        int y = 87 + 25 * int(i);
        if (i)
            box(NSMakeRect(32, y - 4, 524, 1), 0, 0x32353a);
        int index = number(track, @"index");
        NSString *name = text(track, @"name");
        NSString *prefix = [NSString stringWithFormat:@"%d · ", index];
        if (index > 0 && [name hasPrefix:prefix])
            name = [name substringFromIndex:prefix.length];
        label([NSString stringWithFormat:@"%02d", index > 0 ? index : int(_firstTrack + i + 1)],
              NSMakeRect(33, y, 29, 18), 11, blue, NSFontWeightMedium, false, true);
        label(name, NSMakeRect(62, y, 173, 19), 12, fg, NSFontWeightMedium);
        label(text(track, @"note"), NSMakeRect(237, y, 319, 19), 12, sub);
    }
    [self scrollBar:_firstTrack count:count];
}
- (void)drawActivity:(BOOL)overview {
    NSArray *rows = [self rows:@"recent"];
    NSInteger count = rows.count;
    _firstEvent = std::clamp<NSInteger>(_firstEvent, 0, MAX(0, count - 7));
    NSInteger first = overview ? 0 : _firstEvent;
    int y0 = overview ? 195 : 87;
    label(overview ? @"最近操作" : @"操作记录", NSMakeRect(32, y0 - 27, 170, 22), 13, fg, NSFontWeightSemibold);
    if (!count) {
        label(@"暂无操作记录", NSMakeRect(33, y0, 438, 22), 13, sub);
        return;
    }
    NSISO8601DateFormatter *iso = [NSISO8601DateFormatter new];
    iso.formatOptions = NSISO8601DateFormatWithInternetDateTime | NSISO8601DateFormatWithFractionalSeconds;
    NSDateFormatter *fmt = [NSDateFormatter new];
    fmt.dateFormat = @"HH:mm:ss";
    for (NSInteger i = 0; i < (overview ? 3 : 7) && i + first < count; ++i) {
        NSDictionary *item = rows[count - i - first - 1];
        if (![item isKindOfClass:NSDictionary.class])
            continue;
        NSString *status = text(item, @"result");
        BOOL ok = [status isEqualToString:@"verified"], observed = [status isEqualToString:@"observed"],
             milestone = [status isEqualToString:@"milestone"], refused = [status isEqualToString:@"refused"];
        unsigned color = ok ? green : observed ? blue : milestone ? 0xb8c6d9 : amber;
        NSString *name = ok          ? @"已核对"
                         : observed  ? @"已读取"
                         : milestone ? @"进度"
                         : refused   ? @"未执行"
                                     : @"待复查";
        int y = y0 + 25 * int(i);
        if (i)
            box(NSMakeRect(32, y - 4, 524, 1), 0, 0x32353a);
        box(NSMakeRect(33, y + 5, 6, 6), 3, color);
        label(name, NSMakeRect(48, y, 57, 18), 11, color, NSFontWeightMedium);
        label(text(item, @"action"), NSMakeRect(109, y, 361, 19), 12, fg, NSFontWeightMedium);
        NSDate *time = [iso dateFromString:text(item, @"at")];
        if (time)
            label([fmt stringFromDate:time], NSMakeRect(475, y, 80, 18), 11, sub, NSFontWeightRegular, true, true);
    }
    if (!overview)
        [self scrollBar:first count:count];
}
- (void)drawRect:(NSRect)dirty {
    (void)dirty;
    box(self.bounds, 0, 0x202228);
    box(NSMakeRect(0, 0, 590, 46), 0, 0x35373d);
    box(NSMakeRect(0, 45, 590, 1), 0, 0x111318);
    const bool has = text(_task, @"id").length;
    const bool done = number(_task, @"finished");
    const bool paused = !done && text(_task, @"paused").length;
    const bool working = text(_task, @"running").length;
    const unsigned accent = paused ? amber : done ? green : blue;
    const int total = std::clamp(number(_task, @"total"), 1, 999);
    const int count = std::clamp(number(_task, @"done"), 0, total);
    int h[] = {7, 14, 21, 13, 6};
    for (int i = 0; i < 5; ++i)
        box(NSMakeRect(21 + 5 * i, 23 - h[i] / 2., 3, h[i]), 1.5, green);
    label(@"Logic Pilot", NSMakeRect(58, 12, 142, 26), 17, fg, NSFontWeightSemibold);
    NSString *status = !has      ? @"等待连接"
                       : paused  ? @"写入暂停"
                       : done    ? @"任务结束"
                       : working ? @"处理中"
                                 : @"已连接";
    const BOOL feedback = has && !done && _noticeUntil > NSDate.timeIntervalSinceReferenceDate;
    const CGFloat width = feedback ? 92 : 80;
    statusBadge(feedback ? _notice : status, NSMakeRect(panelWidth - margin - width, 11, width, 24), 0x22252a,
                feedback && [_notice isEqualToString:@"发送失败"] ? amber
                : has                                             ? accent
                                                                  : sub);
    box(NSMakeRect(18, 273, 554, 1), 0, 0x111318);
    if (_tabs.selectedSegment == 2) {
        [self drawTracks];
        return;
    }
    if (_tabs.selectedSegment == 1) {
        [self drawActivity:NO];
        return;
    }
    box(NSMakeRect(18, 59, 554, 99), 7, 0x111318);
    box(NSMakeRect(19, 60, 552, 97), 6, 0x191e24);
    label(has ? text(_task, @"title") : @"制作进度", NSMakeRect(33, 69, 423, 24), 17, fg, NSFontWeightSemibold);
    NSString *amount = has ? [NSString stringWithFormat:@"%d / %d", count, total] : @"—";
    if (number(_task, @"implicit"))
        amount = [NSString stringWithFormat:@"%d 项操作", number(_task, @"operations")];
    label(amount, NSMakeRect(455, 70, 100, 22), 14, accent, NSFontWeightMedium, true, true);
    box(NSMakeRect(34, 98, 521, 6), 3, 0x090d11);
    if (count)
        box(NSMakeRect(34, 98, 521. * count / total, 6), 3, accent);
    NSString *msg = working ? text(_task, @"running") : text(_task, @"note");
    if (!has)
        msg = @"等待 Codex 任务";
    else if (paused)
        msg = @"已暂停写入，请先核对工程状态。";
    else if (!msg.length)
        msg = done ? @"本次任务已结束。" : @"等待下一步";
    label(msg, NSMakeRect(34, 111, 520, 21), 13, fg, NSFontWeightMedium);
    NSDictionary *states = @{
        @"package" : @"已生成工程副本 · 待载入",
        @"masterPending" : @"修改已暂存 · 主工程保持原样",
        @"masterApplied" : @"已更新磁盘上的主工程 · 待载入",
        @"masterReloaded" : @"已重新载入主工程 · 待试听",
        @"captured" : @"已核对 Logic 输出来源",
        @"staged" : @"分轨已就绪 · 待导入",
        @"visible" : @"已核对工程中的轨道和片段",
        @"offline" : @"离线制作 · 未导入工程",
        @"saved" : @"已保存到 Logic"
    };
    NSString *state = has ? (states[text(_task, @"evidence")] ?: @"") : @"";
    if (text(_task, @"listeningNote").length)
        state = text(_task, @"listeningNote");
    NSString *version = text(_task, @"versionLabel");
    if (version.length)
        state = state.length ? [NSString stringWithFormat:@"%@  ·  %@", version, state] : version;
    label(state, NSMakeRect(34, 133, 522, 18), 11, sub);
    [self drawActivity:YES];
}
@end
