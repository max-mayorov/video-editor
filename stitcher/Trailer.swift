import Foundation
import simd

typealias Vector = SIMD3<Double>
typealias Matrix = simd_double3x3
typealias Rotation = simd_quatd

struct StitcherError: Error, CustomStringConvertible {
  let description: String
  init(_ description: String) { self.description = description }
}

/// What the camera wrote after the video: its lens values and its motion samples.
/// docs/research/x4-stitching.md describes the format.
struct Trailer {
  let lensValues: String
  /// Seconds from the first video frame, one per motion sample.
  private(set) var times: [Double] = []
  /// In g, in the motion sensor's axes.
  private(set) var accelerations: [Vector] = []
  /// In radians per second, in the motion sensor's axes.
  private(set) var turnRates: [Vector] = []

  private static let marker = Data("8db42d694ccc418790edff439fe026bf".utf8)
  private static let lastFooterLength = 78
  private static let footerLength = 6
  private static let directoryEntryLength = 10
  private static let directoryRecord: UInt8 = 0
  private static let cameraRecord: UInt8 = 1
  private static let motionRecord: UInt8 = 3
  private static let motionSampleLength = 20
  private static let damaged = StitcherError("The Recording's camera data is damaged or missing")

  init(path: String) throws {
    // Mapped for reading, so a file of many gigabytes isn't loaded whole.
    let file = try Data(contentsOf: URL(fileURLWithPath: path), options: .alwaysMapped)
    let footer = file.count - Self.lastFooterLength
    guard footer > 0, file.suffix(Self.marker.count) == Self.marker else { throw Self.damaged }
    let start = file.count - Int(try file.number(at: footer + 38, as: UInt32.self))
    guard start >= 0 else { throw Self.damaged }
    let records = try Self.findRecords(in: file, from: start, lastFooter: footer)
    guard let camera = records[Self.cameraRecord], let motion = records[Self.motionRecord] else { throw Self.damaged }

    let details = try CameraDetails(file.subdata(in: camera))
    guard let values = details.lensValues, let firstFrame = details.firstFrameMicroseconds else { throw Self.damaged }
    lensValues = values
    try readMotion(file.subdata(in: motion), firstFrame: firstFrame)
  }

  /// Every record is followed by a footer with its version, id and length, so they can be read from the
  /// last to the first. In newer files the last one is a directory that says where the others are.
  private static func findRecords(in file: Data, from start: Int, lastFooter: Int) throws -> [UInt8: Range<Int>] {
    var records: [UInt8: Range<Int>] = [:]
    var footer = lastFooter
    while footer >= start {
      let id = try file.number(at: footer + 1, as: UInt8.self)
      let record = footer - Int(try file.number(at: footer + 2, as: UInt32.self))
      guard record >= start else { break }
      if id == directoryRecord {
        // An entry is the record's id, its version, its length and where it starts.
        for entry in stride(from: record, to: footer - directoryEntryLength + 1, by: directoryEntryLength) {
          let length = Int(try file.number(at: entry + 2, as: UInt32.self))
          let position = start + Int(try file.number(at: entry + 6, as: UInt32.self))
          if length > 0, position + length <= lastFooter {
            records[try file.number(at: entry, as: UInt8.self)] = position..<position + length
          }
        }
        break
      }
      records[id] = record..<footer
      footer = record - footerLength
    }
    return records
  }

  private mutating func readMotion(_ samples: Data, firstFrame: Double) throws {
    let count = samples.count / Self.motionSampleLength
    guard count > 1 else { throw Self.damaged }
    times.reserveCapacity(count)
    accelerations.reserveCapacity(count)
    turnRates.reserveCapacity(count)
    for sample in 0..<count {
      let position = sample * Self.motionSampleLength
      func value(_ index: Int) throws -> Double {
        (Double(try samples.number(at: position + 8 + 2 * index, as: UInt16.self)) - 32768) / 32768
      }
      times.append((Double(try samples.number(at: position, as: UInt64.self)) - firstFrame) * 1e-6)
      accelerations.append(Vector(try value(0), try value(1), try value(2)) * 32)
      turnRates.append(Vector(try value(3), try value(4), try value(5)) * 2000 * .pi / 180)
    }
    guard times[count - 1] > times[0] else { throw Self.damaged }
  }
}

/// The two fields we need from the camera's protobuf record.
private struct CameraDetails {
  var lensValues: String?
  var firstFrameMicroseconds: Double?

  init(_ record: Data) throws {
    var position = 0
    func varint() throws -> UInt64 {
      var result: UInt64 = 0
      for shift in stride(from: UInt64(0), to: 64, by: 7) {
        let byte = try record.number(at: position, as: UInt8.self)
        position += 1
        result |= UInt64(byte & 127) << shift
        if byte < 128 { return result }
      }
      throw StitcherError("The Recording's camera data is damaged")
    }
    while position < record.count {
      let key = try varint()
      switch key & 7 {
      case 0:
        let value = try varint()
        if key >> 3 == 24 { firstFrameMicroseconds = Double(value) }
      case 1: position += 8
      case 5: position += 4
      default:
        let length = try varint()
        guard length <= UInt64(record.count - position) else {
          throw StitcherError("The Recording's camera data is damaged")
        }
        let end = position + Int(length)
        if key >> 3 == 56 { lensValues = String(data: record[position..<end], encoding: .utf8) }
        position = end
      }
    }
  }
}

extension Data {
  /// Reads a little-endian number. Only for data that starts at index 0.
  fileprivate func number<T: FixedWidthInteger>(at position: Int, as type: T.Type) throws -> T {
    guard position >= 0, position + MemoryLayout<T>.size <= count else {
      throw StitcherError("The Recording's camera data is damaged")
    }
    return withUnsafeBytes { T(littleEndian: $0.loadUnaligned(fromByteOffset: position, as: T.self)) }
  }
}
