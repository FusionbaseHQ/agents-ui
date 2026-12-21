// AppKit attachment and GPU submission only. The existing webview owns all
// layout, input and controls. All pointers from Rust are call-scoped.
#import <AppKit/AppKit.h>
#import <Metal/Metal.h>
#import <QuartzCore/QuartzCore.h>
#import <CoreText/CoreText.h>
#import <ImageIO/ImageIO.h>
#import <WebKit/WebKit.h>
#import <simd/simd.h>
#import <mach/mach.h>
#import <sys/resource.h>
#import <zlib.h>

void ac_inflate_close(void *ptr) {
    if (ptr) { inflateEnd(ptr); free(ptr); }
}
// A persistent RFB zlib stream. Return the number of bytes consumed and
// produced, and never retain either of the caller's slices between calls.
bool ac_inflate_chunk(void **ptr,const uint8_t *src,uint32_t *n,uint8_t *dst,uint32_t *len) {
    z_stream *stream=*ptr;
    if (!stream) {
        stream=calloc(1,sizeof(z_stream));
        if(!stream)return false;
        if(inflateInit(stream)!=Z_OK){free(stream);return false;}
        *ptr=stream;
    }
    stream->next_in=(Bytef *)src;
    stream->avail_in=*n;
    stream->next_out=dst;
    stream->avail_out=*len;
    int status=inflate(stream,Z_SYNC_FLUSH);
    stream->next_in=NULL;
    stream->next_out=NULL;
    bool ok=status==Z_OK || status==Z_STREAM_END || (status==Z_BUF_ERROR && !*n);
    *n-=stream->avail_in;
    *len-=stream->avail_out;
    return ok;
}

extern void ac_sample(int kind, double elapsed);
void ac_process(uint64_t *resident, double *cpu) {
    mach_task_basic_info_data_t info = {0};
    mach_msg_type_number_t count = MACH_TASK_BASIC_INFO_COUNT;
    if(task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t)&info, &count) == KERN_SUCCESS)
        *resident = info.resident_size;
    struct rusage usage;
    if(!getrusage(RUSAGE_SELF,&usage))
        *cpu = usage.ru_utime.tv_sec + usage.ru_stime.tv_sec +
            (usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) / 1000000.;
}

typedef struct { double x, y, width, height; } Box;
typedef struct { uint32_t code, fg, bg, style; } Glyph;
// Shared with native_canvas/terminal.rs. Theme markers sit above RGB24.
enum { GlyphDefaultFG=1<<24, GlyphDefaultBG=2<<24, GlyphUnderline=4, GlyphClusterMark=8, GlyphStrikeout=16, GlyphDimText=32, GlyphItalic=64 };
static inline uint32_t cellColor(uint32_t color, uint32_t fg, uint32_t bg) {
    return color==GlyphDefaultFG ? fg : (color==GlyphDefaultBG ? bg : color);
}
static inline uint32_t foreground(Glyph cell, uint32_t fg, uint32_t bg) {
    uint32_t color=cellColor(cell.fg,fg,bg);
    if(!(cell.style&GlyphDimText)) return color;
    uint32_t paper=cellColor(cell.bg,fg,bg);
    return (color & paper) + (((color ^ paper) & 0xfefefe) >> 1);
}
typedef struct { vector_float4 rect, uv; uint32_t rgb; float radius; uint32_t image, pad; } Quad;
_Static_assert(sizeof(Quad)==48, "Metal quad layout");
extern void ac_presented(uint64_t revision);
extern void ac_failed(uint64_t revision);
extern int32_t ac_paint(double w, double h, double scale);
// Worker-thread decode. Reject mismatched dimensions before allocating the
// decoded image. The caller owns a checked width * height * 4 output buffer.
bool ac_jpeg(const uint8_t *p,size_t n,uint32_t w,uint32_t h,uint8_t *rgba) {
    @autoreleasepool {
        NSData *bytes=[NSData dataWithBytesNoCopy:(void *)p length:n freeWhenDone:NO];
        CGImageSourceRef src=CGImageSourceCreateWithData((__bridge CFDataRef)bytes,NULL);
        if(!src)return false;
        CFStringRef type=CGImageSourceGetType(src);
        if(!type || !CFEqual(type,CFSTR("public.jpeg")) || CGImageSourceGetCount(src)!=1){
            CFRelease(src);return false;
        }
        NSDictionary *info=CFBridgingRelease(CGImageSourceCopyPropertiesAtIndex(src,0,NULL));
        if([info[(__bridge NSString *)kCGImagePropertyPixelWidth] unsignedLongLongValue]!=w ||
           [info[(__bridge NSString *)kCGImagePropertyPixelHeight] unsignedLongLongValue]!=h) {
            CFRelease(src);return false;
        }
        CGImageRef image=CGImageSourceCreateImageAtIndex(src,0,NULL);
        CFRelease(src);
        if(!image)return false;
        CGColorSpaceRef space=CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        CGContextRef context=CGBitmapContextCreate(rgba,w,h,8,w*4,space,
            (CGBitmapInfo)kCGImageAlphaPremultipliedLast|kCGBitmapByteOrder32Big);
        CGColorSpaceRelease(space);
        if(context) {
            CGContextDrawImage(context,CGRectMake(0,0,w,h),image);
            CGContextRelease(context);
        }
        CGImageRelease(image);
        return context!=NULL;
    }
}

// Retained terminal glyphs use integer grid coordinates. Changes of camera
// and window size only set the placement uniform at draw time.
@interface GridBatch : NSObject
@property(nonatomic,strong) id<MTLBuffer> mesh;
@property(nonatomic) vector_float4 placement;
@end
@implementation GridBatch
@end

API_AVAILABLE(macos(14.0))
@interface CanvasHost : NSView<CAMetalDisplayLinkDelegate> {
    @public
    // Borrowed from one of three MTLBuffers until the end of CPU encoding.
    Quad *quads;
    NSUInteger used,capacity,gridStart;
    NSUInteger atlasWidth;
    BOOL invalid, atlasFull;
}
@property(nonatomic,strong) CAMetalDisplayLink *link;
@property(nonatomic,strong) CAMetalLayer *metal;
@property(nonatomic,strong) id<MTLCommandQueue> queue;
@property(nonatomic,strong) id<MTLRenderPipelineState> pipeline;
@property(nonatomic,strong) id<MTLTexture> atlas;
@property(nonatomic,strong) NSMutableDictionary<NSNumber *,id<MTLTexture>> *screens;
@property(nonatomic,strong) NSMutableDictionary<id<NSCopying>,NSNumber *> *unicode;
@property(nonatomic,strong) NSMutableArray<id<NSCopying>> *missing;
@property(nonatomic) BOOL rasterizing;
@property(nonatomic,strong) NSMutableArray<id<MTLBuffer>> *buffers;

@property(nonatomic,strong) NSMutableArray<NSNumber *> *cuts;
@property(nonatomic,strong) NSMutableArray *batches;
@property(nonatomic,strong) NSCache<NSNumber *,id<MTLBuffer>> *meshes;
@property(nonatomic) NSUInteger nextSlot;
@property(nonatomic) NSUInteger frameIndex;
@property(nonatomic) BOOL dirty;

@property(nonatomic) dispatch_semaphore_t slots;
- (void)requestFrame;
@property(nonatomic,weak) WKWebView *owner;
@property(nonatomic) NSRect measuredBounds;
@property(nonatomic) NSRect panelInWebView;
@property(nonatomic) BOOL suspended;
@property(nonatomic) uint64_t revision;
@property(nonatomic) BOOL revealing;
@property(nonatomic) CGSize logicalSize;
@end


static CanvasHost *host API_AVAILABLE(macos(14.0));
static uint16_t asciiSlots[2][128];
enum {atlasSize=2048, glyphW=40, glyphH=44, maskBytes=glyphW*glyphH};
static void reportRenderFailure(CanvasHost *v, uint64_t revision, id<MTLTexture> failedAtlas) API_AVAILABLE(macos(14.0)) {
    // Both GPU callbacks and synchronous allocation failures end up here.
    // Never call into the Rust canvas while it is borrowed for painting.
    dispatch_async(dispatch_get_main_queue(), ^{
        if (host != v) return;
        // A failed mask upload invalidates *any* layout still using that
        // atlas, even if a different project is now displaying its glyphs.
        if (v.revision != revision && (!failedAtlas || v.atlas != failedAtlas)) return;
        v.link.paused = YES;
        v.hidden = YES;
        v.revealing = NO;
        ac_failed(v.revision);
    });
}
static void reportFailure(CanvasHost *v, uint64_t revision) API_AVAILABLE(macos(14.0)) {
    reportRenderFailure(v,revision,nil);
}
static inline void appendQuad(CanvasHost *v, Box b, uint32_t color, float r, vector_float4 uv, int kind) API_AVAILABLE(macos(14.0)) {
    if (b.width<=0 || b.height<=0) return;
    Quad q={{b.x,b.y,b.width,b.height},uv,color,r,kind,0};
    if (__builtin_expect(v->used==v->capacity,0)) {
        if (v->capacity>=1048576) { v->invalid=YES; return; }
        id<MTLBuffer> larger=[v.metal.device newBufferWithLength:2*v->capacity*sizeof(Quad) options:MTLResourceStorageModeShared];
        if(!larger || !larger.contents){ v->invalid=YES; return; }
        memcpy(larger.contents,v->quads,v->used*sizeof(Quad));
        v.buffers[v.frameIndex%3]=larger;
        v->quads=larger.contents;
        v->capacity*=2;
    }
    v->quads[v->used++]=q;
}

// Reserve immutable atlas positions during encoding. Core Text runs later
// on a worker. Keys in the batch are exactly the consecutive new slots.
static uint16_t glyphSlot(CanvasHost *v,uint32_t code,int bold,NSString *cluster) API_AVAILABLE(macos(14.0)) {
    if(!cluster && code<128 && asciiSlots[bold][code]) return asciiSlots[bold][code];
    id<NSCopying> key = cluster ? (id)[(bold ? @"b" : @"r") stringByAppendingString:cluster] : @(code | (bold<<24));
    NSNumber *old=v.unicode[key];
    if(old) return old.unsignedShortValue;
    if(v.nextSlot >= (v->atlasWidth/glyphW)*(v->atlasWidth/glyphH)) { v->atlasFull=YES; return 0; }
    uint16_t slot=v.nextSlot++;
    [v.missing addObject:key];
    if(!cluster && code<128) asciiSlots[bold][code]=slot;
    else v.unicode[key]=@(slot);
    return slot;
}

// Pack the consecutive slots into aligned strips. Only the first and last
// strip can be partial. A large first frame needs one blit per row of the
// atlas instead of thousands of individual copies.
typedef struct { NSUInteger column, columns, stride; } MaskLayout;
static void storeMask(MaskLayout layout,uint8_t *dest,NSUInteger index,const uint8_t *mask){
    NSUInteger slot=layout.column+index;
    NSUInteger row=slot/layout.columns;
    NSUInteger x=row ? slot%layout.columns : index;
    dest+=row*glyphH*layout.stride+x*glyphW;
    for(unsigned y=0;y<glyphH;y++)memcpy(dest+y*layout.stride,mask+y*glyphW,glyphW);
}

// Each worker owns a single bitmap context, independent of the lifetime
// of the view. Clusters use the complete UTF-8-derived string.
static bool rasterChunk(NSArray *keys, uint8_t *dest, MaskLayout layout,NSUInteger start,NSUInteger end) {
    uint8_t mask[maskBytes];
    CGContextRef ctx=CGBitmapContextCreate(mask,glyphW,glyphH,8,glyphW,NULL,(CGBitmapInfo)kCGImageAlphaOnly);
    if(!ctx)return false;
    CGContextSetShouldSmoothFonts(ctx,false);
    NSDictionary *attrs[2];
    for(int i=0;i<2;i++){
        NSFont *font=[NSFont monospacedSystemFontOfSize:30 weight:i?NSFontWeightSemibold:NSFontWeightRegular];
        attrs[i]=@{NSFontAttributeName:font,NSForegroundColorAttributeName:NSColor.whiteColor};
    }
    for(NSUInteger index=start;index<end;index++) @autoreleasepool {
        id key=keys[index];
        NSString *s;
        int bold;
        if([key isKindOfClass:NSNumber.class]){
            uint32_t value=[key unsignedIntValue];
            uint32_t code=value&0xffffff;
            bold=(value>>24)&1;
            s=[[NSString alloc] initWithBytes:&code length:4 encoding:NSUTF32LittleEndianStringEncoding];
        }else{
            bold=[key characterAtIndex:0]=='b';
            s=[key substringFromIndex:1];
        }
        NSAttributedString *str=[[NSAttributedString alloc] initWithString:s?:@"?" attributes:attrs[bold]];
        CTLineRef line=CTLineCreateWithAttributedString((__bridge CFAttributedStringRef)str);
        if(!line){ CGContextRelease(ctx); return false; }
        memset(mask,0,sizeof(mask));
        CGContextSetTextPosition(ctx,1,11);
        CTLineDraw(line,ctx);
        CFRelease(line);
        storeMask(layout,dest,index,mask);
    }
    CGContextRelease(ctx);
    return true;
}

static bool rasterGlyphs(NSArray *keys,uint8_t *dest,MaskLayout layout) {
    NSUInteger count=keys.count;
    // Typical updates are a handful of symbols. Large new writing systems
    // can use up to four contexts writing disjoint regions of the batch.
    NSUInteger jobs=MIN(4,count/128);
    if(jobs<2)return rasterChunk(keys,dest,layout,0,count);
    bool status[4];
    bool *result=status;
    dispatch_apply(jobs,dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^(size_t i){
        @autoreleasepool {
           result[i]=rasterChunk(keys,dest,layout,count*i/jobs,count*(i+1)/jobs);
        }
    });
    for(NSUInteger i=0;i<jobs;i++)if(!status[i])return false;
    return true;
}

// Plain shell output should not have to wait for a worker on its first
// frame. Build both ASCII weights alongside the Metal pipeline. The table
// contains font masks only, shared across hosts and atlas replacements.
enum { firstAscii=33, asciiCount=127-firstAscii };
static const uint8_t *asciiMasks(void) {
    static dispatch_once_t once;
    static uint8_t table[2*asciiCount*maskBytes];
    static bool ready;
    dispatch_once(&once, ^{
        NSMutableArray *keys=[NSMutableArray arrayWithCapacity:2*asciiCount];
        for(unsigned bold=0;bold<2;bold++)
            for(unsigned c=firstAscii;c<127;c++)[keys addObject:@(c | (bold<<24))];
        ready=rasterGlyphs(keys,table,(MaskLayout){0,1,glyphW});
    });
    return ready ? table : NULL;
}

static bool copyAscii(NSArray *keys,uint8_t *dest,MaskLayout layout) {
    if(keys.count>2*asciiCount)return false;
    const uint8_t *table=asciiMasks();
    if(!table)return false;
    NSUInteger i=0;
    for(id key in keys){
        if(![key isKindOfClass:NSNumber.class])return false;
        uint32_t v=[key unsignedIntValue],code=v&0xffffff;
        if(code<firstAscii || code>=127)return false;
        NSUInteger n=code-firstAscii+((v>>24)&1)*asciiCount;
        storeMask(layout,dest,i++,table+n*maskBytes);
    }
    return true;
}

// The copies precede this frame's reads on the same command queue. No
// CPU texture writes can race draws that are already in flight.
static id<MTLBuffer> encodeGlyphs(CanvasHost *v,id<MTLCommandBuffer> cb, MaskLayout *layout) API_AVAILABLE(macos(14.0)) {
    NSUInteger count=v.missing.count;
    NSUInteger columns=v->atlasWidth/glyphW;
    NSUInteger first=v.nextSlot-count;
    NSUInteger stride=(MIN(count,columns)*glyphW+255)&~(NSUInteger)255;
    NSUInteger rows=(first%columns+count+columns-1)/columns;
    *layout=(MaskLayout){first%columns,columns,stride};
    id<MTLBuffer> data=[v.metal.device newBufferWithLength:rows*stride*glyphH options:MTLResourceStorageModeShared];
    if(!data.contents)return nil;
    id<MTLBlitCommandEncoder> blit=[cb blitCommandEncoder];
    if(!blit)return nil;
    for(NSUInteger row=0,slot=first;row<rows;row++){
        NSUInteger n=MIN(v.nextSlot-slot,columns-slot%columns);
        [blit copyFromBuffer:data sourceOffset:row*stride*glyphH sourceBytesPerRow:stride sourceBytesPerImage:stride*glyphH
            sourceSize:MTLSizeMake(n*glyphW,glyphH,1) toTexture:v.atlas destinationSlice:0 destinationLevel:0
            destinationOrigin:MTLOriginMake((slot%columns)*glyphW,(slot/columns)*glyphH,0)];
        slot+=n;
    }
    [blit endEncoding];
    return data;
}
static inline void glyph(CanvasHost *v,Box b,uint32_t code,uint32_t fg,int style,NSString *cluster) API_AVAILABLE(macos(14.0)) {
    if(code<=32 && !cluster) return;
    uint16_t s=glyphSlot(v,code,style&1,cluster);
    if(!s)return;
    float x=(s%(v->atlasWidth/glyphW))*glyphW, y=(s/(v->atlasWidth/glyphW))*glyphH;
    float w=(style&2)?39:20;
    vector_float4 uv=(vector_float4){x+0.5f,y+0.5f,w-1,glyphH-1}/(float)v->atlasWidth;
    b.width*=((style&2)?2.0:1.0)*1.075;
    b.height*=1.14;
    b.y-=b.height*.06;
    appendQuad(v,b,fg,0,uv,(style&GlyphItalic)?3:1);
}

void ac_box(Box b,uint32_t color,float radius) {
    if (@available(macOS 14.0,*)) appendQuad(host,b,color,radius,(vector_float4){0},0);
}
void ac_clip(Box rect) {
    if (@available(macOS 14.0,*)) {
        [host.cuts addObject:@(host->used)];
        [host.batches addObject:[NSValue valueWithRect:NSMakeRect(rect.x,rect.y,rect.width,rect.height)]];
    }
}
static void addGrid(CanvasHost *v,id<MTLBuffer> mesh,Box cell) API_AVAILABLE(macos(14.0)){
    GridBatch *batch=[GridBatch new];
    batch.mesh=mesh;
    batch.placement=(vector_float4){cell.x,cell.y,cell.width,cell.height};
    [v.cuts addObject:@(v->used)];
    [v.batches addObject:batch];
}
bool ac_start_grid(uint64_t token,Box cell) {
    if(@available(macOS 14.0,*)){
        id<MTLBuffer> mesh=[host.meshes objectForKey:@(token)];
        if(mesh){addGrid(host,mesh,cell);return false;}
        host->gridStart=host->used;
        return true;
    }
    return false;
}
void ac_end_grid(uint64_t token,Box cell) {
    if(@available(macOS 14.0,*)){
        NSUInteger count=host->used-host->gridStart;
        host->used=host->gridStart;
        if(!count || host->invalid || host->atlasFull)return;
        id<MTLBuffer> mesh=[host.metal.device newBufferWithBytes:host->quads+host->used length:count*sizeof(Quad) options:MTLResourceStorageModeShared];
        if(mesh){
            [host.meshes setObject:mesh forKey:@(token) cost:mesh.length];
            addGrid(host,mesh,cell);
        } else host->invalid=YES;
    }
}
void ac_row(Box b,const Glyph *cells,size_t count,uint32_t fg,uint32_t bg) {
    if (@available(macOS 14.0,*)) {
        CanvasHost *v=host;
        const double left=b.x;
        // A coloured line or a reverse-video selection is commonly a
        // single run. Encode the background once, then decorate glyphs.
        for(size_t i=0;i<count;) {
            uint32_t color=cells[i].bg;
            if(color==GlyphDefaultBG) { i++; continue; }
            size_t start=i++;
            while(i<count && cells[i].bg==color) i++;
            appendQuad(v,(Box){left+start*b.width,b.y,(i-start)*b.width,b.height},
                cellColor(color,fg,bg),0,(vector_float4){0},0);
        }
        for(size_t i=0;i<count;i++){
            Glyph cell=cells[i];
            if(cell.code<=32 && !(cell.style & (GlyphUnderline | GlyphStrikeout)))continue;
            b.x=left+i*b.width;
            uint32_t color=foreground(cell,fg,bg);
            if(cell.style&GlyphUnderline)
                appendQuad(v,(Box){b.x,b.y+b.height*.94,b.width,b.height*.06},color,0,(vector_float4){0},0);
            if(!(cell.style&GlyphClusterMark)) glyph(v,b,cell.code,color,cell.style,nil);
            if(cell.style&GlyphStrikeout)
                appendQuad(v,(Box){b.x,b.y+b.height*.51,b.width,b.height*.06},color,0,(vector_float4){0},0);
        }
    }
}
void ac_cluster(Box b,const Glyph *cell,const uint8_t *bytes,size_t len,uint32_t fg,uint32_t bg) {
    if (@available(macOS 14.0,*)) {
        NSString *s=[[NSString alloc] initWithBytes:bytes length:len encoding:NSUTF8StringEncoding];
        if(!s){ host->invalid=YES; return; }
        glyph(host,b,cell->code,foreground(*cell,fg,bg),cell->style,s);
    }
}
bool ac_image(Box b,uint64_t key,Box src) {
    if (@available(macOS 14.0,*)) {
        id<MTLTexture> t=host.screens[@(key)];
        // The layout can arrive ahead of the first successful upload,
        // including after the server changes its desktop geometry.
        if(!t || src.x<0 || src.y<0 || src.width<=0 || src.height<=0 ||
           src.x+src.width>t.width || src.y+src.height>t.height)return false;
        [host.cuts addObject:@(host->used)];
        [host.batches addObject:t];
        appendQuad(host,b,0,0,(vector_float4){src.x/t.width,src.y/t.height,src.width/t.width,src.height/t.height},2);
        return true;
    }
    return false;
}
void ac_forget(uint64_t key){
    if (@available(macOS 14.0,*)) [host.screens removeObjectForKey:@(key)];
}
// A single device backs the presentation queue and worker-side staging.
// Staging never touches the host view, which may be torn down concurrently.
static id<MTLDevice> canvasDevice(void) {
    static id<MTLDevice> device;
    static dispatch_once_t once;
    dispatch_once(&once, ^{ device = MTLCreateSystemDefaultDevice(); });
    return device;
}

typedef struct {
    uint32_t x, y, width, height;
    void *buffer;
} CanvasUpload;

void *ac_stage(const uint8_t *bytes, size_t stride, uint32_t width, uint32_t height) {
    @autoreleasepool {
        if (!width || !height || width > 16384 || height > 16384 || !bytes) return NULL;
        NSUInteger row = (NSUInteger)width * 4;
        if (stride < row) return NULL;
        id<MTLBuffer> data = [canvasDevice() newBufferWithLength:row * height
            options:MTLResourceStorageModeShared];
        if (!data || !data.contents) return NULL;
        uint8_t *dest = data.contents;
        if (row == stride) {
            memcpy(dest, bytes, row * height);
        } else {
            for (NSUInteger i = 0; i < height; i++) memcpy(dest + i * row, bytes + i * stride, row);
        }
        return (__bridge_retained void *)data;
    }
}

void ac_release_staging(void *buffer) {
    if (buffer) CFRelease(buffer);
}

// A successful submission takes ownership of context until GPU completion.
// On rejection the caller retains it and no handler is scheduled.
bool ac_submit(uint64_t key, uint32_t w, uint32_t h, const CanvasUpload *patches, size_t count,
               void (*complete)(void *, bool), void *context) {
    if (@available(macOS 14.0,*)) {
        if (!host || !count || !patches || !w || !h || w > 16384 || h > 16384) return false;
        for (size_t i = 0; i < count; i++) {
            CanvasUpload p = patches[i];
            id<MTLBuffer> data = (__bridge id<MTLBuffer>)p.buffer;
            if (!p.width || !p.height || (uint64_t)p.x + p.width > w || (uint64_t)p.y + p.height > h ||
                data.length != (NSUInteger)p.width * p.height * 4) return false;
        }
        id<MTLTexture> t = host.screens[@(key)];
        if (!t || t.width != w || t.height != h) {
            MTLTextureDescriptor *desc = [MTLTextureDescriptor
                texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm width:w height:h mipmapped:NO];
            desc.usage = MTLTextureUsageShaderRead;
            desc.storageMode = MTLStorageModePrivate;
            t = [host.metal.device newTextureWithDescriptor:desc];
            if (!t) return false;
            host.screens[@(key)] = t;
        }
        // A single command buffer orders all patches after previous texture
        // reads. It retains each staging buffer until the GPU has finished.
        id<MTLCommandBuffer> cb = [host.queue commandBuffer];
        id<MTLBlitCommandEncoder> blit = [cb blitCommandEncoder];
        if (!blit) return false;
        for (size_t i = 0; i < count; i++) {
            CanvasUpload p = patches[i];
            id<MTLBuffer> data = (__bridge id<MTLBuffer>)p.buffer;
            [blit copyFromBuffer:data sourceOffset:0 sourceBytesPerRow:p.width * 4 sourceBytesPerImage:data.length
                sourceSize:MTLSizeMake(p.width, p.height, 1) toTexture:t destinationSlice:0 destinationLevel:0
                destinationOrigin:MTLOriginMake(p.x, p.y, 0)];
        }
        [blit endEncoding];
        CanvasHost *owner = host;
        uint64_t revision = owner.revision;
        [cb addCompletedHandler:^(id<MTLCommandBuffer> b) {
            bool ok = b.status == MTLCommandBufferStatusCompleted;
            if (!ok) reportFailure(owner,revision);
            complete(context,ok);
        }];
        [cb commit];
        [host requestFrame];
        return true;
    }
    return false;
}
void ac_wake(void){
    if (@available(macOS 14.0,*)) {
        dispatch_async(dispatch_get_main_queue(),^{ [host requestFrame]; });
    }
}
static int offscreenScale=0;
static int compareDuration(const void *a,const void *b) {
    double x=*(const double *)a,y=*(const double *)b;
    return (x>y)-(x<y);
}
@implementation CanvasHost
- (BOOL)isFlipped { return YES; }
// AppKit only presents pixels. The single webview owns hit testing, focus,
// accessibility, selection, text input and every canvas control.
- (NSView *)hitTest:(NSPoint)point { return nil; }
- (BOOL)acceptsFirstResponder { return NO; }
- (BOOL)isOpaque { return NO; }
- (void)requestFrame {
    self.dirty = YES;
    if (!self.hidden && !self.suspended && !self.rasterizing && (self.revealing || (self.window.occlusionState & NSWindowOcclusionStateVisible)))
        self.link.paused = NO;
}
- (void)visibilityChanged:(NSNotification *)notification {
    if (self.window.occlusionState & NSWindowOcclusionStateVisible) [self requestFrame];
    else self.link.paused = YES;
}
- (void)resizeLayer{
    CGFloat scale=self.window.backingScaleFactor ?: 1.;
    self.metal.contentsScale=scale;
    self.metal.drawableSize=CGSizeMake(MAX(1,round(self.bounds.size.width*scale)),MAX(1,round(self.bounds.size.height*scale)));
    [self requestFrame];
}
// AppKit can reposition the webview before WebKit delivers its resize
// event. A sibling with the default bottom-left anchor would slide over
// the toolbar. Follow origin changes, and use the live web content while
// waiting for a measurement of a different layout size.
- (void)alignWithOwner:(NSNotification *)notification {
    if (self.suspended || self != host) return;
    WKWebView *owner = self.owner;
    NSRect current = owner.bounds, measured = self.measuredBounds;
    // WebKit can keep the same layout without sending a resize when a
    // Retina frame grows by half a point. Do not wait for a new projection
    // unless the size of the layout actually changes.
    if (!owner || owner.superview != self.superview ||
        floor(NSWidth(current)) != floor(NSWidth(measured)) ||
        floor(NSHeight(current)) != floor(NSHeight(measured))) {
        self.hidden = YES;
        self.link.paused = YES;
        return;
    }
    NSRect local = NSOffsetRect(self.panelInWebView, NSMinX(current) - NSMinX(measured),
        owner.isFlipped ? NSMinY(current) - NSMinY(measured) : NSMaxY(current) - NSMaxY(measured));
    NSRect frame = [owner convertRect:local toView:self.superview];
    if (!NSEqualRects(self.frame,frame)) {
        self.frame = frame;
        [self resizeLayer];
    }
    if (self.hidden) {
        self.hidden = NO;
        [self requestFrame];
    }
}
- (void)updateRefreshRate{
    float hz=MAX(30,self.window.screen.maximumFramesPerSecond);
    self.link.preferredFrameRateRange=CAFrameRateRangeMake(30,hz,hz);
}
- (void)windowDidChangeScreen:(NSNotification *)n{ [self updateRefreshRate];[self resizeLayer]; }
- (void)viewDidChangeBackingProperties { [super viewDidChangeBackingProperties];[self resizeLayer]; }
- (void)metalDisplayLink:(CAMetalDisplayLink *)link needsUpdate:(CAMetalDisplayLinkUpdate *)update{
    if(self.hidden || self.suspended || self.rasterizing || !self.dirty || self.bounds.size.width<1){link.paused=YES;return;}
    [self render:update.drawable.texture drawable:update.drawable];
}
- (id<MTLCommandBuffer>)render:(id<MTLTexture>)texture drawable:(id<CAMetalDrawable>)drawable{
    if(self.rasterizing)return nil;
    if(dispatch_semaphore_wait(self.slots, DISPATCH_TIME_NOW))return nil;

    CFTimeInterval started=CACurrentMediaTime();
    self.dirty=NO;
    NSUInteger index=self.frameIndex%3;
    id<MTLBuffer> buffer=self.buffers[index];
    quads=buffer.contents;
    capacity=buffer.length/sizeof(Quad);
    used=0;
    [self.batches removeAllObjects];[self.cuts removeAllObjects];
    NSUInteger initialSlot=self.nextSlot;
    invalid=NO;
    atlasFull=NO;
    CGSize size=self.logicalSize;
    if(offscreenScale)size=CGSizeMake(1600,1050);
    int32_t painted=ac_paint(size.width,size.height,offscreenScale?:self.metal.contentsScale);
    if (atlasFull && !invalid) {
        // A full atlas invalidates every cached UV. Retry with a clean atlas
        // before displaying anything, growing only for a large working set.
        NSUInteger width=initialSlot==1 ? atlasWidth*2 : atlasWidth;
        id<MTLTexture> next=width>4096 ? nil : [self.metal.device newTextureWithDescriptor:
            [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatR8Unorm width:width height:width mipmapped:NO]];
        if(next) {
            [self.meshes removeAllObjects];
            self.atlas=next;
            atlasWidth=width;
            self.nextSlot=1;
            memset(asciiSlots,0,sizeof(asciiSlots));
            [self.unicode removeAllObjects];
            [self.missing removeAllObjects];
        } else invalid=YES;
    }
    if (painted<=0 || invalid || atlasFull) {
        quads=NULL;
        if(invalid || painted<0) reportFailure(self,self.revision);
        else self.dirty=YES;
        dispatch_semaphore_signal(self.slots);
        return nil;
    }
    NSUInteger count=used;
    buffer=self.buffers[index];
    quads=NULL;
    MTLRenderPassDescriptor *pass=[MTLRenderPassDescriptor renderPassDescriptor];
    pass.colorAttachments[0].texture=texture;
    pass.colorAttachments[0].loadAction=MTLLoadActionClear;
    pass.colorAttachments[0].storeAction=MTLStoreActionStore;
    pass.colorAttachments[0].clearColor=MTLClearColorMake(0,0,0,0);
    id<MTLCommandBuffer> cb=[self.queue commandBuffer];
    id<MTLBuffer> staging=nil;
    id<MTLTexture> uploading=nil;
    MaskLayout layout={0};
    if(self.missing.count){
        uploading=self.atlas;
        staging=encodeGlyphs(self,cb,&layout);
        if(!staging){reportFailure(self,self.revision);dispatch_semaphore_signal(self.slots);return nil;}
        if(copyAscii(self.missing,staging.contents,layout)){
            staging=nil; // The command buffer retains the completed blit source.
        }
    }
    id<MTLRenderCommandEncoder> enc=[cb renderCommandEncoderWithDescriptor:pass];
    if(!enc){reportFailure(self,self.revision);dispatch_semaphore_signal(self.slots);return nil;}
    [enc setRenderPipelineState:self.pipeline];
    [enc setVertexBuffer:buffer offset:0 atIndex:0];
    vector_float2 screen={size.width,size.height};
    [enc setVertexBytes:&screen length:sizeof(screen) atIndex:1];
    [enc setFragmentTexture:self.atlas atIndex:0];
    [enc setFragmentTexture:self.atlas atIndex:1];
    vector_float4 identity={0,0,1,1};
    [enc setVertexBytes:&identity length:sizeof(identity) atIndex:2];
    NSUInteger start=0;
    for(NSUInteger j=0;j<=self.cuts.count;j++){
        NSUInteger end=j<self.cuts.count?self.cuts[j].unsignedIntegerValue:count;
        if(end>start)[enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6 instanceCount:end-start baseInstance:start];
        if(j<self.cuts.count) {
            id batch=self.batches[j];
            if ([batch isKindOfClass:NSValue.class]) {
                NSRect rect = [batch rectValue];
                double sx = texture.width / size.width, sy = texture.height / size.height;
                NSUInteger x = MIN(texture.width-1, MAX(0, round(NSMinX(rect)*sx)));
                NSUInteger y = MIN(texture.height-1, MAX(0, round(NSMinY(rect)*sy)));
                NSUInteger right = MIN(texture.width, MAX(x+1, round(NSMaxX(rect)*sx)));
                NSUInteger bottom = MIN(texture.height, MAX(y+1, round(NSMaxY(rect)*sy)));
                [enc setScissorRect:(MTLScissorRect){x,y,right-x,bottom-y}];
            } else if([batch isKindOfClass:GridBatch.class]){
                GridBatch *grid=batch;
                vector_float4 place=grid.placement;
                [enc setVertexBytes:&place length:sizeof(place) atIndex:2];
                [enc setVertexBuffer:grid.mesh offset:0 atIndex:0];
                [enc drawPrimitives:MTLPrimitiveTypeTriangle vertexStart:0 vertexCount:6 instanceCount:grid.mesh.length/sizeof(Quad)];
                [enc setVertexBuffer:buffer offset:0 atIndex:0];
                [enc setVertexBytes:&identity length:sizeof(identity) atIndex:2];
            }else [enc setFragmentTexture:batch atIndex:1];
        }
        start=end;
    }
    [enc endEncoding];
    dispatch_semaphore_t slots=self.slots;
    uint64_t revision=self.revision;
    [cb addCompletedHandler:^(id<MTLCommandBuffer> b) {
        dispatch_semaphore_signal(slots);
        if(b.status==MTLCommandBufferStatusError){ reportRenderFailure(self,revision,uploading); return; }
        ac_sample(1, b.GPUEndTime-b.GPUStartTime);
    }];
    ac_sample(0,CACurrentMediaTime()-started);
    if (drawable) [drawable addPresentedHandler:^(id<MTLDrawable> frame) {
        ac_sample(2,frame.presentedTime-started);
    }];
    self.frameIndex++;
    if (drawable && self.revealing) {
        [drawable addPresentedHandler:^(id<MTLDrawable> frame) {
            (void)frame;
            dispatch_async(dispatch_get_main_queue(), ^{
                if (host != self || !self.revealing || self.revision != revision || self.suspended || self.hidden) return;
                self.revealing = NO;
                [CATransaction begin];
                [CATransaction setDisableActions:YES];
                self.metal.opacity = 1;
                [CATransaction commit];
                ac_presented(revision);
            });
        }];
    }
    if(staging && drawable){
        // Never block AppKit on a font fallback or the first use of a
        // writing system. Keep one encoded frame until its masks are ready.
        // Further changes set dirty and coalesce into the next snapshot.
        self.rasterizing=YES;
        self.link.paused=YES;
        NSArray *keys=self.missing;
        CFTimeInterval dispatched=CACurrentMediaTime();
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0), ^{
            bool ready=rasterGlyphs(keys,staging.contents,layout);
            ac_sample(3,CACurrentMediaTime()-dispatched);
            dispatch_async(dispatch_get_main_queue(), ^{
                self.rasterizing=NO;
                if(host!=self || !ready){
                    dispatch_semaphore_signal(slots);
                    if(host==self)reportFailure(self,self.revision);
                    return;
                }
                // A switch during rasterization still needs the reserved
                // atlas slots, but must never reveal the earlier layout.
                [self.missing removeAllObjects];
                if(!self.suspended && self.revision==revision)[cb presentDrawable:drawable];
                [cb commit];
                if(self.dirty)[self requestFrame];
            });
        });
    }else{
        // Offscreen diagnostics own their frame loop and have no run loop.
        if(staging){
            if(!rasterGlyphs(self.missing,staging.contents,layout)){
                reportFailure(self,revision);dispatch_semaphore_signal(slots);return nil;
            }
        }
        if(uploading)[self.missing removeAllObjects];
        if(drawable)[cb presentDrawable:drawable];
        [cb commit];
    }
    return cb;
}
@end

void ac_close(void) {
    if (@available(macOS 14.0,*)) {
        CanvasHost *v=host;
        if(!v)return;
        host=nil;
        [NSNotificationCenter.defaultCenter removeObserver:v];
        [v.link invalidate];
        v.link=nil;
        [v removeFromSuperview];
    }
}

static id<MTLRenderPipelineState> compilePipeline(id<MTLDevice> device, const char *shader) {
    NSError *error=nil;
    id<MTLLibrary> lib=[device newLibraryWithSource:[NSString stringWithUTF8String:shader] options:nil error:&error];
    if(!lib){NSLog(@"Canvas Metal library: %@",error);return nil;}
    MTLRenderPipelineDescriptor *pipeline=[MTLRenderPipelineDescriptor new];
    pipeline.vertexFunction=[lib newFunctionWithName:@"canvas_vertex"];
    pipeline.fragmentFunction=[lib newFunctionWithName:@"canvas_fragment"];
    MTLRenderPipelineColorAttachmentDescriptor *attachment=pipeline.colorAttachments[0];
    attachment.pixelFormat=MTLPixelFormatBGRA8Unorm;
    attachment.blendingEnabled=YES;
    attachment.sourceRGBBlendFactor=MTLBlendFactorOne;
    attachment.destinationRGBBlendFactor=MTLBlendFactorOneMinusSourceAlpha;
    attachment.sourceAlphaBlendFactor=MTLBlendFactorOne;
    attachment.destinationAlphaBlendFactor=MTLBlendFactorOneMinusSourceAlpha;
    id<MTLRenderPipelineState> ready=[device newRenderPipelineStateWithDescriptor:pipeline error:&error];
    if(!ready)NSLog(@"Canvas Metal pipeline: %@",error);
    return ready;
}

static id<MTLRenderPipelineState> canvasPipeline(id<MTLDevice> device, const char *shader) {
    // Rust waits for a successful preparation before attaching the first
    // host. Protect retries and standalone AppKit test callers as well.
    static id<MTLRenderPipelineState> cached;
    @synchronized(device) {
        if(!cached)cached=compilePipeline(device,shader);
        return cached;
    }
}

bool ac_prepare_pipeline(const char *shader) {
    @autoreleasepool {
        if (@available(macOS 14.0,*)) {
            id<MTLDevice> device=canvasDevice();
            if(!device || !canvasPipeline(device,shader))return false;
            asciiMasks();
            return true;
        }
        return false;
    }
}

static CanvasHost *makeHost(const char *shader) API_AVAILABLE(macos(14.0)) {
    id<MTLDevice> device=canvasDevice();
    if(!device)return nil;
    CanvasHost *v=[CanvasHost new];
    v.pipeline=canvasPipeline(device,shader);
    if(!v.pipeline)return nil;
    v.queue=[device newCommandQueue];
    v.atlas=[device newTextureWithDescriptor:[MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatR8Unorm width:atlasSize height:atlasSize mipmapped:NO]];
    if(!v.queue||!v.atlas)return nil;
    memset(asciiSlots,0,sizeof(asciiSlots));
    v.nextSlot=1;
    v->atlasWidth=atlasSize;
    v.unicode=[NSMutableDictionary dictionary];
    v.missing=[NSMutableArray array];
    v.screens=[NSMutableDictionary dictionary];
    v.slots=dispatch_semaphore_create(3);

    v.cuts=[NSMutableArray array];
    v.batches=[NSMutableArray array];
    v.meshes=[NSCache new];
    v.meshes.totalCostLimit=64*1024*1024;
    v.buffers=[NSMutableArray array];
    for(int i=0;i<3;i++){
        id<MTLBuffer> buffer=[device newBufferWithLength:1024*1024 options:MTLResourceStorageModeShared];
        if(!buffer)return nil;
        [v.buffers addObject:buffer];
    }
    v.metal=[CAMetalLayer layer];v.metal.device=device;
    v.metal.pixelFormat=MTLPixelFormatBGRA8Unorm;
    v.metal.opaque=NO;
    v.metal.framebufferOnly=YES;
    v.wantsLayer=YES;
    v.layer=v.metal;
    v.layer.masksToBounds=YES;
    return v;
}

// In a full-size content view the page can start below the title bar even
// though WKWebView.bounds includes it. A transparent title bar can have the
// same safe area but no obscured content. Check each axis against the actual
// CSS viewport before using any inset. innerWidth/Height round to CSS pixels.
// Shared by the Metal compositor and native browser child views. The
// translation and scale are in top-left AppKit points, before backing scale.
typedef struct { double left, top, sx, sy; } PageTransform;
PageTransform ac_page_transform(void *view, double width, double height) {
    WKWebView *owner = (__bridge WKWebView *)view;
    NSRect bounds = owner.bounds;
    NSEdgeInsets insets = {0};
    CGFloat zoom = 1;
    if (@available(macOS 11.0,*)) {
        insets = owner.safeAreaInsets;
        zoom = owner.pageZoom;
    }
#if __MAC_OS_X_VERSION_MAX_ALLOWED >= 260000
    if (@available(macOS 26.0,*)) insets = owner.obscuredContentInsets;
#endif
    CGFloat w = NSWidth(bounds) - insets.left - insets.right;
    CGFloat h = NSHeight(bounds) - insets.top - insets.bottom;
    CGFloat left = 0, top = 0;
    CGFloat sx = NSWidth(bounds) / width, sy = NSHeight(bounds) / height;
    // WebKit can round the unobscured content to whole points before
    // rounding innerWidth and innerHeight to whole CSS pixels.
    const CGFloat tolerance = 1 + zoom;
    if (fabs(NSWidth(bounds) - width * zoom) <= tolerance) sx = zoom;
    else if (fabs(w - width * zoom) <= tolerance) { left = insets.left; sx = zoom; }
    if (fabs(NSHeight(bounds) - height * zoom) <= tolerance) sy = zoom;
    else if (fabs(h - height * zoom) <= tolerance) { top = insets.top; sy = zoom; }
    return (PageTransform){left, top, sx, sy};
}

static NSRect webPanel(WKWebView *owner, Box box, double width, double height) API_AVAILABLE(macos(14.0)) {
    PageTransform t = ac_page_transform((__bridge void *)owner, width, height);
    NSRect bounds = owner.bounds;
    CGFloat y = t.top + box.y * t.sy;
    if (!owner.isFlipped) y = NSHeight(bounds) - y - box.height * t.sy;
    return NSMakeRect(NSMinX(bounds) + t.left + box.x * t.sx, NSMinY(bounds) + y, box.width * t.sx, box.height * t.sy);
}

// Anchor in the same superview as the main WKWebView. convertRect handles
// both flipped and bottom-left parent views. Coordinates are CSS pixels.
bool ac_embed(void *view, const char *shader, Box box, double viewportWidth, double viewportHeight, bool suspended, uint64_t revision) {
    if (@available(macOS 14.0,*)) {
        WKWebView *owner=(__bridge WKWebView *)view;
        if(!owner.window || !owner.superview || viewportWidth<=0 || viewportHeight<=0)return false;
        if(host && (host.owner != owner || host.superview != owner.superview))ac_close();
        if(!host) {
            CanvasHost *v=makeHost(shader);
            if(!v)return false;
            host=v;
            v.owner=owner;
            v.hidden=YES;
            [owner.superview addSubview:v positioned:NSWindowAbove relativeTo:owner];
            v.link=[[CAMetalDisplayLink alloc]initWithMetalLayer:v.metal];
            v.link.paused=YES;
            v.link.delegate=v;
            v.link.preferredFrameLatency=1;
            [v updateRefreshRate];
            [v.link addToRunLoop:NSRunLoop.mainRunLoop forMode:NSRunLoopCommonModes];
            NSNotificationCenter *center=NSNotificationCenter.defaultCenter;
            [center addObserver:v selector:@selector(visibilityChanged:) name:NSWindowDidChangeOcclusionStateNotification object:owner.window];
            [center addObserver:v selector:@selector(windowDidChangeScreen:) name:NSWindowDidChangeScreenNotification object:owner.window];
            [center addObserver:v selector:@selector(alignWithOwner:) name:NSViewFrameDidChangeNotification object:owner];
            [center addObserver:v selector:@selector(alignWithOwner:) name:NSViewBoundsDidChangeNotification object:owner];
        }
        host.logicalSize=CGSizeMake(box.width,box.height);
        host.suspended=suspended;
        host.revision=revision;
        host.revealing=!suspended;
        // Never stretch the last drawable into the next layout. Keep the
        // live webview visible until Metal presents this revision.
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        host.metal.opacity=0;
        [CATransaction commit];
        if(suspended) {
            host.hidden=YES;
            host.link.paused=YES;
            return true;
        }
        host.measuredBounds=owner.bounds;
        host.panelInWebView=webPanel(owner,box,viewportWidth,viewportHeight);
        [host alignWithOwner:nil];
        [host requestFrame];
        return true;
    }
    return false;
}

// This probe uses only an offscreen texture, even in a debug build.
void ac_benchmark(const char *shader) {
    @autoreleasepool {
        if (@available(macOS 14.0,*)) {
            offscreenScale=[NSProcessInfo.processInfo.arguments containsObject:@"--retina"] ? 2 : 1;
            host=makeHost(shader);
            if(!host)exit(2);
            MTLTextureDescriptor *desc=[MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm width:1600*offscreenScale height:1050*offscreenScale mipmapped:NO];
            desc.usage=MTLTextureUsageRenderTarget;
            desc.storageMode=MTLStorageModeShared;
            id<MTLTexture> output=[host.metal.device newTextureWithDescriptor:desc];
            double cpu[480],gpu[480];
            for(int i=-60;i<480;i++){
                @autoreleasepool {
                    double t=CACurrentMediaTime();
                    id<MTLCommandBuffer> cb=[host render:output drawable:nil];
                    double encoded=CACurrentMediaTime()-t;
                    [cb waitUntilCompleted];
                    if(!cb || cb.status!=MTLCommandBufferStatusCompleted){
                        NSLog(@"Offscreen render failed: %@",cb.error);exit(4);
                    }
                    if(i>=0){cpu[i]=encoded*1000.;gpu[i]=(cb.GPUEndTime-cb.GPUStartTime)*1000.;}
                }
            }
            qsort(cpu,480,sizeof(double),compareDuration);
            qsort(gpu,480,sizeof(double),compareDuration);
            // Verify the fixture outside the timed interval. A missed
            // callback or empty grid should never yield a "fast" run.
            NSUInteger stride=desc.width*4;
            NSMutableData *readback=[NSMutableData dataWithLength:stride*desc.height];
            [output getBytes:readback.mutableBytes bytesPerRow:stride
                fromRegion:MTLRegionMake2D(0,0,desc.width,desc.height) mipmapLevel:0];
            const uint8_t *pixels=readback.bytes;
            NSUInteger glyphs=0,desktop=0;
            for(NSUInteger y=48*offscreenScale;y<desc.height-26*offscreenScale;y++){
                for(NSUInteger x=214*offscreenScale;x<desc.width;x++){
                    const uint8_t *c=pixels+y*stride+x*4;
                    if(c[1]>c[2]+25 && c[1]>c[0]+25)glyphs++;
                    if(c[2]==35 && c[1]==64 && c[0]==102)desktop++;
                }
            }
            if(glyphs<100 || desktop<100){
                fprintf(stderr,"Missing terminal or desktop content (%lu, %lu)\n",(unsigned long)glyphs,(unsigned long)desktop);
                exit(5);
            }
            fprintf(stderr,"480 offscreen frames (%ld x %ld), p95 CPU %.2f ms, GPU %.2f ms\n",(long)desc.width,(long)desc.height,cpu[455],gpu[455]);
            ac_close();
            return;
        }
        exit(2);
    }
}
