import Foundation

// stitcher sphere <recording.insv> <start in seconds>
//
// Writes the stitched video to standard output. When it can't, it says why on standard error.

signal(SIGPIPE, SIG_IGN)
let arguments = CommandLine.arguments
guard arguments.count == 4, arguments[1] == "sphere", let start = Double(arguments[3]) else {
  FileHandle.standardError.write(Data("Usage: stitcher sphere <recording.insv> <start in seconds>\n".utf8))
  exit(2)
}
do {
  try await SphereStream.write(recording: arguments[2], from: start, to: .standardOutput)
} catch {
  let reason = (error as? StitcherError)?.description ?? error.localizedDescription
  FileHandle.standardError.write(Data("\(reason)\n".utf8))
  exit(1)
}
