import Foundation
import simd

/// Works out how the camera was held at any time, so that the picture can be steadied and levelled.
/// The level frame is x right, y down, z ahead.
struct Steadiness {
  /// The motion samples run this much ahead of the video's clock, in seconds.
  private static let timeOffset = -0.0079
  private static let down = Vector(0, 1, 0)

  private let start: Double
  private let samplesPerSecond: Double
  private let bodyToLevel: [Rotation]
  private let headings: [Double]

  init(_ trailer: Trailer) {
    let count = trailer.times.count
    start = trailer.times[0]
    samplesPerSecond = Double(count - 1) / (trailer.times[count - 1] - trailer.times[0])

    // Adding up the turn rates gives an orientation that is smooth but slowly drifts.
    var drifting = [Rotation(ix: 0, iy: 0, iz: 0, r: 1)]
    drifting.reserveCapacity(count)
    for i in 1..<count {
      let rate = (trailer.turnRates[i] + trailer.turnRates[i - 1]) / 2
      let step = rotation(sensorToBody * rate * (trailer.times[i] - trailer.times[i - 1]))
      drifting.append((drifting[i - 1] * step).normalized)
    }
    // Averaged over a second or so, acceleration points up. That takes the drift out again.
    let up = smoothed(
      (0..<count).map { drifting[$0].act(sensorToBody * trailer.accelerations[$0]) },
      samples: Int(1.5 * samplesPerSecond))
    let middle = simd_quatd(from: simd_normalize(-up[count / 2]), to: Self.down)
    bodyToLevel = (0..<count).map { i in
      let almostDown = middle.act(simd_normalize(-up[i]))
      return (simd_quatd(from: almostDown, to: Self.down) * middle * drifting[i]).normalized
    }
    headings = Self.followHeading(bodyToLevel, samplesPerSecond: samplesPerSecond)
  }

  /// The rotation from the camera's body to the level frame, at a time in the video.
  func bodyToLevel(at time: Double) -> Matrix {
    let (i, part) = sample(at: time)
    return Matrix(simd_slerp(bodyToLevel[i], bodyToLevel[i + 1], part))
  }

  /// Where the camera was heading, in radians to the right, smoothed so that the view doesn't sway.
  func heading(at time: Double) -> Double {
    let (i, part) = sample(at: time)
    return headings[i] + (headings[i + 1] - headings[i]) * part
  }

  private func sample(at time: Double) -> (index: Int, part: Double) {
    let position = (time + Self.timeOffset - start) * samplesPerSecond
    let clamped = max(0, min(Double(bodyToLevel.count) - 1.000001, position))
    return (Int(clamped), clamped - floor(clamped))
  }

  /// Ahead is the way the selfie stick points, away from the person holding it. A stick held upright
  /// points nowhere, so the heading follows the camera's turns and is only pulled towards the stick's
  /// direction as far as the stick leans over.
  private static func followHeading(_ orientations: [Rotation], samplesPerSecond: Double) -> [Double] {
    let pull = 1 / (1.0 * samplesPerSecond)
    let stick = Vector(0, -1, 0)
    func heading(_ v: Vector) -> Double { atan2(v.x, v.z) }

    let first = orientations[0].act(stick)
    let leansOver = hypot(first.x, first.z) > 0.2
    var current = heading(leansOver ? first : orientations[0].act(Vector(0, 0, 1)))
    var headings = [current]
    headings.reserveCapacity(orientations.count)
    for i in 1..<orientations.count {
      let step = orientations[i] * orientations[i - 1].inverse
      current += 2 * atan(step.imag.y / step.real)
      let ahead = orientations[i].act(stick)
      let lean = ahead.x * ahead.x + ahead.z * ahead.z
      current += pull * lean * remainder(heading(ahead) - current, 2 * .pi)
      headings.append(current)
    }
    return smoothed(headings.map { Vector($0, 0, 0) }, samples: Int(1.2 * samplesPerSecond)).map(\.x)
  }
}

/// Three running averages in a row, which is close to a Gaussian and doesn't lag.
private func smoothed(_ values: [Vector], samples: Int) -> [Vector] {
  var result = values
  for _ in 0..<3 {
    var sums = [Vector.zero]
    sums.reserveCapacity(result.count + 1)
    for value in result { sums.append(sums[sums.count - 1] + value) }
    for i in result.indices {
      let from = max(0, i - samples)
      let to = min(result.count, i + samples + 1)
      result[i] = (sums[to] - sums[from]) / Double(to - from)
    }
  }
  return result
}
