import AVFoundation
import Foundation
import simd

setbuf(stdout, nil)
let path = CommandLine.arguments[1]
let M = Meta(path)
let L0 = lenses(M.offset)
let W = 1920
let S = 3840.0 / Double(W)
let bursts = (0..<12).map { 3.0 + Double($0) * 5.4 }
let NB = 10
struct Im {
  var t: Double
  var d: [UInt8]
}
func burst(_ s: Double, _ k: Int) async throws -> [Im] {
  let a = AVURLAsset(
    url: URL(fileURLWithPath: path), options: [AVURLAssetOverrideMIMETypeKey: "video/mp4"])
  let t = try await a.loadTracks(withMediaType: .video)[k]
  let i0 = Int((s * 29.97003).rounded())
  let r = try AVAssetReader(asset: a)
  let o = AVAssetReaderTrackOutput(
    track: t,
    outputSettings: [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
      kCVPixelBufferWidthKey as String: W, kCVPixelBufferHeightKey as String: W,
    ])
  r.add(o)
  r.timeRange = CMTimeRange(
    start: CMTime(seconds: Double(i0) / 29.97003 - 0.001, preferredTimescale: 600000),
    duration: CMTime(seconds: Double(NB + 2) / 29.97, preferredTimescale: 600000))
  r.startReading()
  var out: [Im] = []
  while out.count < NB, let b = o.copyNextSampleBuffer() {
    guard let p = CMSampleBufferGetImageBuffer(b) else { continue }
    let fi = Int((CMSampleBufferGetPresentationTimeStamp(b).seconds * 29.97003).rounded())
    if fi < i0 { continue }
    CVPixelBufferLockBaseAddress(p, .readOnly)
    let bp = CVPixelBufferGetBaseAddressOfPlane(p, 0)!
    let st = CVPixelBufferGetBytesPerRowOfPlane(p, 0)
    var d = [UInt8](repeating: 0, count: W * W)
    d.withUnsafeMutableBytes { q in
      for y in 0..<W { memcpy(q.baseAddress! + y * W, bp + y * st, W) }
    }
    CVPixelBufferUnlockBaseAddress(p, .readOnly)
    out.append(Im(t: Double(fi) / 29.97003, d: d))
  }
  return out
}
let P = M3(rows: [D3(0, 0, 1), D3(1, 0, 0), D3(0, 1, 0)])
var Q0: [Q] = [Q(ix: 0, iy: 0, iz: 0, r: 1)]
for i in 1..<M.gt.count {
  Q0.append(
    (Q0[i - 1] * expm(P * ((M.gyr[i] + M.gyr[i - 1]) * 0.5) * (M.gt[i] - M.gt[i - 1]))).normalized)
}
func at(_ t: Double) -> Q {
  let f = max(
    0, min(Double(Q0.count - 2), (t - M.gt[0]) * Double(Q0.count - 1) / (M.gt.last! - M.gt[0])))
  let i = Int(f)
  return simd_slerp(Q0[i], Q0[i + 1], f - Double(i))
}
// params: per lens [dlogf, dcx, dcy, dk1] *2 =0..7, lens1 rel rot deg 8..10, imu misalign deg 11..13, tau 14, rs 15
typealias V = [Double]
func lens(_ x: V, _ k: Int) -> Lens {
  var l = L0[k]
  l.fx *= exp(x[4 * k])
  l.fy *= exp(x[4 * k])
  l.cx += x[4 * k + 1]
  l.cy += x[4 * k + 2]
  l.k[0] += x[4 * k + 3]
  return l
}
let flip = M3(diagonal: D3(-1, 1, -1))
struct Mod {
  var l: [Lens]
  var c2b: [M3]
  var mis: M3
  var tau: Double
  var rs: Double
  init(_ x: V) {
    l = [lens(x, 0), lens(x, 1)]
    c2b = [matrix_identity_double3x3, flip * M3(expm(D3(x[8], x[9], x[10]) * .pi / 180))]
    mis = M3(expm(D3(x[11], x[12], x[13]) * .pi / 180))
    tau = x[14]
    rs = x[15]
  }
  func unproj(_ k: Int, _ p: SIMD2<Double>) -> D3 {
    var th = simd_length(p - SIMD2(l[k].cx, l[k].cy)) / 1190
    var ph = atan2(p.y - l[k].cy, p.x - l[k].cx)
    func f(_ a: Double, _ b: Double) -> SIMD2<Double> {
      l[k].proj(D3(sin(a) * cos(b), sin(a) * sin(b), cos(a)))
    }
    for _ in 0..<6 {
      let e = f(th, ph) - p
      let h = 1e-5
      let da = (f(th + h, ph) - e - p) / h
      let db = (f(th, ph + h) - e - p) / h
      let dt = da.x * db.y - da.y * db.x
      if abs(dt) < 1e-6 { break }
      th -= (e.x * db.y - e.y * db.x) / dt
      ph -= (da.x * e.y - da.y * e.x) / dt
    }
    return D3(sin(th) * cos(ph), sin(th) * sin(ph), cos(th))
  }
  func world(_ k: Int, _ p: SIMD2<Double>, _ t: Double) -> D3 {
    at(t + tau + (p.y / 3840 - 0.5) * rs).act(mis.transpose * (c2b[k] * unproj(k, p)))
  }
  func image(_ k: Int, _ w: D3, _ t: Double) -> (SIMD2<Double>, Double) {
    var v = c2b[k].transpose * (mis * at(t + tau).inverse.act(w))
    var p = l[k].proj(v)
    for _ in 0..<2 {
      v = c2b[k].transpose * (mis * at(t + tau + (p.y / 3840 - 0.5) * rs).inverse.act(w))
      p = l[k].proj(v)
    }
    return (p, v.z / simd_length(v))
  }
}
struct Ma {
  var ka: Int, pa: SIMD2<Double>, ta: Double, kb: Int, pb: SIMD2<Double>, tb: Double, c: Double
}
let HP = 9
let N = 2 * HP + 1
let STEP = 0.0032  // rad per patch px
func smp(_ d: UnsafePointer<UInt8>, _ p: SIMD2<Double>) -> Float {
  let x = p.x / S - 0.25
  let y = p.y / S - 0.25
  if x < 2 || y < 2 || x > Double(W - 4) || y > Double(W - 4) { return .nan }
  let xi = Int(x)
  let yi = Int(y)
  let fx = Float(x - Double(xi))
  let fy = Float(y - Double(yi))
  let q = yi * W + xi
  return (Float(d[q]) * (1 - fx) + Float(d[q + 1]) * fx) * (1 - fy)
    + (Float(d[q + W]) * (1 - fx) + Float(d[q + W + 1]) * fx) * fy
}
func basis(_ w: D3) -> (D3, D3) {
  let u = simd_normalize(simd_cross(abs(w.y) < 0.9 ? D3(0, 1, 0) : D3(1, 0, 0), w))
  return (u, simd_cross(w, u))
}
func patch(_ m: Mod, _ im: Im, _ k: Int, _ w: D3, _ h: Int) -> [Float] {
  let (u, v) = basis(w)
  var o: [Float] = []
  o.reserveCapacity((2 * h + 1) * (2 * h + 1))
  im.d.withUnsafeBufferPointer { b in
    for j in -h...h {
      for i in -h...h {
        let (p, z) = m.image(k, w + STEP * (Double(i) * u + Double(j) * v), im.t)
        let s = z < -0.17 ? Float.nan : smp(b.baseAddress!, p)
        o.append(s.isNaN ? s : log(s + 10))
      }
    }
  }
  return o
}
func matchAll(_ x: V, _ sets: [[[Im]]], _ R: Int) -> [Ma] {
  let m = Mod(x)
  var res = [[Ma]](repeating: [], count: sets.count)
  let lock = NSLock()
  DispatchQueue.concurrentPerform(iterations: sets.count) { bi in
    var out: [Ma] = []
    let st = sets[bi]
    for (ka, ia, kb, ib) in [
      (0, 0, 0, 5), (1, 0, 1, 5), (0, 0, 1, 0), (1, 4, 0, 4), (0, 2, 1, 8), (1, 2, 0, 8),
      (0, 3, 0, 9), (1, 3, 1, 9),
    ] {
      let A = st[ka][ia]
      let B = st[kb][ib]
      let cross = ka != kb
      for n in 0..<(cross ? 500 : 350) {
        let g = Double(n) * 2.399963
        let th = cross ? 1.50 + 0.16 * Double(n % 25) / 25 : 0.5 + 1.1 * Double(n % 50) / 50
        let pa = m.l[ka].proj(D3(sin(th) * cos(g), sin(th) * sin(g), cos(th)))
        if pa.x < 40 || pa.y < 40 || pa.x > 3800 || pa.y > 3800 { continue }
        let w = m.world(ka, pa, A.t)
        let a = patch(m, A, ka, w, HP)
        if a.contains(where: { $0.isNaN }) { continue }
        let mean = a.reduce(0, +) / Float(a.count)
        let va = a.map { ($0 - mean) * ($0 - mean) }.reduce(0, +) / Float(a.count)
        if va < 0.006 { continue }
        // corner-ness
        var xx: Float = 0
        var yy: Float = 0
        var xy: Float = 0
        for j in 1..<N - 1 {
          for i in 1..<N - 1 {
            let gx = a[j * N + i + 1] - a[j * N + i - 1]
            let gy = a[(j + 1) * N + i] - a[(j - 1) * N + i]
            xx += gx * gx
            yy += gy * gy
            xy += gx * gy
          }
        }
        let tr = xx + yy
        let de = xx * yy - xy * xy
        let mn = (tr - sqrt(max(0, tr * tr - 4 * de))) / 2
        if mn < 0.15 * tr || mn < 0.25 { continue }
        let H = HP + R
        let NN = 2 * H + 1
        let b = patch(m, B, kb, w, H)
        var sc = [Double](repeating: -1, count: (2 * R + 1) * (2 * R + 1))
        var best = (-1.0, 0, 0)
        for dy in -R...R {
          for dx in -R...R {
            var s = 0.0
            var ss = 0.0
            var sa = 0.0
            var bad = false
            for j in 0..<N {
              let row = (j + R + dy) * NN + R + dx
              for i in 0..<N {
                let q = b[row + i]
                if q.isNaN {
                  bad = true
                  break
                }
                let d = Double(q)
                s += d
                ss += d * d
                sa += d * Double(a[j * N + i] - mean)
              }
              if bad { break }
            }
            if bad { continue }
            let nn = Double(N * N)
            let vb = ss / nn - s * s / nn / nn
            if vb < 0.002 { continue }
            let c = sa / nn / sqrt(vb * Double(va))
            sc[(dy + R) * (2 * R + 1) + dx + R] = c
            if c > best.0 { best = (c, dx, dy) }
          }
        }
        if best.0 < 0.86 || abs(best.1) >= R || abs(best.2) >= R { continue }
        var second = -1.0
        for dy in -R...R {
          for dx in -R...R {
            if abs(dx - best.1) > 4 || abs(dy - best.2) > 4 {
              second = max(second, sc[(dy + R) * (2 * R + 1) + dx + R])
            }
          }
        }
        if second > best.0 - 0.08 { continue }
        func cc(_ dx: Int, _ dy: Int) -> Double {
          sc[(best.2 + dy + R) * (2 * R + 1) + best.1 + dx + R]
        }
        func sub(_ l: Double, _ r: Double) -> Double {
          let d = l - 2 * best.0 + r
          return d < 0 && l > 0 && r > 0 ? max(-0.5, min(0.5, 0.5 * (l - r) / d)) : 0
        }
        let (u, v) = basis(w)
        let wb =
          w + STEP
          * ((Double(best.1) + sub(cc(-1, 0), cc(1, 0))) * u
            + (Double(best.2) + sub(cc(0, -1), cc(0, 1))) * v)
        out.append(
          Ma(ka: ka, pa: pa, ta: A.t, kb: kb, pb: m.image(kb, wb, B.t).0, tb: B.t, c: best.0))
      }
    }
    lock.lock()
    res[bi] = out
    lock.unlock()
  }
  return res.flatMap { $0 }
}
func resid(_ x: V, _ ms: [Ma]) -> [SIMD2<Double>] {
  let m = Mod(x)
  return ms.map { q in
    let a = m.world(q.ka, q.pa, q.ta)
    let b = m.world(q.kb, q.pb, q.tb)
    let (u, v) = basis(simd_normalize(a))
    let d = (b - a) * 180 / Double.pi
    return SIMD2(simd_dot(d, u), simd_dot(d, v))
  }
}
let prior: [Double] = [0.05, 30, 30, 0.3, 0.05, 30, 30, 0.3, 3, 3, 3, 3, 3, 3, 0.02, 0.005]
func solve(_ x0: V, _ ms: [Ma], _ sig: Double) -> V {
  var x = x0
  let n = x.count
  let xp = x0R
  for _ in 0..<12 {
    let r = resid(x, ms)
    var A = [[Double]](repeating: [Double](repeating: 0, count: n + 1), count: n)
    let w = r.map { 1 / (1 + simd_length_squared($0) / (sig * sig)) }
    var J = [[SIMD2<Double>]](repeating: [], count: n)
    DispatchQueue.concurrentPerform(iterations: n) { i in
      var y = x
      let h = prior[i] * 1e-3
      y[i] += h
      let q = resid(y, ms)
      let c = zip(q, r).map { ($0 - $1) / h }
      lk.lock()
      J[i] = c
      lk.unlock()
    }
    for i in 0..<n {
      for j in 0...i {
        var s = 0.0
        for k in 0..<r.count { s += w[k] * simd_dot(J[i][k], J[j][k]) }
        A[i][j] = s
        A[j][i] = s
      }
      var s = 0.0
      for k in 0..<r.count { s -= w[k] * simd_dot(J[i][k], r[k]) }
      let pw = sig * sig / (prior[i] * prior[i])
      A[i][i] += pw
      A[i][n] = s - pw * (x[i] - xp[i])
    }
    for i in 0..<n {
      var p = i
      for k in i..<n { if abs(A[k][i]) > abs(A[p][i]) { p = k } }
      A.swapAt(i, p)
      for k in 0..<n where k != i {
        let f = A[k][i] / A[i][i]
        for c in i...n { A[k][c] -= f * A[i][c] }
      }
    }
    for i in 0..<n { x[i] += A[i][n] / A[i][i] }
  }
  return x
}
let lk = NSLock()
let x0R: V = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -0.040, 0.0308]
func stats(_ x: V, _ ms: [Ma], _ tag: String) {
  let r = resid(x, ms).map { simd_length($0) }
  func md(_ f: (Ma) -> Bool) -> String {
    let s = zip(ms, r).filter { f($0.0) }.map { $0.1 }.sorted()
    return s.isEmpty
      ? "-"
      : String(
        format: "n=%d p25 %.3f med %.3f p75 %.3f", s.count, s[s.count / 4], s[s.count / 2],
        s[s.count * 3 / 4])
  }
  print(
    tag, "| L0", md { $0.ka == 0 && $0.kb == 0 }, "| L1", md { $0.ka == 1 && $0.kb == 1 },
    "| cross", md { $0.ka != $0.kb })
}
let sem = DispatchSemaphore(value: 0)
Task {
  do {
    var sets: [[[Im]]] = []
    for s in bursts {
      async let a = burst(s, 0)
      async let b = burst(s, 1)
      sets.append([try await a, try await b])
    }
    print("decoded")
    var x = x0R
    for (it, (R, sig)) in [(30, 0.8), (14, 0.4), (10, 0.25), (10, 0.2)].enumerated() {
      let ms = matchAll(x, sets, R)
      stats(x, ms, "it\(it) before")
      x = solve(x, ms, sig)
      stats(x, ms, "it\(it) after")
      print(x.map { String(format: "%.4f", $0) }.joined(separator: ", "))
      if it == 3 {  // hold-out check: fit on even bursts, test on odd
        let half = ms.filter { Int(($0.ta - 3) / 5.4 + 0.2) % 2 == 0 }
        let oth = ms.filter { Int(($0.ta - 3) / 5.4 + 0.2) % 2 == 1 }
        let y = solve(x0R, half, 0.4)
        let y2 = solve(y, half, 0.2)
        stats(y2, half, "even-fit on even")
        stats(y2, oth, "even-fit on odd")
        print(y2.map { String(format: "%.4f", $0) }.joined(separator: ", "))
      }
    }
  } catch { print(error) }
  sem.signal()
}
sem.wait()
