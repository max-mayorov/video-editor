# Run locally and use the browser as the interface

The editor application runs on the user's Mac and is used through a browser page, not as a native Mac app. Recordings stay on the Mac; the only outside help is the cloud AI service described in ADR-0002, which receives small stills and the transcript. Recordings are too large and private to host elsewhere, so a hosted web app was never an option. We chose the browser over a native interface because agents can then build and test most of it on GitHub's ordinary Linux runners, which suits the planned software factory.

## Consequences

Playing and steering 360 video has to work within the browser's limits. Parts that depend on Apple Silicon cannot be fully tested on the Linux runners.
