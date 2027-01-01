import CoreVideo
import Foundation
import Metal
import simd

/// Stitches pairs of fisheye frames into steady, level pictures of the whole sphere.
/// Give it the frames in order: the seam follows on from the frame before.
final class SphereRenderer {
  /// Seconds the sensors take to read from the top row to the bottom row.
  static let readoutTime = 0.0275
  private static let readoutSteps = 33

  // These two match the structs in Shaders.swift.
  private struct LensData {
    var xiFocalCenterX: SIMD4<Float>
    var centerYTangential: SIMD4<Float>
    var radial: SIMD4<Float>
    var fromBody: simd_float3x3
  }
  private static let frameDataLength =
    MemoryLayout<LensData>.stride * 2 + MemoryLayout<simd_float3x3>.stride * (readoutSteps + 1)
    + MemoryLayout<SIMD4<Float>>.stride

  private let lenses: [Lens]
  private let lensSize: Int
  private let steadiness: Steadiness
  private var seam = SeamMatcher()

  private let queue: MTLCommandQueue
  private let textures: CVMetalTextureCache
  private let sampleRing: MTLComputePipelineState
  private let compareRing: MTLComputePipelineState
  private let drawSphere: MTLComputePipelineState
  private let frameData: MTLBuffer
  private let ring: MTLBuffer
  private let likeness: MTLBuffer
  private let match: MTLBuffer
  private let blend: MTLBuffer

  init(lenses: [Lens], lensSize: Int, steadiness: Steadiness) throws {
    self.lenses = lenses
    self.lensSize = lensSize
    self.steadiness = steadiness

    guard let device = MTLCreateSystemDefaultDevice(), let queue = device.makeCommandQueue() else {
      throw StitcherError("This Mac's graphics processor can't be used")
    }
    self.queue = queue
    var cache: CVMetalTextureCache?
    CVMetalTextureCacheCreate(nil, nil, device, nil, &cache)
    guard let cache else { throw StitcherError("This Mac's graphics processor can't be used") }
    textures = cache

    let library = try device.makeLibrary(source: shaderSource, options: nil)
    func pipeline(_ name: String) throws -> MTLComputePipelineState {
      guard let function = library.makeFunction(name: name) else { throw StitcherError("Missing shader \(name)") }
      return try device.makeComputePipelineState(function: function)
    }
    sampleRing = try pipeline("sampleRing")
    compareRing = try pipeline("compareRing")
    drawSphere = try pipeline("drawSphere")

    func buffer(_ length: Int) throws -> MTLBuffer {
      guard let buffer = device.makeBuffer(length: length) else { throw StitcherError("There isn't enough memory") }
      return buffer
    }
    frameData = try buffer(Self.frameDataLength)
    ring = try buffer(SeamMatcher.ringColumns * SeamMatcher.ringRows * 2 * MemoryLayout<SIMD4<Float>>.stride)
    likeness = try buffer(SeamMatcher.degrees * SeamMatcher.shiftSteps * MemoryLayout<Float>.stride)
    match = try buffer(SeamMatcher.degrees * MemoryLayout<SIMD4<Float>>.stride)
    blend = try buffer(SeamMatcher.degrees * MemoryLayout<Float>.stride)
  }

  func render(_ frames: [CVPixelBuffer], at time: Double, into output: CVPixelBuffer) throws {
    // Core Video may reuse a texture as soon as its wrapper is gone, so these live until the end.
    let lensTextures = try frames.flatMap { frame in
      [try texture(frame, plane: 0, .r8Unorm), try texture(frame, plane: 1, .rg8Unorm)]
    }
    let outputTexture = try texture(output, plane: 0, .bgra8Unorm)
    writeFrameData(time: time, width: CVPixelBufferGetWidth(output), height: CVPixelBufferGetHeight(output))

    try run { encoder in
      for (i, texture) in lensTextures.enumerated() { encoder.setTexture(CVMetalTextureGetTexture(texture), index: i) }
      encoder.setBuffer(frameData, offset: 0, index: 0)
      encoder.setBuffer(ring, offset: 0, index: 1)
      dispatch(encoder, sampleRing, SeamMatcher.ringColumns, SeamMatcher.ringRows)
      encoder.setBuffer(ring, offset: 0, index: 0)
      encoder.setBuffer(likeness, offset: 0, index: 1)
      dispatch(encoder, compareRing, SeamMatcher.degrees, SeamMatcher.shiftSteps)
    }
    let found = seam.match(
      likeness: likeness.contents().assumingMemoryBound(to: Float.self),
      ring: ring.contents().assumingMemoryBound(to: SIMD4<Float>.self),
      time: time, bodyToLevel: steadiness.bodyToLevel(at: time))
    let matches = match.contents().assumingMemoryBound(to: SIMD4<Float>.self)
    let blends = blend.contents().assumingMemoryBound(to: Float.self)
    for i in 0..<SeamMatcher.degrees {
      matches[i] = SIMD4(found.colours[i], found.shifts[i])
      blends[i] = found.blends[i]
    }
    try run { encoder in
      for (i, texture) in lensTextures.enumerated() { encoder.setTexture(CVMetalTextureGetTexture(texture), index: i) }
      encoder.setTexture(CVMetalTextureGetTexture(outputTexture), index: 4)
      encoder.setBuffer(frameData, offset: 0, index: 0)
      encoder.setBuffer(match, offset: 0, index: 1)
      encoder.setBuffer(blend, offset: 0, index: 2)
      dispatch(encoder, drawSphere, CVPixelBufferGetWidth(output), CVPixelBufferGetHeight(output))
    }
  }

  private func writeFrameData(time: Double, width: Int, height: Int) {
    var position = frameData.contents()
    func write<T>(_ value: T) {
      position.storeBytes(of: value, as: T.self)
      position += MemoryLayout<T>.stride
    }
    for lens in lenses {
      write(
        LensData(
          xiFocalCenterX: SIMD4(Float(lens.xi), Float(lens.focal.x), Float(lens.focal.y), Float(lens.center.x)),
          centerYTangential: SIMD4(Float(lens.center.y), Float(lens.tangential.x), Float(lens.tangential.y), 0),
          radial: SIMD4(SIMD3<Float>(lens.radial), 0),
          fromBody: single(lens.toBody.transpose)))
    }
    for step in 0..<Self.readoutSteps {
      let part = Double(step) / Double(Self.readoutSteps - 1) - 0.5
      write(single(steadiness.bodyToLevel(at: time + part * Self.readoutTime).transpose))
    }
    let heading = steadiness.heading(at: time)
    write(single(Matrix(rotation(Vector(0, heading, 0)))))
    write(SIMD4<Float>(Float(width), Float(height), Float(lensSize), 0))
  }

  private func texture(_ buffer: CVPixelBuffer, plane: Int, _ format: MTLPixelFormat) throws -> CVMetalTexture {
    let isPlanar = CVPixelBufferIsPlanar(buffer)
    var result: CVMetalTexture?
    CVMetalTextureCacheCreateTextureFromImage(
      nil, textures, buffer,
      [kCVMetalTextureUsage: MTLTextureUsage([.shaderRead, .shaderWrite]).rawValue] as CFDictionary, format,
      isPlanar ? CVPixelBufferGetWidthOfPlane(buffer, plane) : CVPixelBufferGetWidth(buffer),
      isPlanar ? CVPixelBufferGetHeightOfPlane(buffer, plane) : CVPixelBufferGetHeight(buffer),
      plane, &result)
    guard let result else { throw StitcherError("A frame couldn't be given to the graphics processor") }
    return result
  }

  private func run(_ work: (MTLComputeCommandEncoder) -> Void) throws {
    guard let commands = queue.makeCommandBuffer(), let encoder = commands.makeComputeCommandEncoder() else {
      throw StitcherError("This Mac's graphics processor can't be used")
    }
    work(encoder)
    encoder.endEncoding()
    commands.commit()
    commands.waitUntilCompleted()
    if let error = commands.error { throw error }
  }

  private func dispatch(
    _ encoder: MTLComputeCommandEncoder, _ pipeline: MTLComputePipelineState, _ width: Int, _ height: Int
  ) {
    encoder.setComputePipelineState(pipeline)
    encoder.dispatchThreads(
      MTLSize(width: width, height: height, depth: 1),
      threadsPerThreadgroup: MTLSize(width: 16, height: 8, depth: 1))
  }

  private func single(_ m: Matrix) -> simd_float3x3 {
    simd_float3x3(columns: (SIMD3<Float>(m[0]), SIMD3<Float>(m[1]), SIMD3<Float>(m[2])))
  }
}
