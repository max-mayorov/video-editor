import Foundation

// stitcher sphere <recording.insv> <start in seconds>
// stitcher stills <recording.insv> <time in seconds>...
//
// Writes the stitched video, or the stills, to standard output. When it can't, it says why on standard error.

signal(SIGPIPE, SIG_IGN)
let arguments = CommandLine.arguments
let times = arguments.dropFirst(3).compactMap { Double($0) }
guard arguments.count >= 4, times.count == arguments.count - 3 else { explainUse() }
do {
  switch arguments[1] {
  case "sphere" where times.count == 1:
    try await SphereStream.write(recording: arguments[2], from: times[0], to: .standardOutput)
  case "stills": try await Stills.write(recording: arguments[2], at: times, to: .standardOutput)
  default: explainUse()
  }
} catch {
  let reason = (error as? StitcherError)?.description ?? error.localizedDescription
  FileHandle.standardError.write(Data("\(reason)\n".utf8))
  exit(1)
}

func explainUse() -> Never {
  let usage = """
    Usage: stitcher sphere <recording.insv> <start in seconds>
           stitcher stills <recording.insv> <time in seconds>...

    """
  FileHandle.standardError.write(Data(usage.utf8))
  exit(2)
}
