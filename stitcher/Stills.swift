import AVFoundation
import CoreImage
import Foundation

/// Takes small pictures of the whole sphere, steady and level, at chosen times in a Recording.
struct Stills {
  static let width = 1536
  static let height = 768
  private static let quality = 0.6

  /// Writes each still as soon as it's ready, in the order of `times`: the length of the JPEG as a
  /// little-endian 32-bit number, and then the JPEG. A still that can't be taken has length 0, so that
  /// one damaged spot doesn't cost the rest of the Recording.
  static func write(recording path: String, at times: [Double], to output: FileHandle) async throws {
    // Analysis runs for hours with nobody at the Mac, which would otherwise go to sleep.
    let activity = ProcessInfo.processInfo.beginActivity(
      options: [.userInitiated, .idleSystemSleepDisabled], reason: "Taking stills from a Recording")
    defer { ProcessInfo.processInfo.endActivity(activity) }

    let recording = try await Recording(path: path)
    let sphere = try makePicture()
    let images = CIContext(options: [.cacheIntermediates: false])
    var hasFailed = false
    for time in times {
      autoreleasepool {
        var still = Data()
        do {
          still = try take(at: time, from: recording, by: images, using: sphere)
        } catch {
          // The first reason is enough, because a damaged file can have thousands.
          if !hasFailed { FileHandle.standardError.write(Data("No still at \(time) s: \(error)\n".utf8)) }
          hasFailed = true
        }
        var message = Data()
        withUnsafeBytes(of: UInt32(still.count).littleEndian) { message.append(contentsOf: $0) }
        do {
          try output.write(contentsOf: message + still)
        } catch {
          // Nobody is waiting for the rest any more.
          exit(0)
        }
      }
    }
  }

  private static func take(
    at time: Double, from recording: Recording, by images: CIContext, using sphere: CVPixelBuffer
  ) throws -> Data {
    let start = CMTime(seconds: time, preferredTimescale: 30000)
    guard time >= 0, start < recording.duration else { throw StitcherError("The Recording is shorter than that") }
    let frame = recording.startOfFrame(at: start)
    let (reader, lenses) = try recording.frames(in: CMTimeRange(start: frame, end: recording.duration))
    guard reader.startReading() else {
      throw reader.error ?? StitcherError("The Recording's video can't be read")
    }
    defer { reader.cancelReading() }
    let samples = lenses.compactMap { $0.copyNextSampleBuffer() }
    let frames = samples.compactMap { CMSampleBufferGetImageBuffer($0) }
    guard frames.count == 2 else { throw reader.error ?? StitcherError("The Recording's video can't be read") }

    // The full size comes first, because skipping pixels would make a small picture ragged.
    try recording.renderer.render(frames, at: frame.seconds, into: sphere)
    let small = CIImage(cvPixelBuffer: sphere)
      .clampedToExtent()
      .applyingFilter("CILanczosScaleTransform", parameters: [kCIInputScaleKey: Double(width) / Double(SphereStream.width)])
      .cropped(to: CGRect(x: 0, y: 0, width: width, height: height))
    let options = [CIImageRepresentationOption(rawValue: kCGImageDestinationLossyCompressionQuality as String): quality]
    guard
      let colours = CGColorSpace(name: CGColorSpace.sRGB),
      let jpeg = images.jpegRepresentation(of: small, colorSpace: colours, options: options)
    else { throw StitcherError("A still couldn't be saved") }
    return jpeg
  }

  private static func makePicture() throws -> CVPixelBuffer {
    var picture: CVPixelBuffer?
    CVPixelBufferCreate(
      nil, SphereStream.width, SphereStream.height, kCVPixelFormatType_32BGRA,
      [
        kCVPixelBufferMetalCompatibilityKey: true, kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary,
      ] as CFDictionary, &picture)
    guard let picture else { throw StitcherError("There isn't enough memory") }
    // The colours of the Recording are kept as they are, without a conversion.
    CVBufferSetAttachment(
      picture, kCVImageBufferCGColorSpaceKey, CGColorSpace(name: CGColorSpace.sRGB)!, .shouldPropagate)
    return picture
  }
}
