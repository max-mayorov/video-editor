import AVFoundation
import Foundation

/// Stitches a Recording from a given time to its end, and writes it as a fragmented MP4 that can be
/// played while it is still being made. Each picture shows the whole sphere, steady and level.
struct SphereStream {
  static let width = 3840
  static let height = 1920
  private static let bitsPerSecond = 40_000_000
  private static let segmentSeconds = 0.5

  /// Returns when the Recording ends. Waits whenever `output` does, so a paused viewer costs no work.
  static func write(recording path: String, from start: Double, to output: FileHandle) async throws {
    let trailer = try Trailer(path: path)
    // The file is an MP4 in all but name.
    let asset = AVURLAsset(
      url: URL(fileURLWithPath: path), options: [AVURLAssetOverrideMIMETypeKey: "video/mp4"])
    let lensTracks = try await asset.loadTracks(withMediaType: .video)
    guard lensTracks.count == 2 else { throw StitcherError("The Recording doesn't have a video for each lens") }
    let lensSize = Int(try await lensTracks[0].load(.naturalSize).width)
    let duration = try await asset.load(.duration)
    let from = CMTime(seconds: start, preferredTimescale: 30000)
    guard start >= 0, from < duration else { throw StitcherError("The Recording is shorter than that") }
    let range = CMTimeRange(start: from, end: duration)

    let renderer = try SphereRenderer(
      lenses: try readLenses(trailer.lensValues, size: Double(lensSize)), lensSize: lensSize,
      steadiness: Steadiness(trailer))

    let videoReader = try AVAssetReader(asset: asset)
    videoReader.timeRange = range
    let lensOutputs = lensTracks.map { track in
      let frames = AVAssetReaderTrackOutput(
        track: track,
        outputSettings: [
          kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
          kCVPixelBufferMetalCompatibilityKey as String: true,
        ])
      frames.alwaysCopiesSampleData = false
      videoReader.add(frames)
      return frames
    }

    let segments = SegmentWriter(output: output)
    let writer = AVAssetWriter(contentType: .mpeg4Movie)
    writer.outputFileTypeProfile = .mpeg4AppleHLS
    writer.preferredOutputSegmentInterval = CMTime(seconds: segmentSeconds, preferredTimescale: 30000)
    writer.initialSegmentStartTime = from
    writer.delegate = segments

    let video = videoInput()
    writer.add(video)
    let frames = AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: video,
      sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height,
        kCVPixelBufferMetalCompatibilityKey as String: true,
        kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any],
      ])
    let sound = try await Sound(asset: asset, range: range, writer: writer)

    guard writer.startWriting() else { throw writer.error ?? StitcherError("The video can't be written") }
    writer.startSession(atSourceTime: from)
    guard videoReader.startReading() else {
      throw videoReader.error ?? StitcherError("The Recording's video can't be read")
    }

    var isFinished = false
    while !isFinished {
      segments.waitForRoom()
      try autoreleasepool {
        let samples = lensOutputs.map { $0.copyNextSampleBuffer() }
        guard let first = samples[0], let second = samples[1] else {
          isFinished = true
          return
        }
        guard let left = CMSampleBufferGetImageBuffer(first), let right = CMSampleBufferGetImageBuffer(second) else {
          return
        }
        let time = CMSampleBufferGetPresentationTimeStamp(first)
        var picture: CVPixelBuffer?
        if let pool = frames.pixelBufferPool { CVPixelBufferPoolCreatePixelBuffer(nil, pool, &picture) }
        guard let picture else { throw writer.error ?? StitcherError("There isn't enough memory") }
        try renderer.render([left, right], at: time.seconds, into: picture)
        while !video.isReadyForMoreMediaData {
          guard writer.status == .writing else { throw writer.error ?? StitcherError("The video can't be written") }
          sound?.pass()
          usleep(500)
        }
        guard frames.append(picture, withPresentationTime: time) else {
          throw writer.error ?? StitcherError("The video can't be written")
        }
        sound?.pass()
      }
    }
    if videoReader.status == .failed { throw videoReader.error ?? StitcherError("The Recording's video can't be read") }
    video.markAsFinished()
    while let sound, !sound.isFinished, writer.status == .writing {
      sound.pass()
      usleep(500)
    }
    await writer.finishWriting()
    if writer.status != .completed { throw writer.error ?? StitcherError("The video can't be written") }
    segments.finish()
  }

  private static func videoInput() -> AVAssetWriterInput {
    let input = AVAssetWriterInput(
      mediaType: .video,
      outputSettings: [
        AVVideoCodecKey: AVVideoCodecType.h264,
        AVVideoWidthKey: width, AVVideoHeightKey: height,
        AVVideoColorPropertiesKey: [
          AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
          AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
          AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
        ],
        AVVideoCompressionPropertiesKey: [
          AVVideoAverageBitRateKey: bitsPerSecond,
          AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
          AVVideoMaxKeyFrameIntervalDurationKey: segmentSeconds,
        ],
      ])
    input.expectsMediaDataInRealTime = false
    return input
  }
}

/// Passes the Recording's sound into the stream. It is encoded again, because macOS only writes segments
/// when it encodes everything in them.
private final class Sound {
  private let reader: AVAssetReader
  private let samples: AVAssetReaderTrackOutput
  private let input: AVAssetWriterInput
  private(set) var isFinished = false

  /// Returns nil for a Recording without sound.
  init?(asset: AVAsset, range: CMTimeRange, writer: AVAssetWriter) async throws {
    guard let track = try await asset.loadTracks(withMediaType: .audio).first else { return nil }
    reader = try AVAssetReader(asset: asset)
    reader.timeRange = range
    samples = AVAssetReaderTrackOutput(track: track, outputSettings: [AVFormatIDKey: kAudioFormatLinearPCM])
    reader.add(samples)
    input = AVAssetWriterInput(
      mediaType: .audio,
      outputSettings: [
        AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 48000, AVNumberOfChannelsKey: 2,
        AVEncoderBitRateKey: 192_000,
      ])
    writer.add(input)
    guard reader.startReading() else {
      throw reader.error ?? StitcherError("The Recording's sound can't be read")
    }
  }

  /// Passes on as much sound as the writer takes right now.
  func pass() {
    while !isFinished, input.isReadyForMoreMediaData {
      if let sample = samples.copyNextSampleBuffer() {
        input.append(sample)
      } else {
        input.markAsFinished()
        isFinished = true
      }
    }
  }
}

/// Hands finished segments to the output in order, and holds the stitching back when it falls behind.
private final class SegmentWriter: NSObject, AVAssetWriterDelegate, @unchecked Sendable {
  private static let mostWaiting = 2
  private let output: FileHandle
  private let queue = DispatchQueue(label: "segments")
  private let condition = NSCondition()
  private var waiting = 0

  init(output: FileHandle) { self.output = output }

  func assetWriter(
    _ writer: AVAssetWriter, didOutputSegmentData data: Data, segmentType: AVAssetSegmentType,
    segmentReport: AVAssetSegmentReport?
  ) {
    change(by: 1)
    queue.async { [self] in
      do {
        try output.write(contentsOf: data)
      } catch {
        // Nobody is watching any more.
        exit(0)
      }
      change(by: -1)
    }
  }

  func waitForRoom() {
    condition.lock()
    while waiting > Self.mostWaiting { condition.wait() }
    condition.unlock()
  }

  func finish() { queue.sync {} }

  private func change(by amount: Int) {
    condition.lock()
    waiting += amount
    condition.broadcast()
    condition.unlock()
  }
}
