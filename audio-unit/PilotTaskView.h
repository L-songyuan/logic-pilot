#import <AppKit/AppKit.h>

NS_ASSUME_NONNULL_BEGIN

/// One display shared by the AU editor and the non-activating task window.
/// No AU handle, audio channel, or writable audio controls belong to this view.
@interface LPPilotTaskView : NSView
@property(nonatomic, copy, nullable) BOOL (^commandHandler)(NSInteger command);
- (instancetype)init;
- (void)presentTask:(NSDictionary<NSString *, id> *)task interactive:(BOOL)interactive;
@end

NS_ASSUME_NONNULL_END
