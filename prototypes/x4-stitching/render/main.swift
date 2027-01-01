import AVFoundation
import CoreImage
import Foundation
import Metal
import simd

setbuf(stdout, nil)
// usage: render in.insv out(.mp4|prefix) key=value...
var opt: [String: String] = [
  "yaw": "0", "pan": "0", "pitch": "0", "fov": "95", "start": "0", "dur": "1e9", "mode": "flat",
  "stills": "", "seam": "1", "stab": "1", "tau": "-0.0079", "rs": "0.0275", "hs": "1.2",
  "w": "1920", "h": "1080", "mbps": "24",
]
for a in CommandLine.arguments[3...] {
  let k = a.split(separator: "=", maxSplits: 1).map(String.init)
  opt[k[0]] = k.count > 1 ? k[1] : ""
}
func num(_ k: String) -> Double { Double(opt[k]!)! }
let path = CommandLine.arguments[1]
let out = CommandLine.arguments[2]
let M = Meta(path)
let L0 = lenses(M.offset)
let X: [Double] = [
  0.0283, 4.3168, -0.5745, -0.0654, 0.0601, -11.3103, 14.0606, -0.1484, -0.5234, 0.2876, 0.5269,
  0.1807, 0.4462, -0.4073, num("tau"), num("rs"),
]
let P = M3(rows: [D3(0, 0, 1), D3(1, 0, 0), D3(0, 1, 0)])
let mis = M3(expm(D3(X[11], X[12], X[13]) * .pi / 180))
let flip = M3(diagonal: D3(-1, 1, -1))
let c2b = [matrix_identity_double3x3, flip * M3(expm(D3(X[8], X[9], X[10]) * .pi / 180))]
// ---- orientation: body(lens0) -> level world (x right, y down, z fwd)
let n = M.gt.count
var q0 = [Q](repeating: Q(ix: 0, iy: 0, iz: 0, r: 1), count: n)
for i in 1..<n {
  q0[i] =
    (q0[i - 1] * expm(P * ((M.gyr[i] + M.gyr[i - 1]) * 0.5) * (M.gt[i] - M.gt[i - 1]))).normalized
}
func gauss(_ v: [D3], _ sig: Int) -> [D3] {  // 3 box passes
  var a = v
  let w = max(1, Int(Double(sig) * 1.0))
  for _ in 0..<3 {
    var c = [D3](repeating: D3(), count: a.count + 1)
    for i in 0..<a.count { c[i + 1] = c[i] + a[i] }
    a = (0..<a.count).map { i in
      let l = max(0, i - w)
      let r = min(a.count, i + w + 1)
      return (c[r] - c[l]) / Double(r - l)
    }
  }
  return a
}
let gw = gauss((0..<n).map { q0[$0].act(P * M.acc[$0]) }, 1500).map { simd_normalize($0) }
let down = D3(0, 1, 0)
func rot(_ a: D3, _ b: D3) -> Q { simd_quatd(from: simd_normalize(a), to: simd_normalize(b)) }
let c0 = rot(-gw[n / 2], down)
let qw = (0..<n).map { i -> Q in
  let g = c0.act(-gw[i])
  return (rot(g, down) * c0 * q0[i]).normalized
}
func qat(_ t: Double) -> Q {
  let f = max(0, min(Double(n - 2), (t - M.gt[0]) * Double(n - 1) / (M.gt[n - 1] - M.gt[0])))
  let i = Int(f)
  return simd_slerp(qw[i], qw[i + 1], f - Double(i))
}
func bodyToWorld(_ t: Double) -> M3 { M3(qat(t)) * mis.transpose }
// heading of body -y (away from the person holding the stick)
var hd = [D3]()
for i in 0..<n {
  let f = M3(qw[i]) * mis.transpose * D3(0, -1, 0)
  let l = max(0.05, hypot(f.x, f.z))
  hd.append(D3(f.x / l, 0, f.z / l))
}
let hs = gauss(hd, Int(num("hs") * 1000))
func heading(_ t: Double) -> Double {
  let i = max(0, min(n - 1, Int((t - M.gt[0]) * 1000)))
  return atan2(hs[i].x, hs[i].z)
}
// ---- Metal
let dev = MTLCreateSystemDefaultDevice()!
let cq = dev.makeCommandQueue()!
let src = """
  #include <metal_stdlib>
  using namespace metal;
  struct LensU{ float4 a; float4 b; float4 k; float3x3 b2c; }; // a: xi fx fy cx ; b: cy p1 p2 - ; k
  struct U{ LensU l[2]; float3x3 w2b[33]; float3x3 cam; float4 v; float4 gain[2]; }; // v: w,h,tanhalf,mode  gain[0].w=seam on
  constexpr sampler sm(coord::pixel,filter::linear,address::clamp_to_edge);
  static float2 proj(constant LensU&l,float3 v){ v=normalize(v); float2 m=v.xy/(v.z+l.a.x); float r=dot(m,m); float g=1+r*(l.k.x+r*(l.k.y+r*l.k.z)); float p1=l.b.y,p2=l.b.z;
   return float2(l.a.y*(m.x*g+2*p1*m.x*m.y+p2*(r+2*m.x*m.x))+l.a.w, l.a.z*(m.y*g+2*p2*m.x*m.y+p1*(r+2*m.y*m.y))+l.b.x); }
  static float3 rgb(texture2d<float> Y,texture2d<float> C,float2 p){ float y=Y.sample(sm,p+0.5).r; float2 c=C.sample(sm,p*0.5+0.5).rg-0.5; return float3(y+1.5748*c.y,y-0.1873*c.x-0.4681*c.y,y+1.8556*c.x); }
  static float3 dir(float th,float ph){return float3(sin(th)*cos(ph),sin(th)*sin(ph),cos(th));}
  // strips: 1440 az x 97 theta (84..96)
  kernel void strip(texture2d<float> Y0 [[texture(0)]],texture2d<float> C0 [[texture(1)]],texture2d<float> Y1 [[texture(2)]],texture2d<float> C1 [[texture(3)]],constant U&u [[buffer(0)]],device float4*o [[buffer(1)]],uint2 g [[thread_position_in_grid]]){
   float th=(84+0.125*g.y)*M_PI_F/180, ph=g.x*0.25*M_PI_F/180; for(int k=0;k<2;k++){ float3 s=0; float ok=1; for(int i=0;i<2;i++)for(int j=0;j<2;j++){ float3 v=u.l[k].b2c*dir(th+(i-0.5)*0.0011,ph+(j-0.5)*0.0022); float2 p=proj(u.l[k],v); if(p.x<3||p.y<3||p.x>3836||p.y>3836||v.z<-0.19)ok=0; s+= k==0?rgb(Y0,C0,p):rgb(Y1,C1,p);} o[k*1440*97+g.y*1440+g.x]=float4(s/4,ok); } }
  // cost: 360 az (1 deg) x 56 disparities (-1.0 .. 5.875 step .125)
  kernel void cost(device const float4*s [[buffer(0)]],device float*o [[buffer(1)]],uint2 g [[thread_position_in_grid]]){
   int d=int(g.y)-8; float n=0,x=0,y=0,xx=0,yy=0,xy=0; for(int j=-12;j<=12;j++){ int ja=48+j+d/2, jb=48+j-(d-d/2); if(ja<0||jb<0||ja>96||jb>96)continue; for(int i=-10;i<=10;i++){ int a=(int(g.x)*4+i+1440)%1440; float4 p=s[ja*1440+a],q=s[1440*97+jb*1440+a]; if(p.w*q.w<0.5)continue; float l=log(dot(p.rgb,float3(.2126,.7152,.0722))+0.05),m=log(dot(q.rgb,float3(.2126,.7152,.0722))+0.05); n+=1;x+=l;y+=m;xx+=l*l;yy+=m*m;xy+=l*m; } }
   float c=0; if(n>200){ float va=xx/n-x*x/n/n,vb=yy/n-y*y/n/n; c=(xy/n-x*y/n/n)/sqrt((va+0.0015)*(vb+0.0015)); } o[g.y*360+g.x]=c; }
  kernel void draw(texture2d<float> Y0 [[texture(0)]],texture2d<float> C0 [[texture(1)]],texture2d<float> Y1 [[texture(2)]],texture2d<float> C1 [[texture(3)]],texture2d<float,access::write> o [[texture(4)]],constant U&u [[buffer(0)]],device const float4*D [[buffer(1)]],device const float*Fe [[buffer(2)]],uint2 g [[thread_position_in_grid]]){
   float2 p=(float2(g)+0.5)/u.v.xy*2-1; float3 r; if(u.v.w<0.5) r=float3(p.x*u.v.z,p.y*u.v.z*u.v.y/u.v.x,1); else { float a=p.x*M_PI_F,b=p.y*M_PI_F/2; r=float3(sin(a)*cos(b),sin(b),cos(a)*cos(b)); }
   float3 w=u.cam*normalize(r); float3 col=0; float ws=0; float3 b0=u.w2b[16]*w; 
   for(int k=0;k<2;k++){ float3 b=b0; if(k==0?b0.z<-0.18:b0.z>0.18)continue; float2 q; float wt=0,am=0; float4 dd=0;
    for(int it=0;it<3;it++){ float c=clamp(b.z,-1.0f,1.0f); float th=acos(c),ph=atan2(b.y,b.x); float e=(th-M_PI_F/2)*180/M_PI_F; float ix=fract(ph/(2*M_PI_F)+1)*360; int i0=int(ix)%360,i1=(i0+1)%360; dd=mix(D[i0],D[i1],fract(ix)); float tp=1-smoothstep(0.0f,14.0f,abs(e)); float t2=th+(k==0?1:-1)*dd.w*0.5*tp*M_PI_F/180; q=proj(u.l[k],u.l[k].b2c*dir(t2,ph));
     float fw=mix(Fe[i0],Fe[i1],fract(ix)); wt=smoothstep(-fw,fw,k==0?-e:e); am=1-smoothstep(5.0f,40.0f,abs(e)); if(it<2){ float f=clamp(q.y/3840,0.0f,1.0f)*32; int f0=min(int(f),31); b=mix(u.w2b[f0]*w,u.w2b[f0+1]*w,f-f0); } }
    if(wt<=0)continue; float3 c=k==0?rgb(Y0,C0,q):rgb(Y1,C1,q); c*=exp((k==0?0.5:-0.5)*dd.rgb*am)*1.0; col+=wt*c; ws+=wt; }
   o.write(float4(ws>0?saturate(col/ws):float3(0),1),g); }
  """
struct LensU { var a: SIMD4<Float>, b: SIMD4<Float>, k: SIMD4<Float>, b2c: simd_float3x3 }
func f3(_ m: M3) -> simd_float3x3 {
  simd_float3x3(columns: (SIMD3<Float>(m[0]), SIMD3<Float>(m[1]), SIMD3<Float>(m[2])))
}
let lib = try! dev.makeLibrary(source: src, options: nil)
func pipe(_ s: String) -> MTLComputePipelineState {
  try! dev.makeComputePipelineState(function: lib.makeFunction(name: s)!)
}
let pStrip = pipe("strip")
let pCost = pipe("cost")
let pDraw = pipe("draw")
var cache: CVMetalTextureCache!
CVMetalTextureCacheCreate(nil, nil, dev, nil, &cache)
let USZ = MemoryLayout<LensU>.stride * 2 + MemoryLayout<simd_float3x3>.stride * 34 + 48
let uB = dev.makeBuffer(length: USZ)!
let sB = dev.makeBuffer(length: 1440 * 97 * 2 * 16)!
let cB = dev.makeBuffer(length: 360 * 56 * 4)!
let dB = dev.makeBuffer(length: 360 * 16)!
let fB = dev.makeBuffer(length: 360 * 4)!
var keep: [CVMetalTexture] = []
func tex(_ p: CVPixelBuffer, _ pl: Int, _ f: MTLPixelFormat) -> MTLTexture {
  var t: CVMetalTexture?
  let w = CVPixelBufferIsPlanar(p) ? CVPixelBufferGetWidthOfPlane(p, pl) : CVPixelBufferGetWidth(p)
  let h =
    CVPixelBufferIsPlanar(p) ? CVPixelBufferGetHeightOfPlane(p, pl) : CVPixelBufferGetHeight(p)
  CVMetalTextureCacheCreateTextureFromImage(
    nil, cache, p,
    [kCVMetalTextureUsage: NSNumber(value: MTLTextureUsage([.shaderRead, .shaderWrite]).rawValue)]
      as CFDictionary, f, w, h, pl, &t)
  keep.append(t!)
  return CVMetalTextureGetTexture(t!)!
}
func lu(_ k: Int) -> LensU {
  var l = L0[k]
  l.fx *= exp(X[4 * k])
  l.fy *= exp(X[4 * k])
  l.cx += X[4 * k + 1]
  l.cy += X[4 * k + 2]
  l.k[0] += X[4 * k + 3]
  return LensU(
    a: SIMD4(Float(l.xi), Float(l.fx), Float(l.fy), Float(l.cx)),
    b: SIMD4(Float(l.cy), Float(l.p[0]), Float(l.p[1]), 0),
    k: SIMD4(Float(l.k[0]), Float(l.k[1]), Float(l.k[2]), 0), b2c: f3(c2b[k].transpose))
}
let OW = Int(num("w"))
let OH = Int(num("h"))
func setU(_ t: Double) {
  var p = uB.contents()
  for k in 0..<2 {
    p.storeBytes(of: lu(k), as: LensU.self)
    p += MemoryLayout<LensU>.stride
  }
  let tc = t + X[14]
  for i in 0..<33 {
    let tr = opt["stab"] == "1" ? tc + (Double(i) / 32 - 0.5) * X[15] : tc
    p.storeBytes(of: f3(bodyToWorld(tr).transpose), as: simd_float3x3.self)
    p += 48
  }
  let yaw = heading(tc) + (num("yaw") + num("pan") * (t - num("start"))) * .pi / 180
  let pt = num("pitch") * .pi / 180
  var cam =
    M3(columns: (D3(cos(yaw), 0, -sin(yaw)), D3(0, 1, 0), D3(sin(yaw), 0, cos(yaw))))
    * M3(columns: (D3(1, 0, 0), D3(0, cos(pt), sin(pt)), D3(0, -sin(pt), cos(pt))))
  if opt["stab"] == "0" {
    let b = bodyToWorld(tc)
    cam =
      b * M3(columns: (D3(-1, 0, 0), D3(0, 0, 1), D3(0, -1, 0)))
      * M3(
        columns: (
          D3(cos(num("yaw") * .pi / 180), 0, -sin(num("yaw") * .pi / 180)), D3(0, 1, 0),
          D3(sin(num("yaw") * .pi / 180), 0, cos(num("yaw") * .pi / 180))
        ))
  }
  p.storeBytes(of: f3(cam), as: simd_float3x3.self)
  p += 48
  p.storeBytes(
    of: SIMD4<Float>(
      Float(OW), Float(OH), Float(tan(num("fov") * .pi / 360)), opt["mode"] == "eq" ? 1 : 0),
    as: SIMD4<Float>.self)
}
// seam state
var Dp: [Float]?
var Gp: [SIMD3<Float>]?
var lastT = 0.0
var conf = 0.0
var confN = 0.0
var Fp: [Float]?
func seam(_ t: Double) {
  let fe = fB.contents().bindMemory(to: Float.self, capacity: 360)
  for i in 0..<360 { fe[i] = 0.7 }
  let d = dB.contents().bindMemory(to: SIMD4<Float>.self, capacity: 360)
  if opt["seam"] == "0" {
    for i in 0..<360 { d[i] = .zero }
    return
  }
  let c = cB.contents().bindMemory(to: Float.self, capacity: 360 * 56)
  let s = sB.contents().bindMemory(to: SIMD4<Float>.self, capacity: 1440 * 97 * 2)
  var prev = [Float](repeating: 0, count: 360)
  let has = Dp != nil && abs(t - lastT) < 0.1
  if has {
    let r = bodyToWorld(t + X[14]).transpose * bodyToWorld(lastT + X[14])
    let sh = atan2(r[0].y - r[1].x, r[0].x + r[1].y) * 180 / Double.pi
    for i in 0..<360 {
      let f = (Double(i) - sh + 720).truncatingRemainder(dividingBy: 360)
      let a = Int(f) % 360
      prev[i] = Dp![a] * (1 - Float(f - floor(f))) + Dp![(a + 1) % 360] * Float(f - floor(f))
    }
  }
  // viterbi around the ring (two laps so the ends agree)
  let N = 56
  var acc = [Float](repeating: 0, count: N)
  var bp = [UInt8](repeating: 0, count: 720 * N)
  for a in 0..<720 {
    let i = a % 360
    var na = [Float](repeating: 0, count: N)
    for k in 0..<N {
      var b = Float.infinity
      var bi = 0
      for m in max(0, k - 5)...min(N - 1, k + 5) {
        let e = acc[m] + 0.10 * Float(abs(m - k))
        if e < b {
          b = e
          bi = m
        }
      }
      let dv = Float(k - 8) * 0.125
      let pr = has ? 0.25 * min(2, abs(dv - prev[i])) : 0.02 * abs(dv - 0.3)
      na[k] = b + (1 - c[k * 360 + i]) * 1.0 + pr
      bp[a * N + k] = UInt8(bi)
    }
    let mn = na.min()!
    acc = na.map { $0 - mn }
  }
  var k = acc.indices.min { acc[$0] < acc[$1] }!
  var D = [Float](repeating: 0, count: 360)
  for a in stride(from: 719, through: 180, by: -1) {
    if a < 540 {
      D[a % 360] = Float(k - 8) * 0.125
      conf += Double(c[k * 360 + a % 360])
      confN += 1
    }
    k = Int(bp[a * N + k])
  }
  D = (0..<360).map { i in
    var s: Float = 0
    for j in -3...3 { s += D[(i + j + 360) % 360] }
    return s / 7
  }
  if has { for i in 0..<360 { D[i] = prev[i] + 0.35 * (D[i] - prev[i]) } }
  // exposure and colour difference between the lenses, smooth in azimuth and time
  var g = [SIMD3<Float>](repeating: .zero, count: 360)
  for i in 0..<360 {
    var A = SIMD3<Float>(repeating: 0.02)
    var B = A
    let di = Int((D[i] / 0.125).rounded())
    for j in stride(from: -10, through: 10, by: 4) {
      let ja = max(0, min(96, 48 + j + di / 2))
      let jb = max(0, min(96, 48 + j - (di - di / 2)))
      let x = s[ja * 1440 + i * 4]
      let y = s[1440 * 97 + jb * 1440 + i * 4]
      if x.w * y.w > 0.5 {
        A += SIMD3(x.x, x.y, x.z)
        B += SIMD3(y.x, y.y, y.z)
      }
    }
    for h in 0..<3 { g[i][h] = max(-0.7, min(0.7, log(B[h] / A[h]))) }
  }
  var gs = [SIMD3<Float>](repeating: .zero, count: 360)
  for i in 0..<360 {
    var z = SIMD3<Float>.zero
    var wsum: Float = 0
    for j in -20...20 {
      let w = Float(21 - abs(j))
      z += w * g[(i + j + 360) % 360]
      wsum += w
    }
    gs[i] = z / wsum
  }
  if has, let G = Gp { for i in 0..<360 { gs[i] = G[i] + 0.12 * (gs[i] - G[i]) } }
  var cm = [Float](repeating: 0, count: 360)
  for i in 0..<360 { cm[i] = c[max(0, min(55, Int((D[i] / 0.125).rounded()) + 8)) * 360 + i] }
  var F = (0..<360).map { i -> Float in
    var m: Float = 0
    for j in -5...5 { m = max(m, cm[(i + j + 360) % 360]) }
    let u = max(0, min(1, (m - 0.25) / 0.35))
    return 3.6 - (3.6 - 0.7) * u
  }
  F = (0..<360).map { i in
    var z: Float = 0
    for j in -5...5 { z += F[(i + j + 360) % 360] }
    return z / 11
  }
  if has, let G = Fp { for i in 0..<360 { F[i] = G[i] + 0.2 * (F[i] - G[i]) } }
  Fp = F
  for i in 0..<360 { fe[i] = F[i] }
  Dp = D
  Gp = gs
  lastT = t
  for i in 0..<360 { d[i] = SIMD4(gs[i].x, gs[i].y, gs[i].z, D[i]) }
}
func run(_ f: (MTLComputeCommandEncoder) -> Void) {
  let b = cq.makeCommandBuffer()!
  let e = b.makeComputeCommandEncoder()!
  f(e)
  e.endEncoding()
  b.commit()
  b.waitUntilCompleted()
}
func frame(_ a: CVPixelBuffer, _ b: CVPixelBuffer, _ o: CVPixelBuffer, _ t: Double) {
  keep.removeAll()
  let ts = [tex(a, 0, .r8Unorm), tex(a, 1, .rg8Unorm), tex(b, 0, .r8Unorm), tex(b, 1, .rg8Unorm)]
  setU(t)
  func go(_ e: MTLComputeCommandEncoder, _ p: MTLComputePipelineState, _ w: Int, _ h: Int) {
    e.setComputePipelineState(p)
    e.dispatchThreads(
      MTLSize(width: w, height: h, depth: 1),
      threadsPerThreadgroup: MTLSize(width: 16, height: 8, depth: 1))
  }
  if opt["seam"] == "1" {
    run { e in
      for i in 0..<4 { e.setTexture(ts[i], index: i) }
      e.setBuffer(uB, offset: 0, index: 0)
      e.setBuffer(sB, offset: 0, index: 1)
      go(e, pStrip, 1440, 97)
      e.setBuffer(sB, offset: 0, index: 0)
      e.setBuffer(cB, offset: 0, index: 1)
      go(e, pCost, 360, 56)
    }
  }
  seam(t)
  let ot = tex(o, 0, .bgra8Unorm)
  run { e in
    for i in 0..<4 { e.setTexture(ts[i], index: i) }
    e.setTexture(ot, index: 4)
    e.setBuffer(uB, offset: 0, index: 0)
    e.setBuffer(dB, offset: 0, index: 1)
    e.setBuffer(fB, offset: 0, index: 2)
    go(e, pDraw, OW, OH)
  }
}
let sem = DispatchSemaphore(value: 0)
func mk() -> CVPixelBuffer {
  var p: CVPixelBuffer?
  CVPixelBufferCreate(
    nil, OW, OH, kCVPixelFormatType_32BGRA,
    [kCVPixelBufferMetalCompatibilityKey: true, kCVPixelBufferIOSurfacePropertiesKey: [:]]
      as CFDictionary, &p)
  return p!
}
Task {
  do {
    let a = AVURLAsset(
      url: URL(fileURLWithPath: path), options: [AVURLAssetOverrideMIMETypeKey: "video/mp4"])
    let vt = try await a.loadTracks(withMediaType: .video)
    let at = try await a.loadTracks(withMediaType: .audio)
    let vs: [String: Any] = [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
      kCVPixelBufferMetalCompatibilityKey as String: true,
    ]
    if !opt["stills"]!.isEmpty {
      let ci = CIContext()
      for s in opt["stills"]!.split(separator: ",") {
        let t0 = Double(s)!
        let r = try AVAssetReader(asset: a)
        let os = vt.map { AVAssetReaderTrackOutput(track: $0, outputSettings: vs) }
        os.forEach { r.add($0) }
        r.timeRange = CMTimeRange(
          start: CMTime(seconds: max(0, t0 - 0.35), preferredTimescale: 30000),
          duration: CMTime(seconds: 0.4, preferredTimescale: 30000))
        r.startReading()
        let o = mk()
        Dp = nil
        while let x = os[0].copyNextSampleBuffer(), let y = os[1].copyNextSampleBuffer(),
          let p = CMSampleBufferGetImageBuffer(x), let q = CMSampleBufferGetImageBuffer(y)
        { frame(p, q, o, CMSampleBufferGetPresentationTimeStamp(x).seconds) }
        try ci.writeJPEGRepresentation(
          of: CIImage(cvPixelBuffer: o), to: URL(fileURLWithPath: "\(out)_\(s).jpg"),
          colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!,
          options: [kCGImageDestinationLossyCompressionQuality as CIImageRepresentationOption: 0.9])
      }
      sem.signal()
      return
    }
    try? FileManager.default.removeItem(atPath: out)
    let T0 = Date()
    let st = num("start")
    let du = min(num("dur"), try await a.load(.duration).seconds - st)
    let r = try AVAssetReader(asset: a)
    let os = vt.map { AVAssetReaderTrackOutput(track: $0, outputSettings: vs) }
    os.forEach {
      $0.alwaysCopiesSampleData = false
      r.add($0)
    }
    r.timeRange = CMTimeRange(
      start: CMTime(seconds: st, preferredTimescale: 30000),
      duration: CMTime(seconds: du, preferredTimescale: 30000))
    let r2 = try AVAssetReader(asset: a)
    let ao = AVAssetReaderTrackOutput(track: at[0], outputSettings: nil)
    r2.add(ao)
    r2.timeRange = r.timeRange
    let w = try AVAssetWriter(outputURL: URL(fileURLWithPath: out), fileType: .mp4)
    let vi = AVAssetWriterInput(
      mediaType: .video,
      outputSettings: [
        AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: OW, AVVideoHeightKey: OH,
        AVVideoColorPropertiesKey: [
          AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
          AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
          AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
        ],
        AVVideoCompressionPropertiesKey: [
          AVVideoAverageBitRateKey: Int(num("mbps") * 1e6),
          AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
        ],
      ])
    let ai = AVAssetWriterInput(
      mediaType: .audio, outputSettings: nil,
      sourceFormatHint: try await at[0].load(.formatDescriptions)[0])
    vi.expectsMediaDataInRealTime = false
    w.add(vi)
    w.add(ai)
    let ad = AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: vi,
      sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: OW, kCVPixelBufferHeightKey as String: OH,
        kCVPixelBufferMetalCompatibilityKey as String: true,
        kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any],
      ])
    w.startWriting()
    w.startSession(atSourceTime: CMTime(seconds: st, preferredTimescale: 30000))
    r.startReading()
    r2.startReading()
    var c = 0
    var aDone = false
    func pumpA() {
      while !aDone && ai.isReadyForMoreMediaData {
        if let b = ao.copyNextSampleBuffer() {
          ai.append(b)
        } else {
          ai.markAsFinished()
          aDone = true
        }
      }
    }
    while true {
      let more: Bool = autoreleasepool {
        guard let x = os[0].copyNextSampleBuffer(), let y = os[1].copyNextSampleBuffer(),
          let p = CMSampleBufferGetImageBuffer(x), let q = CMSampleBufferGetImageBuffer(y)
        else { return false }
        let pt = CMSampleBufferGetPresentationTimeStamp(x)
        var o: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(nil, ad.pixelBufferPool!, &o)
        CVBufferSetAttachment(
          o!, kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_ITU_R_709_2,
          .shouldPropagate)
        CVBufferSetAttachment(
          o!, kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2,
          .shouldPropagate)
        frame(p, q, o!, pt.seconds)
        pumpA()
        while !vi.isReadyForMoreMediaData {
          pumpA()
          usleep(500)
        }
        ad.append(o!, withPresentationTime: pt)
        c += 1
        return true
      }
      if !more { break }
    }
    vi.markAsFinished()
    while !aDone {
      pumpA()
      usleep(500)
    }
    await w.finishWriting()
    let el = Date().timeIntervalSince(T0)
    print(
      out.split(separator: "/").last!, "frames", c, "status", w.status.rawValue, w.error ?? "",
      "took",
      String(format: "%.1fs = %.1fs per minute of footage", el, el / (Double(c) / 29.97) * 60),
      "seam match", String(format: "%.2f", conf / max(1, confN)))
  } catch { print(error) }
  sem.signal()
}
sem.wait()
