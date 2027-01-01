import Foundation
import simd

/// How the two lenses' pictures are brought together at each degree around the ring where they meet.
struct SeamMatch {
  /// Near things appear shifted between the lenses, by this many degrees across the seam.
  var shifts: [Float]
  /// Brightness and colour difference between the lenses, as a logarithm.
  var colours: [SIMD3<Float>]
  /// Half the width of the blend, in degrees.
  var blends: [Float]
}

/// Finds the seam match for each frame. It leans on the frame before, or the seam would flicker.
struct SeamMatcher {
  static let degrees = 360
  static let shiftSteps = 56
  static let ringColumns = 1440
  static let ringRows = 97
  private static let stepSize: Float = 0.125
  /// The first shift is -1 degree.
  private static let zeroStep = 8

  private var previous: (match: SeamMatch, time: Double, bodyToLevel: Matrix)?

  /// - likeness: how alike the lenses' views are, for each shift and then each degree
  /// - ring: both lenses' views, for each lens, row and column
  mutating func match(
    likeness: UnsafePointer<Float>, ring: UnsafePointer<SIMD4<Float>>, time: Double, bodyToLevel: Matrix
  ) -> SeamMatch {
    let before = previous.flatMap { last -> SeamMatch? in
      guard abs(time - last.time) < 0.1 else { return nil }
      return Self.turned(last.match, by: bodyToLevel.transpose * last.bodyToLevel)
    }
    var shifts = Self.findShifts(likeness, before: before?.shifts)
    var colours = Self.findColours(ring, shifts: shifts)
    var blends = Self.findBlends(likeness, shifts: shifts)
    if let before {
      for i in 0..<Self.degrees {
        shifts[i] = before.shifts[i] + 0.35 * (shifts[i] - before.shifts[i])
        colours[i] = before.colours[i] + 0.12 * (colours[i] - before.colours[i])
        blends[i] = before.blends[i] + 0.2 * (blends[i] - before.blends[i])
      }
    }
    let match = SeamMatch(shifts: shifts, colours: colours, blends: blends)
    previous = (match, time, bodyToLevel)
    return match
  }

  /// What is near stays where it is in the world, so its shift moves around the ring as the camera turns.
  private static func turned(_ match: SeamMatch, by turn: Matrix) -> SeamMatch {
    let angle = atan2(turn[0].y - turn[1].x, turn[0].x + turn[1].y) * 180 / .pi
    var result = match
    for i in 0..<degrees {
      let position = (Double(i) - angle + 720).truncatingRemainder(dividingBy: 360)
      let from = Int(position) % degrees
      let part = Float(position - floor(position))
      result.shifts[i] = match.shifts[from] * (1 - part) + match.shifts[(from + 1) % degrees] * part
    }
    return result
  }

  /// The smoothest path of good shifts around the ring (Viterbi).
  private static func findShifts(_ likeness: UnsafePointer<Float>, before: [Float]?) -> [Float] {
    // Two laps, of which the middle one is used, so that the ends meet.
    let laps = 2 * degrees
    var costs = [Float](repeating: 0, count: shiftSteps)
    var cameFrom = [UInt8](repeating: 0, count: laps * shiftSteps)
    var next = costs
    for a in 0..<laps {
      let i = a % degrees
      var lowest = Float.infinity
      for step in 0..<shiftSteps {
        var best = Float.infinity
        for other in max(0, step - 5)...min(shiftSteps - 1, step + 5) {
          let cost = costs[other] + 0.1 * Float(abs(other - step))
          if cost < best {
            best = cost
            cameFrom[a * shiftSteps + step] = UInt8(other)
          }
        }
        let shift = Float(step - zeroStep) * stepSize
        let pull = before.map { 0.25 * min(2, abs(shift - $0[i])) } ?? 0.02 * abs(shift - 0.3)
        next[step] = best + 1 - likeness[step * degrees + i] + pull
        lowest = min(lowest, next[step])
      }
      for step in 0..<shiftSteps { costs[step] = next[step] - lowest }
    }
    var step = costs.indices.min { costs[$0] < costs[$1] } ?? zeroStep
    var shifts = [Float](repeating: 0, count: degrees)
    for a in stride(from: laps - 1, through: degrees / 2, by: -1) {
      if a < degrees * 3 / 2 { shifts[a % degrees] = Float(step - zeroStep) * stepSize }
      step = Int(cameFrom[a * shiftSteps + step])
    }
    return aroundRing(shifts, reach: 3) { near in near.reduce(0, +) / Float(near.count) }
  }

  private static func findColours(_ ring: UnsafePointer<SIMD4<Float>>, shifts: [Float]) -> [SIMD3<Float>] {
    let secondLens = ringColumns * ringRows
    let differences = (0..<degrees).map { i -> SIMD3<Float> in
      var first = SIMD3<Float>(repeating: 0.02)
      var second = first
      let shift = Int((shifts[i] / stepSize).rounded())
      let column = i * ringColumns / degrees
      for j in stride(from: -10, through: 10, by: 4) {
        let a = ring[row(48 + j + shift / 2) * ringColumns + column]
        let b = ring[secondLens + row(48 + j - (shift - shift / 2)) * ringColumns + column]
        if a.w * b.w > 0.5 {
          first += SIMD3(a.x, a.y, a.z)
          second += SIMD3(b.x, b.y, b.z)
        }
      }
      let ratio = second / first
      return simd_clamp(
        SIMD3(log(ratio.x), log(ratio.y), log(ratio.z)), SIMD3(repeating: -0.7), SIMD3(repeating: 0.7))
    }
    let reach = 20
    return aroundRing(differences, reach: reach) { near in
      var sum = SIMD3<Float>.zero
      for (j, value) in near.enumerated() { sum += value * Float(reach + 1 - abs(j - reach)) }
      return sum / Float((reach + 1) * (reach + 1))
    }
  }

  private static func row(_ index: Int) -> Int { max(0, min(ringRows - 1, index)) }

  /// Narrow where there is detail to line up. Wide where there is none, or a dark sky shows a faint edge.
  private static func findBlends(_ likeness: UnsafePointer<Float>, shifts: [Float]) -> [Float] {
    let found = (0..<degrees).map { i -> Float in
      let step = max(0, min(shiftSteps - 1, Int((shifts[i] / stepSize).rounded()) + zeroStep))
      return likeness[step * degrees + i]
    }
    let widths = aroundRing(found, reach: 5) { near -> Float in
      let detail = max(0, min(1, ((near.max() ?? 0) - 0.25) / 0.35))
      return 3.6 - (3.6 - 0.7) * detail
    }
    return aroundRing(widths, reach: 5) { near in near.reduce(0, +) / Float(near.count) }
  }

  private static func aroundRing<T>(_ values: [T], reach: Int, combine: (ArraySlice<T>) -> T) -> [T] {
    let wrapped = Array(values.suffix(reach)) + values + Array(values.prefix(reach))
    return values.indices.map { i in
      combine(wrapped[i...(i + 2 * reach)])
    }
  }
}
