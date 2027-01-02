import AVFoundation
import CoreImage
import Foundation
import simd

// A tool for the tests. It never reads a real Recording.
//
// testing make <new.insv>    Films a made-up world with a made-up camera that leans over and shakes.
//                            Adding "chained" leaves out the directory of records, as older files do,
//                            and "silent" leaves out the sound.
// testing look <video.mp4>   Prints what a stitched video shows, as JSON.
// testing look <still.jpg>   Prints what a still shows, in the same way.
//
// The colour of everything in the made-up world says in which direction it is, so any pixel of a
// stitched picture tells whether it's the right one.

let lensSize = 480
let seconds = 4.0
let framesPerSecond = 30
let readoutTime = 0.0275
/// The video's clock runs this much behind the motion sensor's.
let timeOffset = -0.0079
let lensValues =
  "2_2_4600_4600_4000_3000_0_0_0_0_0_0_0.4_1.3_-4_0_0_16000_6000_71"
  + "_2_4600_4600_12000_3000_0_0_0_0_0_0_0.4_1.3_-4_0_0_16000_6000_71"

/// The selfie stick points 40 degrees to the right and leans 50 degrees from upright.
func bodyToWorld(at time: Double) -> Matrix {
  let heading = 40 * Double.pi / 180
  let lean = 50 * Double.pi / 180
  let stick = Vector(sin(heading) * sin(lean), -cos(lean), cos(heading) * sin(lean))
  let held = simd_quatd(from: Vector(0, -1, 0), to: stick)
  let shake = Vector(sin(2 * .pi * 2 * time), sin(2 * .pi * 1.5 * time), sin(2 * .pi * 2.5 * time)) * 4 * .pi / 180
  return Matrix(held * rotation(shake))
}

func colour(of direction: Vector) -> SIMD4<UInt8> {
  let c = (direction * 0.4 + 0.5) * 255
  return SIMD4(UInt8(c.z.rounded()), UInt8(c.y.rounded()), UInt8(c.x.rounded()), 255)
}

func makeRecording(at path: String, isChained: Bool, hasSound: Bool) async throws {
  let lenses = try readLenses(lensValues, size: Double(lensSize))
  let movie = path + ".mp4"
  try await film(lenses, hasSound: hasSound, to: movie)
  var file = try Data(contentsOf: URL(fileURLWithPath: movie))
  try FileManager.default.removeItem(atPath: movie)
  file.append(trailer(isChained: isChained))
  try file.write(to: URL(fileURLWithPath: path))
}

func film(_ lenses: [Lens], hasSound: Bool, to path: String) async throws {
  let writer = try AVAssetWriter(outputURL: URL(fileURLWithPath: path), fileType: .mp4)
  let inputs = lenses.map { _ in
    AVAssetWriterInput(
      mediaType: .video,
      outputSettings: [
        AVVideoCodecKey: AVVideoCodecType.hevc, AVVideoWidthKey: lensSize, AVVideoHeightKey: lensSize,
        AVVideoColorPropertiesKey: [
          AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
          AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
          AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
        ],
        AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: 4_000_000],
      ])
  }
  let adaptors = inputs.map { input in
    AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: input,
      sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: lensSize, kCVPixelBufferHeightKey as String: lensSize,
      ])
  }
  let sound = AVAssetWriterInput(
    mediaType: .audio,
    outputSettings: [
      AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 48000, AVNumberOfChannelsKey: 2,
      AVEncoderBitRateKey: 128_000,
    ])
  for input in hasSound ? inputs + [sound] : inputs { writer.add(input) }
  guard writer.startWriting() else { throw writer.error! }
  writer.startSession(atSourceTime: .zero)

  // Each at its own pace, because the writer makes one wait until the others have caught up.
  let frames = Int(seconds) * framesPerSecond
  DispatchQueue.concurrentPerform(iterations: hasSound ? 3 : 2) { index in
    let input = index < 2 ? inputs[index] : sound
    let rays = index < 2 ? (0..<lensSize * lensSize).map { ray(lenses[index], x: $0 % lensSize, y: $0 / lensSize) } : []
    for frame in 0..<frames {
      while !input.isReadyForMoreMediaData {
        if writer.status != .writing { return }
        usleep(500)
      }
      if index < 2 {
        var picture: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(nil, adaptors[index].pixelBufferPool!, &picture)
        draw(rays, toBody: lenses[index].toBody, at: Double(frame) / Double(framesPerSecond), into: picture!)
        let time = CMTime(value: CMTimeValue(frame), timescale: CMTimeScale(framesPerSecond))
        adaptors[index].append(picture!, withPresentationTime: time)
      } else {
        let length = 48000 / framesPerSecond
        sound.append(tone(from: frame * length, count: length))
      }
    }
    input.markAsFinished()
  }
  await writer.finishWriting()
  if let error = writer.error { throw error }
}

/// The direction in the lens's frame that lands on a pixel, or nil beyond the lens's edge.
func ray(_ lens: Lens, x: Int, y: Int) -> Vector? {
  let offset = (SIMD2(Double(x), Double(y)) - lens.center) / lens.focal
  func distance(_ angle: Double) -> Double {
    (lens.project(Vector(sin(angle), 0, cos(angle))).x - lens.center.x) / lens.focal.x
  }
  var low = 0.0
  var high = 100 * Double.pi / 180
  guard simd_length(offset) < distance(high) else { return nil }
  for _ in 0..<30 {
    let middle = (low + high) / 2
    if distance(middle) < simd_length(offset) { low = middle } else { high = middle }
  }
  let around = atan2(offset.y, offset.x)
  return Vector(sin(low) * cos(around), sin(low) * sin(around), cos(low))
}

func draw(_ rays: [Vector?], toBody: Matrix, at time: Double, into picture: CVPixelBuffer) {
  CVPixelBufferLockBaseAddress(picture, [])
  defer { CVPixelBufferUnlockBaseAddress(picture, []) }
  let base = CVPixelBufferGetBaseAddress(picture)!
  let rowLength = CVPixelBufferGetBytesPerRow(picture)
  for y in 0..<lensSize {
    let row = (base + y * rowLength).assumingMemoryBound(to: SIMD4<UInt8>.self)
    let toWorld = bodyToWorld(at: time + (Double(y) / Double(lensSize) - 0.5) * readoutTime) * toBody
    for x in 0..<lensSize {
      row[x] = rays[y * lensSize + x].map { colour(of: toWorld * $0) } ?? SIMD4(0, 0, 0, 255)
    }
  }
}

func tone(from start: Int, count: Int) -> CMSampleBuffer {
  let samples = (0..<count).flatMap { i -> [Int16] in
    let value = Int16(8000 * sin(2 * .pi * 440 * Double(start + i) / 48000))
    return [value, value]
  }
  var format = AudioStreamBasicDescription(
    mSampleRate: 48000, mFormatID: kAudioFormatLinearPCM,
    mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked, mBytesPerPacket: 4,
    mFramesPerPacket: 1, mBytesPerFrame: 4, mChannelsPerFrame: 2, mBitsPerChannel: 16, mReserved: 0)
  var description: CMAudioFormatDescription?
  CMAudioFormatDescriptionCreate(
    allocator: nil, asbd: &format, layoutSize: 0, layout: nil, magicCookieSize: 0, magicCookie: nil,
    extensions: nil, formatDescriptionOut: &description)
  var block: CMBlockBuffer?
  CMBlockBufferCreateWithMemoryBlock(
    allocator: nil, memoryBlock: nil, blockLength: samples.count * 2, blockAllocator: nil, customBlockSource: nil,
    offsetToData: 0, dataLength: samples.count * 2, flags: kCMBlockBufferAssureMemoryNowFlag, blockBufferOut: &block)
  _ = samples.withUnsafeBytes {
    CMBlockBufferReplaceDataBytes(
      with: $0.baseAddress!, blockBuffer: block!, offsetIntoDestination: 0, dataLength: $0.count)
  }
  var result: CMSampleBuffer?
  CMAudioSampleBufferCreateReadyWithPacketDescriptions(
    allocator: nil, dataBuffer: block!, formatDescription: description!, sampleCount: count,
    presentationTimeStamp: CMTime(value: CMTimeValue(start), timescale: 48000), packetDescriptions: nil,
    sampleBufferOut: &result)
  return result!
}

/// The camera record and the motion record, and unless it's chained, the directory that says where they are.
func trailer(isChained: Bool) -> Data {
  let firstFrame: UInt64 = 1_000_000_000
  var camera = Data()
  camera.append(contentsOf: [0x12, 11])
  camera.append(Data("Insta360 X4".utf8))
  camera.append(contentsOf: varint(24 << 3) + varint(firstFrame))
  camera.append(contentsOf: varint(56 << 3 | 2) + varint(UInt64(lensValues.utf8.count)))
  camera.append(Data(lensValues.utf8))

  var motion = Data()
  let step = 0.001
  for i in -500..<Int((seconds + 0.5) / step) {
    let stamp = Double(i) * step
    let time = stamp - timeOffset
    let now = bodyToWorld(at: time)
    let turn = simd_quatd(bodyToWorld(at: time - step / 2).transpose * bodyToWorld(at: time + step / 2))
    let turnRate = turn.axis * turn.angle / step
    let up = now.transpose * Vector(0, -1, 0)
    motion.append(little: UInt64(Double(firstFrame) + stamp * 1e6))
    for value in [sensorToBody.transpose * up / 32, sensorToBody.transpose * turnRate * 180 / .pi / 2000] {
      for axis in 0..<3 { motion.append(little: UInt16((value[axis] * 32768 + 32768).rounded())) }
    }
  }

  func footer(_ id: UInt8, version: UInt8, _ record: Data) -> Data {
    var footer = Data([version, id])
    footer.append(little: UInt32(record.count))
    return footer
  }
  let cameraFooter = footer(1, version: 1, camera)
  var result = camera + cameraFooter + motion
  if isChained {
    result += footer(3, version: 0, motion)
  } else {
    var directory = Data()
    for (id, length, start) in [
      (UInt16(0x101), camera.count, 0), (3, motion.count, camera.count + cameraFooter.count),
    ] {
      directory.append(little: id)
      directory.append(little: UInt32(length))
      directory.append(little: UInt32(start))
    }
    result += footer(3, version: 0, motion) + directory + footer(0, version: 0, directory)
  }
  // The last footer is longer, and ends with the length of all this.
  result.append(Data(count: 32))
  result.append(little: UInt32(result.count + 40))
  result.append(Data(count: 4))
  result.append(Data("8db42d694ccc418790edff439fe026bf".utf8))
  return result
}

func varint(_ value: UInt64) -> [UInt8] {
  value < 128 ? [UInt8(value)] : [UInt8(value & 127 | 128)] + varint(value >> 7)
}

extension Data {
  mutating func append<T: FixedWidthInteger>(little value: T) {
    Swift.withUnsafeBytes(of: value.littleEndian) { append(contentsOf: $0) }
  }
}

struct Look: Encodable {
  struct Point: Encodable {
    /// Where in the sphere picture, in degrees to the right of its middle and up from it.
    let yaw: Double
    let pitch: Double
    /// The direction in the made-up world that it shows.
    let shows: [Double]
  }
  struct Picture: Encodable {
    let time: Double
    let points: [Point]
  }
  let hasSound: Bool
  let pictures: [Picture]
}

func look(at path: String) async throws -> Look {
  if path.hasSuffix(".jpg") { return Look(hasSound: false, pictures: [Look.Picture(time: 0, points: try lookAtStill(path))]) }
  let asset = AVURLAsset(url: URL(fileURLWithPath: path))
  let reader = try AVAssetReader(asset: asset)
  let frames = AVAssetReaderTrackOutput(
    track: try await asset.loadTracks(withMediaType: .video)[0],
    outputSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
  reader.add(frames)
  reader.startReading()
  var pictures: [Look.Picture] = []
  while let sample = frames.copyNextSampleBuffer() {
    guard let picture = CMSampleBufferGetImageBuffer(sample) else { continue }
    pictures.append(
      Look.Picture(time: CMSampleBufferGetPresentationTimeStamp(sample).seconds, points: points(in: picture)))
  }
  if let error = reader.error { throw error }
  return Look(hasSound: try await !asset.loadTracks(withMediaType: .audio).isEmpty, pictures: pictures)
}

func lookAtStill(_ path: String) throws -> [Look.Point] {
  guard let still = CIImage(contentsOf: URL(fileURLWithPath: path)) else { fatalError("This is not a picture") }
  var picture: CVPixelBuffer?
  CVPixelBufferCreate(
    nil, Int(still.extent.width), Int(still.extent.height), kCVPixelFormatType_32BGRA,
    [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary] as CFDictionary, &picture)
  // The colours have to come out as they are in the file.
  CIContext().render(still, to: picture!, bounds: still.extent, colorSpace: still.colorSpace)
  return points(in: picture!)
}

func points(in picture: CVPixelBuffer) -> [Look.Point] {
  CVPixelBufferLockBaseAddress(picture, .readOnly)
  defer { CVPixelBufferUnlockBaseAddress(picture, .readOnly) }
  let base = CVPixelBufferGetBaseAddress(picture)!
  let width = CVPixelBufferGetWidth(picture)
  let height = CVPixelBufferGetHeight(picture)
  // A single pixel's colour is only good for half a degree, so this takes the average of some.
  let reach = width / 320
  var points: [Look.Point] = []
  for yaw in stride(from: -165.0, through: 165, by: 30) {
    for pitch in stride(from: -60.0, through: 60, by: 30) {
      let x = Int((yaw / 360 + 0.5) * Double(width))
      let y = Int((0.5 - pitch / 180) * Double(height))
      var sum = Vector.zero
      for row in y - reach..<y + reach {
        let pixels = (base + row * CVPixelBufferGetBytesPerRow(picture)).assumingMemoryBound(to: SIMD4<UInt8>.self)
        for pixel in (x - reach..<x + reach).map({ pixels[$0] }) {
          sum += Vector(Double(pixel.z), Double(pixel.y), Double(pixel.x)) / 255 - 0.5
        }
      }
      let shows = simd_normalize(sum)
      points.append(Look.Point(yaw: yaw, pitch: pitch, shows: [shows.x, shows.y, shows.z]))
    }
  }
  return points
}

let arguments = CommandLine.arguments
switch arguments.dropFirst().first {
case "make": 
  try await makeRecording(
    at: arguments[2], isChained: arguments.contains("chained"), hasSound: !arguments.contains("silent"))
case "look": print(String(decoding: try JSONEncoder().encode(try await look(at: arguments[2])), as: UTF8.self))
default: fatalError("Usage: testing make <new.insv> [chained] [silent] | testing look <video.mp4>")
}
