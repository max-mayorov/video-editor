import Foundation
import simd

/// One fisheye lens: where a direction lands in its picture, and how the lens sits in the camera.
/// Directions are x right, y down, z out of the lens. The body frame is the first lens's frame.
struct Lens {
  var xi: Double
  var focal: SIMD2<Double>
  var center: SIMD2<Double>
  var radial: Vector
  var tangential: SIMD2<Double>
  var toBody: Matrix

  /// Where a direction in this lens's own frame lands, in pixels.
  func project(_ direction: Vector) -> SIMD2<Double> {
    let v = simd_normalize(direction)
    let m = SIMD2(v.x, v.y) / (v.z + xi)
    let r2 = simd_length_squared(m)
    let g = 1 + r2 * (radial.x + r2 * (radial.y + r2 * radial.z))
    let bend = SIMD2(
      2 * tangential.x * m.x * m.y + tangential.y * (r2 + 2 * m.x * m.x),
      2 * tangential.y * m.x * m.y + tangential.x * (r2 + 2 * m.y * m.y))
    return focal * (m * g + bend) + center
  }
}

/// What the stitching test measured on top of the factory values, for one X4.
/// Use them as one set. docs/research/x4-stitching.md has the details.
private struct Correction {
  let focal: Double
  /// In pixels of a 3840-pixel picture.
  let center: SIMD2<Double>
  let radial: Double
}

private let corrections = [
  Correction(focal: 0.0283, center: SIMD2(4.3168, -0.5745), radial: -0.0654),
  Correction(focal: 0.0601, center: SIMD2(-11.3103, 14.0606), radial: -0.1484),
]
private let secondLensToFirst = turn(degrees: Vector(-0.5234, 0.2876, 0.5269))

/// Turns a motion sensor direction into a body direction.
let sensorToBody =
  turn(degrees: Vector(0.1807, 0.4462, -0.4073))
  * Matrix(rows: [Vector(0, 0, 1), Vector(1, 0, 0), Vector(0, 1, 0)])

/// Reads both lenses from the camera's factory values, for pictures of `size` by `size` pixels.
func readLenses(_ text: String, size: Double) throws -> [Lens] {
  let valuesPerLens = 19
  let values = text.split(separator: "_").compactMap { Double($0) }
  guard values.count >= 1 + 2 * valuesPerLens, values[0] == 2 else {
    throw StitcherError("The Recording's lens values can't be read")
  }
  // The values are for an 8000 x 6000 sensor per lens, and the picture is its middle 5632 pixels.
  let scale = size / 5632
  return (0..<2).map { index in
    let v = Array(values[(1 + index * valuesPerLens)...])
    let correction = corrections[index]
    return Lens(
      xi: v[0],
      focal: SIMD2(v[1], v[2]) * scale * exp(correction.focal),
      center: SIMD2(v[3] - 8000 * Double(index) - 4000, v[4] - 3000) * scale + size / 2
        + correction.center * size / 3840,
      radial: Vector(v[11] + correction.radial, v[12], v[13]),
      tangential: SIMD2(v[14], v[15]),
      toBody: index == 0
        ? matrix_identity_double3x3 : Matrix(diagonal: Vector(-1, 1, -1)) * secondLensToFirst)
  }
}

func rotation(_ vector: Vector) -> Rotation {
  let angle = simd_length(vector)
  return angle < 1e-12 ? Rotation(ix: 0, iy: 0, iz: 0, r: 1) : Rotation(angle: angle, axis: vector / angle)
}

private func turn(degrees vector: Vector) -> Matrix { Matrix(rotation(vector * .pi / 180)) }
