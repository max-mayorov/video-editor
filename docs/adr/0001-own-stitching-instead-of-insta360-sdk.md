# Stitch `.insv` files ourselves instead of using the Insta360 SDK

The editor imports Insta360 `.insv` files directly and runs on a Mac with Apple Silicon. Insta360's MediaSDK supports only Windows and Ubuntu on x86-64 and requires an approved application, so we stitch with open-source tools that run natively on the Mac. A small test on a real recording comes first. If its quality is not good enough, this decision is reopened.

## Considered Options

- **MediaSDK in a Linux container on the Mac**: includes Insta360's stitching and stabilisation, but needs approval and x86-64 emulation, and we found no confirmed use with video on Apple Silicon. This is the fallback.
- **MediaSDK on a separate Windows or Linux PC**: adds a second machine to every edit.
- **Stitched MP4s exported from Insta360's app**: avoids the problem, but adds a manual step to every outing.

## Consequences

Stabilisation is ours to solve too, and seams may be more visible than in Insta360's own output.
