import AVFoundation
import Foundation
import simd

typealias D3 = SIMD3<Double>
typealias M3 = simd_double3x3
typealias Q = simd_quatd
struct Meta {
  var data: Data
  var recs: [Int: Data] = [:]
  var offset = ""
  var firstTs = 0.0
  var rs = 0.0
  var gt: [Double] = [], acc: [D3] = [], gyr: [D3] = []
  var ft: [Double] = [], expo: [Double] = []
  init(_ path: String) {
    data = try! Data(contentsOf: URL(fileURLWithPath: path), options: .alwaysMapped)
    let n = data.count
    func u32(_ p: Int) -> Int {
      data.withUnsafeBytes { Int($0.loadUnaligned(fromByteOffset: p, as: UInt32.self)) }
    }
    let base = n - u32(n - 40)
    let ix = n - 78 - 250
    for i in 0..<25 {
      let p = ix + i * 10
      let id = Int(data[p])
      let s = u32(p + 2)
      let o = u32(p + 6)
      if s > 0 { recs[id] = data.subdata(in: base + o..<base + o + s) }
    }
    let m = recs[1]!
    var p = 0
    func vi() -> UInt64 {
      var r: UInt64 = 0
      var s: UInt64 = 0
      while true {
        let c = m[p]
        p += 1
        r |= UInt64(c & 127) << s
        s += 7
        if c < 128 { return r }
      }
    }
    while p < m.count {
      let k = vi()
      let w = k & 7
      let f = k >> 3
      switch w {
      case 0:
        let v = vi()
        if f == 24 { firstTs = Double(v) }
      case 1:
        let v = m.withUnsafeBytes { $0.loadUnaligned(fromByteOffset: p, as: Double.self) }
        p += 8
        if f == 25 { rs = v }
      case 5: p += 4
      default:
        let l = Int(vi())
        if f == 56 { offset = String(data: m[p..<p + l], encoding: .utf8)! }
        p += l
      }
    }
    recs[3]!.withUnsafeBytes { b in
      for i in 0..<b.count / 20 {
        let q = i * 20
        gt.append((Double(b.loadUnaligned(fromByteOffset: q, as: UInt64.self)) - firstTs) * 1e-6)
        func v(_ k: Int) -> Double {
          (Double(b.loadUnaligned(fromByteOffset: q + 8 + 2 * k, as: UInt16.self)) - 32768) / 32768
        }
        acc.append(D3(v(0), v(1), v(2)) * 32)
        gyr.append(D3(v(3), v(4), v(5)) * 2000 * .pi / 180)
      }
    }
    recs[4]!.withUnsafeBytes { b in
      for i in 0..<b.count / 16 {
        let t = (Double(b.loadUnaligned(fromByteOffset: i * 16, as: UInt64.self)) - firstTs) * 1e-6
        if t > -0.001 {
          ft.append(t)
          expo.append(b.loadUnaligned(fromByteOffset: i * 16 + 8, as: Double.self))
        }
      }
    }
  }
}
struct Lens {
  var xi = 0.0, fx = 0.0, fy = 0.0, cx = 0.0, cy = 0.0, yaw = 0.0, pitch = 0.0, roll = 0.0
  var t = D3(0, 0, 0)
  var k = [0.0, 0, 0], p = [0.0, 0]
  // ray in lens frame (x right,y down,z fwd) -> pixel in 3840 image
  func proj(_ v: D3) -> SIMD2<Double> {
    let n = simd_normalize(v)
    let x = n.x / (n.z + xi)
    let y = n.y / (n.z + xi)
    let r = x * x + y * y
    let g = 1 + r * (k[0] + r * (k[1] + r * k[2]))
    return .init(
      fx * (x * g + 2 * p[0] * x * y + p[1] * (r + 2 * x * x)) + cx,
      fy * (y * g + 2 * p[1] * x * y + p[0] * (r + 2 * y * y)) + cy)
  }
}
func lenses(_ s: String) -> [Lens] {
  let a = s.split(separator: "_").map { Double($0)! }
  let sc = 3840.0 / 5632.0
  return (0..<2).map { i in
    let b = Array(a[(1 + i * 19)..<(20 + i * 19)])
    var l = Lens()
    l.xi = b[0]
    l.fx = b[1] * sc
    l.fy = b[2] * sc
    l.cx = (b[3] - Double(i) * 8000 - 4000) * sc + 1920
    l.cy = (b[4] - 3000) * sc + 1920
    l.yaw = b[5]
    l.pitch = b[6]
    l.roll = b[7]
    l.t = D3(b[8], b[9], b[10])
    l.k = [b[11], b[12], b[13]]
    l.p = [b[14], b[15]]
    return l
  }
}
func expm(_ w: D3) -> Q {
  let a = simd_length(w)
  return a < 1e-12 ? Q(ix: 0, iy: 0, iz: 0, r: 1) : Q(angle: a, axis: w / a)
}
func perms(_ improper: Bool = false) -> [M3] {
  var r: [M3] = []
  for p in [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] {
    for s in 0..<8 {
      var rows = [D3(), D3(), D3()]
      for i in 0..<3 { rows[i][p[i]] = (s >> i) & 1 == 0 ? 1 : -1 }
      let m = M3(rows: rows)
      if improper || m.determinant > 0 { r.append(m) }
    }
  }
  return r
}
