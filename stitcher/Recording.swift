import AVFoundation
import Foundation

/// A Recording that is open for reading, with everything needed to stitch any of its frames. Opening one
/// reads its whole motion record, so it pays to keep it open for as long as frames are needed.
struct Recording {
  let asset: AVURLAsset
  let duration: CMTime
  let renderer: SphereRenderer
  private let lensTracks: [AVAssetTrack]

  init(path: String) async throws {
    let trailer = try Trailer(path: path)
    // The file is an MP4 in all but name.
    asset = AVURLAsset(
      url: URL(fileURLWithPath: path), options: [AVURLAssetOverrideMIMETypeKey: "video/mp4"])
    lensTracks = try await asset.loadTracks(withMediaType: .video)
    guard lensTracks.count == 2 else { throw StitcherError("The Recording doesn't have a video for each lens") }
    let lensSize = Int(try await lensTracks[0].load(.naturalSize).width)
    duration = try await asset.load(.duration)
    renderer = try SphereRenderer(
      lenses: try readLenses(trailer.lensValues, size: Double(lensSize)), lensSize: lensSize,
      steadiness: Steadiness(trailer))
  }

  /// The exact time of the frame that is showing at a time. A reader that starts in the middle of a frame
  /// gives its own start as the time of that frame, and then the camera's motion would be read too late.
  func startOfFrame(at time: CMTime) -> CMTime {
    lensTracks[0].makeSampleCursor(presentationTimeStamp: time)?.presentationTimeStamp ?? time
  }

  /// A reader that still has to be started, and the frames that each lens gets from it.
  func frames(in range: CMTimeRange) throws -> (reader: AVAssetReader, lenses: [AVAssetReaderTrackOutput]) {
    let reader = try AVAssetReader(asset: asset)
    reader.timeRange = range
    let lenses = lensTracks.map { track in
      let frames = AVAssetReaderTrackOutput(
        track: track,
        outputSettings: [
          kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
          kCVPixelBufferMetalCompatibilityKey as String: true,
        ])
      frames.alwaysCopiesSampleData = false
      reader.add(frames)
      return frames
    }
    return (reader, lenses)
  }
}
