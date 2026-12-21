#include <metal_stdlib>
using namespace metal;

// Exactly matches Quad in host.m. One six-vertex instance per quad, including
// terminal glyphs. The CPU never tessellates rounded corners.
struct Quad { float4 rect, uv; uint rgb; float radius; uint image, pad; };
struct Raster {
    float4 position [[position]];
    float2 uv, local;
    float2 extent [[flat]];
    float radius [[flat]];
    float3 color [[flat]];
    uint image [[flat]];
};
vertex Raster canvas_vertex(uint v [[vertex_id]], uint i [[instance_id]],
    device const Quad *quads [[buffer(0)]], constant float2 &size [[buffer(1)]], constant float4 &placement [[buffer(2)]]) {
    const float2 corners[] = {{0,0},{1,0},{0,1},{0,1},{1,0},{1,1}};
    Quad q = quads[i];
    q.rect.xy = placement.xy + q.rect.xy * placement.zw;
    q.rect.zw *= placement.zw;
    float2 p = corners[v];
    // Italic text can reuse the upright glyph's atlas slot.
    if (q.image == 3) {
        q.rect.x += (0.66 - p.y) * q.rect.w * 0.16;
        q.image = 1;
    }
    float2 clip = (q.rect.xy + p*q.rect.zw)/size*2.0-1.0;
    Raster o;
    o.position = float4(clip.x,-clip.y,0,1);
    o.uv = q.uv.xy + p*q.uv.zw;
    o.extent = q.rect.zw*0.5;
    o.local = (p-0.5)*q.rect.zw;
    o.color = float3((q.rgb>>16)&255,(q.rgb>>8)&255,q.rgb&255)/255.;
    o.image=q.image;
    o.radius=q.radius;
    return o;
}
fragment half4 canvas_fragment(Raster in [[stage_in]], texture2d<half> atlas [[texture(0)]],
    texture2d<half> desktop [[texture(1)]]) {
    constexpr sampler linearSampler(coord::normalized, address::clamp_to_edge, filter::linear);
    if(in.image==2) return half4(desktop.sample(linearSampler,in.uv).rgb,1);
    half a=1;
    if(in.image==1) a=atlas.sample(linearSampler,in.uv).r;
    else if(in.radius>0) {
        float2 d=abs(in.local)-in.extent+in.radius;
        float dist=length(max(d,0.0))+min(max(d.x,d.y),0.0)-in.radius;
        a=half(saturate(0.5-dist/max(fwidth(dist),0.001)));
    }
    return half4(half3(in.color)*a,a);
}
