// Build and run from the desktop root as described in docs/native-canvas.md.
// This hidden WKWebView replaces the app shell for the duration of this test.
#import "../src-tauri/src/native_canvas/host.m"
#include <assert.h>

static uint64_t acknowledged, expected = 3;
static uint64_t failedRevision;
static int fault;
static bool probeContentClip;
static unsigned cacheHits;
void ac_sample(int kind, double elapsed) { (void)kind; (void)elapsed; }
void ac_presented(uint64_t revision) {
    assert(revision == expected); // Never show a stale revision after a suspension.
    acknowledged = revision;
}
void ac_failed(uint64_t revision) {
    assert(!failedRevision);
    failedRevision = revision;
}
int32_t ac_paint(double w, double h, double scale) {
    assert(w == 890 && h == 676 && scale > 0);
    if (probeContentClip) {
        // Draw the same oversized block twice, as in two split panes.
        // Both the fresh and cached mesh must respect their own scissor.
        for (int i = 0; i < 2; i++) {
            double y = 32.5 + 56 * i;
            ac_clip((Box){20, y, 48, 16});
            Box cell = {12, y - 8, 8, 16};
            if (ac_start_grid(100000, cell)) {
                Glyph row[8];
                for (int x = 0; x < 8; x++) row[x] = (Glyph){'a', GlyphDefaultFG, 0x112233, 0};
                for (int j = 0; j < 2; j++) ac_row((Box){0,j,1,1}, row, 8, 0xffffff, 0);
                ac_end_grid(100000, cell);
            }
        }
        return true;
    }
    if (fault == 2) return -1;
    if (fault == 4) {
        if (@available(macOS 14.0,*)) {
            for (unsigned c = 0x4e00; c < 0x5100; c++) assert(glyphSlot(host, c, 0, nil));
            assert(glyphSlot(host, 0, 1, @"e\u0301"));
        }
        return true;
    }
    if (fault == 3) {
        Glyph row[120];
        for (size_t i = 0; i < 120; i++) row[i] = (Glyph){32, GlyphDefaultFG, 0x0d1015, 0};
        row[3].style = GlyphUnderline | GlyphStrikeout;
        row[5] = (Glyph){'a', 0xdde2eb, 0x0d1015, GlyphItalic};
        row[6] = (Glyph){'x', GlyphDefaultFG, 0x0d1015, GlyphDimText};
        ac_row((Box){0,0,7,18}, row, 120, 0xdddddd, 0x131519);
        // A run of 120 identical backgrounds consumes one quad. Explicit
        // colours that used to collide with the theme markers survive.
        if (@available(macOS 14.0,*)) {
            assert(host->used == 5);
            assert(host->quads[0].rect.z == 840 && host->quads[0].rgb == 0x0d1015);
            assert(host->quads[1].rgb == 0xdddddd && host->quads[2].rgb == 0xdddddd);
            assert(host->quads[3].image == 3 && host->quads[3].rgb == 0xdde2eb);
            assert(host->quads[4].rgb == 0x757679);
        }
        return true;
    }
    if (fault == 1) {
        Box cell = {0,0,8,16};
        assert(ac_start_grid(123456, cell));
        Glyph value = {0x4e00, GlyphDefaultFG, GlyphDefaultBG, 2};
        ac_row((Box){0,0,1,1}, &value, 1, 0xdde2eb, 0x0d1015);
        const uint8_t accent[] = {'e', 0xcc, 0x81};
        Glyph marked = {'e', GlyphDefaultFG, GlyphDefaultBG, 8};
        ac_cluster((Box){2,0,1,1}, &marked, accent, sizeof(accent), 0xdde2eb, 0x0d1015);
        ac_end_grid(123456, cell);
        return true;
    }
    ac_box((Box){0, 0, w, h}, 0x0d1015, 0);
    if (expected < 4) return true;
    static bool simulateColdGrid = true;
    if (simulateColdGrid) {
        simulateColdGrid = false;
        return false;
    }
    unsigned session = (expected - 4) % 48;
    assert(!ac_image((Box){0,0,100,100}, 100, (Box){0,0,20,20}));
    for (unsigned block = 0; block < 7; block++) {
        Box cell = {0, 96 * block, 8, 16};
        uint64_t token = 1 + session * 7 + block;
        if (!ac_start_grid(token, cell)) {
            cacheHits++;
            continue;
        }
        Glyph row[110];
        for (unsigned i = 0; i < 110; i++) {
            row[i] = (Glyph){'a' + (i + session + block) % 26, GlyphDefaultFG, GlyphDefaultBG, 0};
        }
        for (unsigned j = 0; j < 6; j++) {
            ac_row((Box){0,j,1,1}, row, 110, 0xdde2eb, 0x0d1015);
        }
        ac_end_grid(token, cell);
    }
    return true;
}

static void testContentClip(id<MTLTexture> output) API_AVAILABLE(macos(14.0)) {
    probeContentClip = true;
    id<MTLCommandBuffer> render = [host render:output drawable:nil];
    probeContentClip = false;
    assert(render && output.width == 1780 && output.height == 1352);
    const unsigned w = 192, h = 240;
    id<MTLBuffer> data = [host.metal.device newBufferWithLength:w*h*4 options:MTLResourceStorageModeShared];
    id<MTLCommandBuffer> read = [host.queue commandBuffer];
    id<MTLBlitCommandEncoder> blit = [read blitCommandEncoder];
    [blit copyFromTexture:output sourceSlice:0 sourceLevel:0 sourceOrigin:MTLOriginMake(0,0,0)
        sourceSize:MTLSizeMake(w,h,1) toBuffer:data destinationOffset:0 destinationBytesPerRow:w*4
        destinationBytesPerImage:w*h*4];
    [blit endEncoding];
    [read commit];
    [read waitUntilCompleted];
    assert(render.status == MTLCommandBufferStatusCompleted && read.status == MTLCommandBufferStatusCompleted);
    const uint8_t *pixels = data.contents;
    for (unsigned y = 0; y < h; ++y) {
        bool row = (y >= 65 && y < 97) || (y >= 177 && y < 209);
        for (unsigned x = 0; x < w; ++x) {
            bool inside = row && x >= 40 && x < 136;
            assert(pixels[(y*w+x)*4+3] == (inside ? 255 : 0));
        }
    }
}

static void uploadComplete(void *context, bool ok) {
    assert(ok);
    dispatch_semaphore_signal((__bridge dispatch_semaphore_t)context);
}

static id<CAMetalDrawable> testDrawable(void) API_AVAILABLE(macos(14.0)) {
    CAMetalLayer *layer = [CAMetalLayer layer];
    layer.device = host.metal.device;
    layer.drawableSize = CGSizeMake(890,676);
    return [layer nextDrawable];
}

static void waitForRaster(CanvasHost *v) API_AVAILABLE(macos(14.0)) {
    NSDate *end = [NSDate dateWithTimeIntervalSinceNow:3.0];
    while (v.rasterizing && end.timeIntervalSinceNow > 0)
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.001]];
    assert(!v.rasterizing);
}

// Compare the atlas against individually rendered masks. This exercises
// multiple worker ranges, a partial first strip and a partial last strip.
static void checkMask(id key, NSUInteger slot) API_AVAILABLE(macos(14.0)) {
    assert(slot);
    uint8_t expectedMask[maskBytes], actual[maskBytes];
    assert(rasterChunk(@[key],expectedMask,(MaskLayout){0,1,glyphW},0,1));
    NSUInteger columns = host->atlasWidth/glyphW;
    [host.atlas getBytes:actual bytesPerRow:glyphW
        fromRegion:MTLRegionMake2D((slot%columns)*glyphW,(slot/columns)*glyphH,glyphW,glyphH) mipmapLevel:0];
    assert(!memcmp(expectedMask,actual,maskBytes));
}

static void testColdGlyphs(void) API_AVAILABLE(macos(14.0)) {
    checkMask(@('a'),asciiSlots[0]['a']);
    fault = 4;
    uint64_t oldAck = acknowledged;
    id<CAMetalDrawable> frame = testDrawable();
    CFTimeInterval start = CACurrentMediaTime();
    id<MTLCommandBuffer> cb = [host render:frame.texture drawable:frame];
    double submitted = (CACurrentMediaTime() - start) * 1000;
    assert(cb && host.rasterizing && host.link.paused);
    assert(![host render:frame.texture drawable:frame]);
    host.revision++; // Another project was selected during the first frame.
    host.suspended = YES;
    [host requestFrame];
    waitForRaster(host);
    [cb waitUntilCompleted];
    assert(cb.status == MTLCommandBufferStatusCompleted);
    assert(acknowledged == oldAck && host.dirty && host.link.paused);
    printf("769 new glyphs · main-thread encoding %.3f ms · through GPU %.3f ms\n",
        submitted,(CACurrentMediaTime() - start)*1000);
    for (unsigned i=0; i<768; i+=31) {
        NSNumber *key = @(0x4e00+i);
        checkMask(key,host.unicode[key].unsignedIntegerValue);
    }
    checkMask(@"be\u0301",host.unicode[@"be\u0301"].unsignedIntegerValue);
    host.suspended = NO;
    fault = 0;
}

// The remote update is generated on a worker. Release its retained buffers
// and forget the display before readback to exercise teardown in flight.
static void testStagedUploads(void) API_AVAILABLE(macos(14.0)) {
    const unsigned w = 7680, h = 2160;
    uint8_t *rgba = malloc((size_t)w * h * 4);
    assert(rgba);
    memset(rgba, 42, (size_t)w * h * 4);
    dispatch_queue_t worker = dispatch_queue_create("test.upload", DISPATCH_QUEUE_SERIAL);
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    double costs[24];
    for (unsigned i = 0; i < 25; i++) @autoreleasepool {
        dispatch_semaphore_t ready = dispatch_semaphore_create(0);
        __block void *buffer = NULL;
        dispatch_async(worker, ^{
            assert(!NSThread.isMainThread);
            buffer = ac_stage(rgba, w * 4, w, h);
            dispatch_semaphore_signal(ready);
        });
        assert(!dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)));
        CanvasUpload full = {0, 0, w, h, buffer};
        CFTimeInterval start = CACurrentMediaTime();
        assert(ac_submit(100, w, h, &full, 1, uploadComplete, (__bridge void *)done));
        ac_release_staging(buffer);
        if (i) costs[i - 1] = (CACurrentMediaTime() - start) * 1000;
        id<MTLCommandBuffer> cb = [host.queue commandBuffer];
        [cb commit];
        [cb waitUntilCompleted];
        assert(cb.status == MTLCommandBufferStatusCompleted);
        assert(!dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)));
    }
    qsort(costs, 24, sizeof(double), compareDuration);
    printf("7680x2160 VNC · main-thread submission median %.3f ms, p95 %.3f ms\n", costs[12], costs[22]);
    // Distinct colors in two sparse rectangles, including a sub-region with
    // a source stride much wider than the uploaded row.
    memset(rgba, 18, 8 * 4);
    memset(rgba + w * 4, 25, 8 * 4);
    memset(rgba + 128, 99, 4);
    CanvasUpload patches[] = {
        {2, 0, 8, 2, ac_stage(rgba, w * 4, 8, 2)},
        {w - 1, 1, 1, 1, ac_stage(rgba + 128, w * 4, 1, 1)}
    };
    assert(!ac_submit(100, w - 1, h, patches, 2, uploadComplete, (__bridge void *)done));
    assert(ac_submit(100, w, h, patches, 2, uploadComplete, (__bridge void *)done));
    for (unsigned i = 0; i < 2; i++) ac_release_staging(patches[i].buffer);
    free(rgba);
    id<MTLBuffer> out = [host.metal.device newBufferWithLength:w * 2 * 4 options:MTLResourceStorageModeShared];
    assert(!ac_image((Box){0,0,10,10}, 100, (Box){w-1,0,10,10}));
    id<MTLCommandBuffer> cb = [host.queue commandBuffer];
    id<MTLBlitCommandEncoder> blit = [cb blitCommandEncoder];
    [blit copyFromTexture:host.screens[@100] sourceSlice:0 sourceLevel:0 sourceOrigin:MTLOriginMake(0,0,0)
        sourceSize:MTLSizeMake(w,2,1) toBuffer:out destinationOffset:0 destinationBytesPerRow:w * 4
        destinationBytesPerImage:w * 2 * 4];
    [blit endEncoding];
    [cb commit];
    ac_forget(100);
    [cb waitUntilCompleted];
    assert(cb.status == MTLCommandBufferStatusCompleted);
    assert(!dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 5 * NSEC_PER_SEC)));
    assert(dispatch_semaphore_wait(done, DISPATCH_TIME_NOW));
    const uint8_t *result = out.contents;
    for (unsigned x = 0; x < w; x++) {
        assert(result[x * 4] == ((x >= 2 && x < 10) ? 18 : 42));
        assert(result[(x + w) * 4] == (x == w - 1 ? 99 : (x >= 2 && x < 10) ? 25 : 42));
    }
}

// A WKWebView can occupy the full NSWindow while the CSS page starts at
// the bottom of its title bar. Measure the real viewport in both modes.
static void testPanelInset(BOOL transparent) API_AVAILABLE(macos(14.0)) {
    NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1240, 880)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskFullSizeContentView
        backing:NSBackingStoreBuffered defer:NO];
    window.releasedWhenClosed = NO;
    window.titlebarAppearsTransparent = transparent;
    WKWebViewConfiguration *options = [WKWebViewConfiguration new];
    options.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    WKWebView *web = [[WKWebView alloc] initWithFrame:window.contentView.bounds configuration:options];
    [window.contentView addSubview:web];
    [web loadHTMLString:@"<!doctype html><body style='margin:0'><div style='position:absolute;inset:45px 20px 41px'></div>" baseURL:nil];
    const struct { CGFloat zoom, fraction; } cases[] = {
        {0.9, 0}, {1, 0}, {1.1, 0}, {1.25, 0}, {1.5, 0}, {1.25, 0.5}
    };
    for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); ++i) {
        // A Retina frame can end between whole points. WebKit rounds the
        // layout size before exposing the integer CSS viewport.
        const CGFloat zoom = cases[i].zoom, fraction = cases[i].fraction;
        web.frame = NSMakeRect(0, 0, 1240 - fraction, 880 - fraction);
        web.pageZoom = zoom;
        __block NSArray *result = nil;
        NSDate *end = [NSDate dateWithTimeIntervalSinceNow:5];
        while (!result && end.timeIntervalSinceNow > 0) {
            [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.01]];
            if (web.loading) continue;
            __block BOOL done = NO;
            [web evaluateJavaScript:@"document.querySelector('div') && [innerWidth,innerHeight,visualViewport.height,document.querySelector('div').getBoundingClientRect().height]"
                completionHandler:^(id value, NSError *error) {
                    if (!error && [value isKindOfClass:NSArray.class] && [value count] == 4 &&
                        fabs([value[0] doubleValue] * zoom - floor(NSWidth(web.bounds))) <= zoom) result = value;
                    done = YES;
                }];
            while (!done && end.timeIntervalSinceNow > 0)
                [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.005]];
        }
        assert(result.count == 4);
        CGFloat top = NSHeight(web.bounds) - [result[2] doubleValue] * zoom;
        assert(top >= -0.01 && top < 100);
        Box panel = {20, 45, 600, [result[3] doubleValue]};
        NSRect rect = webPanel(web, panel, [result[0] doubleValue], [result[1] doubleValue]);
        const CGFloat tolerance = fraction ? 1.01 : 0.1;
        assert(fabs(NSMinY(rect) - (top + 45 * zoom)) < tolerance);
        assert(fabs(NSMaxY(rect) - (NSHeight(web.bounds) - 41 * zoom)) < tolerance);
        assert(fabs(NSWidth(rect) - 600 * zoom) < 0.1);
    }
    [window close];
}

// Run the model shader checks on a private page. The release script supplies
// the Rust fixture and JS bundle. Standalone Metal checks need neither.
static void testModelRenderer(NSString *directory) API_AVAILABLE(macos(14.0)) {
    NSString *bundle = [NSString stringWithContentsOfFile:[directory stringByAppendingPathComponent:@"model-test.js"]
        encoding:NSUTF8StringEncoding error:nil];
    NSData *packet = [NSData dataWithContentsOfFile:[directory stringByAppendingPathComponent:@"normal-map.pack"]];
    assert(bundle.length && packet.length);
    WKWebViewConfiguration *options = [WKWebViewConfiguration new];
    options.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    WKWebView *web = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 600, 400) configuration:options];
    [web loadHTMLString:@"<!doctype html><body>" baseURL:[NSURL URLWithString:@"https://localhost/"]];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:20];
    while (web.loading && deadline.timeIntervalSinceNow > 0) {
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.01]];
    }
    __block BOOL done = NO;
    [web callAsyncJavaScript:[bundle stringByAppendingString:@"\nreturn await ModelTest.run(packet);"]
        arguments:@{@"packet": [packet base64EncodedStringWithOptions:0]}
        inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:^(id message, NSError *error) {
            if (error) NSLog(@"Model renderer check failed: %@", error.userInfo);
            assert(!error && [message isKindOfClass:NSString.class]);
            puts([message UTF8String]);
            done = YES;
        }];
    while (!done && deadline.timeIntervalSinceNow > 0) {
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.01]];
    }
    assert(done);
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (@available(macOS 14.0, *)) {
            NSApplication *app = NSApplication.sharedApplication;
            [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
            [app finishLaunching];
            testPanelInset(NO);
            testPanelInset(YES);
            NSWindow *parent = [[NSWindow alloc]
                initWithContentRect:NSMakeRect(0, 0, 1440, 940)
                styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
            parent.releasedWhenClosed = NO;
            WKWebView *web = [[WKWebView alloc] initWithFrame:NSMakeRect(11, 14, 1400, 900)];
            [parent.contentView addSubview:web];
            [parent makeFirstResponder:web];
            NSResponder *before = parent.firstResponder;
            NSUInteger total = app.windows.count;
            NSString *shader = [NSString stringWithContentsOfFile:@"src-tauri/src/native_canvas/canvas.metal"
                encoding:NSUTF8StringEncoding error:nil];
            assert(shader);
            dispatch_semaphore_t prepared = dispatch_semaphore_create(0);
            dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0), ^{
                assert(!NSThread.isMainThread && ac_prepare_pipeline(shader.UTF8String));
                dispatch_semaphore_signal(prepared);
            });
            assert(!dispatch_semaphore_wait(prepared,dispatch_time(DISPATCH_TIME_NOW,5*NSEC_PER_SEC)));
            Box panel = {248, 71, 890, 676};
            assert(ac_embed((__bridge void *)web, shader.UTF8String, panel, 1400, 900, false, 1));
            assert(host.window == parent && host.superview == web.superview);
            assert(!host.hidden && parent.firstResponder == before);
            assert(NSEqualRects(host.frame, NSMakeRect(259, 167, 890, 676)));
            assert([host hitTest:NSMakePoint(90, 90)] == nil && !host.acceptsFirstResponder);
            assert([parent.contentView hitTest:NSMakePoint(500, 500)] != host);
            assert(app.windows.count == total);
            CanvasHost *original = host;
            web.frame = NSMakeRect(19, 22, 1400, 900);
            assert(NSEqualRects(host.frame, NSMakeRect(267, 175, 890, 676)));
            // No DOM resize is guaranteed for this change in native size.
            web.frame = NSMakeRect(19, 22, 1400.5, 900);
            assert(!host.hidden && NSEqualRects(host.frame, NSMakeRect(267, 175, 890, 676)));
            web.frame = NSMakeRect(19, 22, 1400, 780);
            assert(host.hidden && host.link.paused);
            web.frame = NSMakeRect(11, 14, 1400, 900);
            assert(!host.hidden && NSEqualRects(host.frame, NSMakeRect(259, 167, 890, 676)));
            assert(ac_embed((__bridge void *)web, shader.UTF8String, panel, 1400, 900, true, 2));
            assert(host.hidden && host.link.paused);
            web.frame = NSMakeRect(0, 0, 1120, 720);
            assert(ac_embed((__bridge void *)web, shader.UTF8String, panel, 1400, 900, false, 3));
            assert(host == original && !host.hidden && host.metal.opacity == 0);
            assert(fabs(host.frame.size.width - 712) < 0.001);
            assert(fabs(host.frame.origin.y - 122.4) < 0.001);
            assert(app.windows.count == total && parent.firstResponder == before);
            NSDate *end = [NSDate dateWithTimeIntervalSinceNow:3.0];
            while (!acknowledged && end.timeIntervalSinceNow > 0) {
                [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.01]];
            }
            assert(acknowledged == 3 && host.metal.opacity == 1);
            // Confirm a second terminal can use the existing presentation
            // layer with no change to webview focus.
            expected = 4;
            assert(ac_embed((__bridge void *)web, shader.UTF8String, panel, 1400, 900, false, expected));
            end = [NSDate dateWithTimeIntervalSinceNow:3.0];
            while (acknowledged != expected && end.timeIntervalSinceNow > 0) {
                [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.01]];
            }
            assert(acknowledged == expected && host == original && host.metal.opacity == 1);
            assert(parent.firstResponder == before && app.windows.count == total);
            host.link.paused = YES;

            testStagedUploads();
            // An unordered window has a limited drawable pool. Exercise the
            // same encoder on an offscreen Retina target for sustained load.
            MTLTextureDescriptor *desc = [MTLTextureDescriptor
                texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                width:1780 height:1352 mipmapped:NO];
            desc.usage = MTLTextureUsageRenderTarget;
            id<MTLTexture> output = [host.metal.device newTextureWithDescriptor:desc];
            assert(output);
            double warm[48];
            for (unsigned i = 0; i < 96; i++) @autoreleasepool {
                expected = 4 + i;
                if (i == 48) cacheHits = 0;
                CFTimeInterval start = CACurrentMediaTime();
                id<MTLCommandBuffer> cb = [host render:output drawable:nil];
                [cb waitUntilCompleted];
                assert(cb && cb.status == MTLCommandBufferStatusCompleted);
                if (i >= 48) warm[i - 48] = (CACurrentMediaTime() - start) * 1000;
            }
            qsort(warm, 48, sizeof(double), compareDuration);
            printf("48 offscreen grid switches · %u reused blocks · encode to GPU completion median %.2f ms, p95 %.2f ms\n",
                cacheHits, (warm[23] + warm[24]) / 2., warm[45]);
            testContentClip(output);
            testColdGlyphs();
            fault = 3;
            id<MTLCommandBuffer> styles = [host render:output drawable:nil];
            [styles waitUntilCompleted];
            assert(styles && styles.status == MTLCommandBufferStatusCompleted);
            fault = 1;
            host.nextSlot = (atlasSize/glyphW)*(atlasSize/glyphH);
            assert(![host render:output drawable:nil]);
            assert(host.dirty && host.nextSlot == 1 && ![host.meshes objectForKey:@123456]);
            id<MTLCommandBuffer> retry = [host render:output drawable:nil];
            [retry waitUntilCompleted];
            assert(retry && retry.status == MTLCommandBufferStatusCompleted);
            assert(host.nextSlot == 3 && [host.meshes objectForKey:@123456]);
            fault = 2;
            // Stale errors without shared resources cannot hide this layout.
            assert(![host render:output drawable:nil]);
            host.revision++;
            reportRenderFailure(host,host.revision-1,output);
            [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.02]];
            assert(!failedRevision && !host.hidden);
            reportRenderFailure(host,host.revision-1,host.atlas);
            [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.02]];
            assert(failedRevision == host.revision && host.hidden && host.link.paused);
            failedRevision = 0;
            host.hidden = NO;
            assert(![host render:output drawable:nil]);
            [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:.02]];
            assert(failedRevision == host.revision && host.hidden && host.link.paused);
            ac_close();
            assert(!host && !original.superview && parent.contentView.subviews.count == 1);
            assert(web.window == parent && parent.firstResponder == before && app.windows.count == total);
            assert(ac_embed((__bridge void *)web, shader.UTF8String, panel, 1400, 900, true, expected + 2));
            assert(host != original && host.pipeline == original.pipeline && host.screens.count == 0);
            fault = 4;
            CanvasHost *closing = host;
            id<CAMetalDrawable> frame = testDrawable();
            assert([host render:frame.texture drawable:frame] && host.rasterizing);
            ac_close();
            waitForRaster(closing);
            assert(!host && !closing.superview && parent.firstResponder == before);
            [parent close];
            puts("Embedded Metal presentation, focus, coordinate conversion and teardown passed.");
            if (argc == 2) testModelRenderer([NSString stringWithUTF8String:argv[1]]);
        } else {
            puts("Metal presentation requires macOS 14. Skipped.");
        }
    }
}
