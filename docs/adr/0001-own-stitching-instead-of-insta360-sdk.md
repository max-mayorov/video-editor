# Stitch `.insv` files ourselves instead of using the Insta360 SDK

The editor imports Insta360 `.insv` files directly and runs on a Mac with Apple Silicon. Insta360's MediaSDK supports only Windows and Ubuntu on x86-64 and requires an approved application, so we stitch, stabilise and level Recordings with our own code.

A test on two real X4 Recordings confirmed this on 1 January 2027: the user watched the samples and found the quality acceptable. The test used a Swift program with Metal for the picture and AVFoundation for reading and writing video. Both frameworks come with macOS, so nothing had to be installed. They are not open source, which the first version of this decision asked for. The stitching itself is our own code, and its maths does not depend on them. FFmpeg was not tested.

[How X4 stitching works](../research/x4-stitching.md) has the file format, maths, settings and measurements.

## Considered Options

- **MediaSDK in a Linux container on the Mac**: includes Insta360's stitching and stabilisation, but needs approval and x86-64 emulation, and we found no confirmed use with video on Apple Silicon. This was the fallback, and is not needed.
- **MediaSDK on a separate Windows or Linux PC**: adds a second machine to every edit.
- **Stitched MP4s exported from Insta360's app**: avoids the problem, but adds a manual step to every outing.

## Consequences

- Stabilisation is ours to solve too. Motion blur and grain in night footage remain, and objects very close to the camera can still show the seam.
- The lens corrections were measured on one camera. Another X4 may need its own.
- Metal and AVFoundation don't run on GitHub's Linux runners, so code that uses them has to be checked on the Mac.
