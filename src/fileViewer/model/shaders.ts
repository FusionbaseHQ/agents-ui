// One WebGL 2 pipeline for the live view and offscreen inspection sheets.
// Joint matrices are sampled from a float texture to avoid uniform limits.
export const vertex = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
layout(location=2) in vec2 uv0;
layout(location=3) in vec2 uv1;
layout(location=4) in vec4 color;
layout(location=5) in uvec4 joints;
layout(location=6) in vec4 weights;
layout(location=7) in uvec4 joints2;
layout(location=8) in vec4 weights2;
layout(location=9) in vec4 tangent;
uniform mat4 uView, uProj, uModel;
uniform sampler2D uBones, uMorph;
uniform int uPalette, uInstanceStart, uTargets, uCount, uMorphStride;
uniform float uWeights[64], uPointSize;
out vec3 vPosition, vNormal, vWorldNormal;
out vec2 vUV0, vUV1;
out vec4 vColor;
out vec4 vTangent;
mat4 paletteMatrix(int i) {
    ivec2 at = ivec2((i % 64) * 4, i / 64);
    return mat4(texelFetch(uBones,at,0),texelFetch(uBones,at+ivec2(1,0),0),
        texelFetch(uBones,at+ivec2(2,0),0),texelFetch(uBones,at+ivec2(3,0),0));
}
mat4 bone(uint index) { return paletteMatrix(uPalette + int(index)); }
vec3 morph(int i) {
    int w = textureSize(uMorph,0).x;
    return texelFetch(uMorph,ivec2(i%w,i/w),0).xyz;
}
void main() {
    mat4 m=uModel;
    if (uInstanceStart>=0) {
        m = paletteMatrix(uInstanceStart + gl_InstanceID);
    } else if (uPalette>=0) {
        m = bone(joints.x)*weights.x;
        for(int i=1;i<4;i++) if(weights[i]>0.) m+=bone(joints[i])*weights[i];
        for(int i=0;i<4;i++) if(weights2[i]>0.) m+=bone(joints2[i])*weights2[i];
    }
    vec3 p=position, n=normal, t=tangent.xyz;
    for(int k=0;k<uTargets;k++){
        if(uWeights[k]!=0.) {
            int index=uMorphStride*(k*uCount+gl_VertexID);
            p+=uWeights[k]*morph(index);
            n+=uWeights[k]*morph(index+1);
            if(uMorphStride==3)t+=uWeights[k]*morph(index+2);
        }
    }
    vec4 world=m*vec4(p,1.);
    vec3 x=m[0].xyz,y=m[1].xyz,z=m[2].xyz;
    // Inverse transpose up to scale, including reflected transforms.
    vec3 co=cross(y,z);
    vec3 nn=mat3(co,cross(z,x),cross(x,y))*n;
    if(dot(co,x)<0.) nn=-nn;
    vWorldNormal=dot(nn,nn)>0. ? normalize(nn) : vec3(0.,1.,0.);
    vNormal=normalize(mat3(uView)*vWorldNormal);
    vTangent=vec4(mat3(uView)*mat3(m)*t, tangent.w*sign(dot(co,x)));
    vec4 view=uView*world;
    vPosition=view.xyz;
    vUV0=uv0;
    vUV1=uv1;
    vColor=color;
    gl_Position=uProj*view;
    gl_PointSize=uPointSize;
}`;

export const fragment = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec3 vPosition, vNormal, vWorldNormal;
in vec2 vUV0,vUV1;
in vec4 vColor;
in vec4 vTangent;
out vec4 frag;
uniform int uMode;
uniform bool uPoint,uUV,uUnlit,uBlend,uOrtho;
uniform vec4 uColor, uPbr;
uniform vec3 uEmission;
uniform float uOcclusion;
uniform vec4 uTransform[8];
uniform vec2 uParams[8];
uniform sampler2D uBase, uMetal, uNormal, uAO, uEmissive;
uniform sampler2D uRoughnessMap, uMetallicMap, uOpacityMap;
const float PI=3.14159265359;
vec2 coord(int k){
    vec2 p=(uParams[k].x>0.5?vUV1:vUV0)*uTransform[k].zw;
    float c=cos(uParams[k].y), s=sin(uParams[k].y);
    return mat2(c,s,-s,c)*p+uTransform[k].xy;
}
vec3 linearize(vec3 v){return mix(v/12.92,pow((v+0.055)/1.055,vec3(2.4)),step(vec3(0.04045),v));}
vec3 encode(vec3 v){
    vec3 x=max(vec3(0.),v);
    vec3 mapped=clamp(x*(2.51*x+0.03)/(x*(2.43*x+0.59)+0.14),0.,1.);
    return pow(mapped,vec3(1./2.2));
}
vec3 bump(vec3 n){
    vec2 uv=coord(2);
    vec3 t=texture(uNormal,uv).xyz*2.-1.;
    t.xy*=uPbr.w;
    // Prefer the tangent space in which the artist baked the normal map.
    // If UVs are rotated or reflected, reconstruct the transformed basis.
    vec3 baked=vTangent.xyz-dot(vTangent.xyz,n)*n;
    if(abs(vTangent.w)>.5 && dot(baked,baked)>1.e-18 &&
       uParams[2].y==0. && all(greaterThan(uTransform[2].zw,vec2(0.)))){
        vec3 axis=normalize(baked);
        return normalize(mat3(axis,cross(n,axis)*vTangent.w,n)*t);
    }
    vec3 a=dFdx(vPosition),b=dFdy(vPosition);
    vec2 u=dFdx(uv),v=dFdy(uv);
    float det=u.x*v.y-u.y*v.x;
    if(abs(det)<1.e-14)return n;
    vec3 tangent=(a*v.y-b*u.y)*sign(det);
    tangent-=n*dot(n,tangent);
    if(dot(tangent,tangent)<1.e-18)return n;
    tangent=normalize(tangent);
    // UVs start at the top left. The green channel points toward
    // decreasing V. Compare in view space so a mirrored island or a
    // back face cannot invert the relief just by turning the camera.
    vec3 increasingV=(b*u.x-a*v.x)*sign(det);
    vec3 bitangent=cross(n,tangent);
    if(dot(bitangent,increasingV)>0.)bitangent=-bitangent;
    return normalize(mat3(tangent,bitangent,n)*t);
}
vec3 fresnel(vec3 f0,float d){return f0+(1.-f0)*pow(clamp(1.-d,0.,1.),5.);}
vec3 light(vec3 n,vec3 v,vec3 l,vec3 power,vec3 albedo,float metal,float rough,vec3 f0){
    float nl=max(dot(n,l),0.);
    float nv=max(dot(n,v),0.001);
    vec3 h=normalize(l+v);
    float nh=max(dot(n,h),0.);
    float a=rough*rough;
    float aa=a*a;
    float d=nh*nh*(aa-1.)+1.;
    float D=aa/(PI*d*d);
    float k=(rough+1.)*(rough+1.)*0.125;
    float vis=0.25/((nl*(1.-k)+k)*(nv*(1.-k)+k));
    vec3 F=fresnel(f0,max(dot(h,v),0.));
    return power*nl*((1.-F)*(1.-metal)*albedo/PI+D*vis*F);
}
vec3 studio(vec3 r,float rough){
    float horizon=smoothstep(-0.3,0.6,r.y);
    vec3 c=mix(vec3(.115,.13,.16),vec3(.69,.77,.91),horizon);
    float soft=.025+.48*rough;
    float key=dot(r,normalize(vec3(-.72,.92,.55)));
    float strip=dot(r,normalize(vec3(.95,.12,-.2)));
    c+=vec3(2.3,2.15,1.96)*smoothstep(.88-soft,.88+soft,key)*(1.-.75*rough);
    c+=vec3(.86,1.03,1.21)*smoothstep(.93-soft,.93+soft,strip)*(1.-rough);
    return c;
}
void main(){
    if(uPoint && length(gl_PointCoord-.5)>.5)discard;
    vec3 v=uOrtho?vec3(0.,0.,1.):normalize(-vPosition);
    vec3 surface=normalize(vNormal);
    bool reverse=!gl_FrontFacing && !uPoint;
    vec3 n=reverse?-surface:surface;
    if(uMode==5){frag=vec4(.31,.85,.86,1.);return;}
    if(uMode==2){frag=vec4(vec3(.055,.078,.099)+.065*max(n.z,0.),1.);return;}
    if(uMode==3){frag=vec4(normalize(vWorldNormal)*.5+.5,1.);return;}
    if(uMode==4){
        if(!uUV){frag=vec4(.92,.24,.52,1.);return;}
        vec2 st=vUV0*12.;
        float c=mod(floor(st.x)+floor(st.y),2.);
        vec2 dp=max(fwidth(st),vec2(.0001));
        vec2 dist=abs(fract(st-.5)-.5)/dp;
        float border=1.-smoothstep(.35,1.15,min(dist.x,dist.y));
        vec3 tile=mix(vec3(.12,.21,.31),vec3(.86,.91,.94),mix(c,.5,smoothstep(.35,1.,max(dp.x,dp.y))));
        frag=vec4(mix(tile,vec3(.16,.76,.79),border*.65),1.);
        return;
    }
    if(uMode==1){
        // A procedural clay matcap with a softbox and a cool rim.
        vec3 r=reflect(-v,n);
        float key=max(dot(n,normalize(vec3(-.55,.88,.64))),0.);
        float rim=pow(1.-clamp(dot(n,v),0.,1.),3.);
        vec3 clay=vec3(.59,.32,.195)*(.25+.68*key+.18*n.y);
        clay+=.12*studio(r,.36)+vec3(.18,.23,.30)*rim;
        frag=vec4(encode(clay),1.);
        return;
    }
    vec4 base=uColor*vColor;
    if(uParams[0].x>=0.){
        vec4 tex=texture(uBase,coord(0));
        base*=vec4(linearize(tex.rgb),tex.a);
    }
    if(uParams[7].x>=0.)base.a*=texture(uOpacityMap,coord(7)).r;
    if(base.a<uPbr.z)discard;
    float alpha=uBlend?base.a:1.;
    if(uUnlit || uPoint){frag=vec4(pow(max(base.rgb,vec3(0.)),vec3(1./2.2)),alpha);return;}
    vec2 mr=uPbr.xy;
    if(uParams[1].x>=0.)mr*=texture(uMetal,coord(1)).bg;
    if(uParams[5].x>=0.)mr.y=texture(uRoughnessMap,coord(5)).r;
    if(uParams[6].x>=0.)mr.x=texture(uMetallicMap,coord(6)).r;
    float metal=clamp(mr.x,0.,1.), rough=clamp(mr.y,.07,1.);
    if(uParams[2].x>=0.){
        // Reverse the complete shading normal for a double-sided surface.
        n=bump(surface);
        if(reverse)n=-n;
    }
    float ao=uParams[3].x>=0.?mix(1.,texture(uAO,coord(3)).r,uOcclusion):1.;
    vec3 emissive=uEmission;
    if(uParams[4].x>=0.)emissive*=linearize(texture(uEmissive,coord(4)).rgb);
    vec3 f0=mix(vec3(.04),base.rgb,metal);
    vec3 f=fresnel(f0,max(dot(n,v),0.));
    vec3 room=studio(reflect(-v,n),rough);
    vec3 color=ao*((1.-f)*(1.-metal)*base.rgb*(.25+.12*n.y)+f*room*(1.-.47*rough));
    color+=light(n,v,normalize(vec3(-.7,.96,.78)),vec3(2.8,2.64,2.45),base.rgb,metal,rough,f0);
    color+=light(n,v,normalize(vec3(.95,.31,.52)),vec3(1.05,1.32,1.62),base.rgb,metal,rough,f0);
    color+=light(n,v,normalize(vec3(.09,.74,-.83)),vec3(2.1,2.26,2.62),base.rgb,metal,rough,f0);
    frag=vec4(encode(color+emissive),alpha);
}`;

export const backgroundVertex = `#version 300 es
out vec2 screen;
void main(){
    screen=vec2(gl_VertexID==1?3.:-1.,gl_VertexID==2?3.:-1.);
    gl_Position=vec4(screen,1.,1.);
}`;
export const backgroundFragment = `#version 300 es
precision highp float;
in vec2 screen;
out vec4 frag;
uniform bool uGrid,uOrtho;
uniform vec3 uRight,uUp,uBack;
uniform vec4 uFloor;
uniform vec2 uPan;
float grid(vec2 p){
    vec2 sep=abs(fract(p-.5)-.5)/max(fwidth(p),vec2(.0001));
    float fade=1.-smoothstep(.15,.55,max(fwidth(p).x,fwidth(p).y));
    return (1.-smoothstep(0.,1.,min(sep.x,sep.y)))*fade;
}
void main(){
    float aspect=uFloor.x, size=uFloor.y, distance=uFloor.z, base=uFloor.w;
    vec2 xy=vec2(screen.x*aspect,screen.y);
    float glow=1.-smoothstep(0.,1.65,length(xy*vec2(.74,1.)-vec2(-.18,.27)));
    vec3 bg=mix(vec3(.076,.086,.102),vec3(.205,.232,.264),glow);
    if(uGrid){
        vec2 q=(xy-uPan)*size;
        vec3 offset=q.x*uRight+q.y*uUp;
        vec3 from=distance*uBack+(uOrtho?offset:vec3(0.));
        vec3 dir=-uBack+(uOrtho?vec3(0.):offset/distance);
        float t=(-base-from.y)/min(-.0001,dir.y);
        vec2 hit=(from+dir*t).xz;
        float falloff=(1.-smoothstep(.5,4.,length(hit)))*smoothstep(.01,.20,-dir.y)*step(0.,t);
        float value=grid(hit*6.)*.07+grid(hit*1.5)*.09;
        vec3 lines=vec3(value);
        lines+=vec3(.16,.045,.02)*(1.-smoothstep(0.,.9,abs(hit.y)/max(fwidth(hit.y),.0001)));
        lines+=vec3(.02,.076,.16)*(1.-smoothstep(0.,.9,abs(hit.x)/max(fwidth(hit.x),.0001)));
        bg+=lines*falloff;
        bg*=1.-.52*exp(-dot(hit,hit)*3.2)*falloff;
    }
    frag=vec4(bg,1.);
}`;

export const boneVertex = `#version 300 es
layout(location=0) in vec4 xyzSelected;
uniform mat4 uView, uProj;
uniform float uPointSize;
out float selected;
void main(){
    gl_Position=uProj*uView*vec4(xyzSelected.xyz,1.);
    gl_PointSize=uPointSize*(1.+.45*xyzSelected.w);
    selected=xyzSelected.w;
}`;
export const boneFragment = `#version 300 es
precision highp float;
in float selected;
out vec4 frag;
uniform bool uPoint;
void main(){
    float d=uPoint?length(gl_PointCoord-.5):0.;
    if(d>.5)discard;
    vec3 c=mix(vec3(.14,.94,.87),vec3(1.,.58,.22),selected);
    frag=vec4(mix(c,vec3(.03,.07,.11),smoothstep(.29,.49,d)),.99);
}`;
