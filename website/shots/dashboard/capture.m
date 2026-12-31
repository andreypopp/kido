// Inserted into KidoDev in the guest: the app takes a picture of its own window, which needs no
// Screen Recording permission. $SHOT_DIR/req holds the output path, or "click SELECTOR": a mouse
// click on that element of a page.
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <ImageIO/ImageIO.h>
#import <dlfcn.h>
typedef CGImageRef (*Create)(CGRect, uint32_t, uint32_t, uint32_t);
static void webviews(NSView *v, NSMutableArray *a) { if ([v isKindOfClass:WKWebView.class]) [a addObject:v]; for (NSView *s in v.subviews) webviews(s, a); }
static void answer(NSString *dir, NSString *text) { [text writeToFile:[dir stringByAppendingPathComponent:@"done"] atomically:YES encoding:NSUTF8StringEncoding error:nil]; }
static void take(NSString *dir, NSString *out) {
  NSWindow *w = nil;
  for (NSWindow *x in NSApp.windows) if (x.isVisible && x.frame.size.width >= 1000) w = x;
  if (!w) return answer(dir, @"no window");
  NSMutableArray *views = [NSMutableArray new]; webviews(w.contentView, views);
  for (WKWebView *v in views) [v evaluateJavaScript:@"document.activeElement&&document.activeElement.blur()" completionHandler:nil];
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_main_queue(), ^{
    Create create = (Create)dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
    // On-screen including window = 8, best resolution = 8: as screencapture -l, with the shadow.
    CGImageRef image = create ? create(CGRectNull, 8, (uint32_t)w.windowNumber, 8) : NULL;
    if (!image) return answer(dir, @"no image");
    CGImageDestinationRef d = CGImageDestinationCreateWithURL((__bridge CFURLRef)[NSURL fileURLWithPath:out], CFSTR("public.png"), 1, NULL);
    CGImageDestinationAddImage(d, image, (__bridge CFDictionaryRef)@{(id)kCGImagePropertyDPIWidth: @144, (id)kCGImagePropertyDPIHeight: @144});
    BOOL ok = CGImageDestinationFinalize(d);
    answer(dir, [NSString stringWithFormat:@"%d %zux%zu key=%d active=%d scale=%g frame=%@ views=%lu space=%@", ok, CGImageGetWidth(image), CGImageGetHeight(image), w.isKeyWindow, NSApp.isActive, w.backingScaleFactor, NSStringFromRect(w.frame), views.count, CGColorSpaceCopyName(CGImageGetColorSpace(image))]);
  });
}
static void click(NSString *dir, NSString *selector) {
  NSMutableArray *views = [NSMutableArray new];
  for (NSWindow *x in NSApp.windows) if (x.isVisible) webviews(x.contentView, views);
  NSString *js = @"const n=document.querySelector(selector);if(!n)return null;const b=n.getBoundingClientRect();return [b.x+b.width/2,b.y+b.height/2]";
  for (WKWebView *v in views) [v callAsyncJavaScript:js arguments:@{@"selector": selector} inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:^(id at, NSError *e) {
    if (![at isKindOfClass:NSArray.class]) return;
    double y = [at[1] doubleValue];
    NSPoint p = [v convertPoint:NSMakePoint([at[0] doubleValue], v.isFlipped ? y : v.bounds.size.height - y) toView:nil];
    for (NSNumber *type in @[@(NSEventTypeLeftMouseDown), @(NSEventTypeLeftMouseUp)])
      [v.window sendEvent:[NSEvent mouseEventWithType:type.unsignedIntegerValue location:p modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime windowNumber:v.window.windowNumber context:nil eventNumber:0 clickCount:1 pressure:1]];
    answer(dir, [NSString stringWithFormat:@"clicked %@", NSStringFromPoint(p)]);
  }];
}
__attribute__((constructor)) static void start(void) {
  const char *d = getenv("SHOT_DIR");
  if (!d) return;
  NSString *dir = @(d), *req = [dir stringByAppendingPathComponent:@"req"];
  [NSNotificationCenter.defaultCenter addObserverForName:NSApplicationWillFinishLaunchingNotification object:nil queue:nil usingBlock:^(NSNotification *n) {
    NSApp.appearance = [NSAppearance appearanceNamed:!strcmp(getenv("SHOT_LOOK"), "dark") ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua];
    [NSTimer scheduledTimerWithTimeInterval:0.2 repeats:YES block:^(NSTimer *t) {
      NSString *out = [NSString stringWithContentsOfFile:req encoding:NSUTF8StringEncoding error:nil];
      if (!out) return;
      [NSFileManager.defaultManager removeItemAtPath:req error:nil];
      if ([out hasPrefix:@"click "]) click(dir, [out substringFromIndex:6]); else take(dir, out);
    }];
  }];
}
