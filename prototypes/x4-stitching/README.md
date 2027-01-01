# X4 stitching prototype

Throwaway code from the stitching test. [How X4 stitching works](../../docs/research/x4-stitching.md) explains it. It needs macOS with the Swift command line tools, and is not part of the app or its checks.

```
swiftc -O -wmo common.swift render/main.swift -o render-x4
./render-x4 recording.insv flat.mp4 yaw=180 pitch=3 fov=90
./render-x4 recording.insv still stills=10,40 mode=eq w=1280 h=640

swiftc -O -wmo common.swift calibrate/main.swift -o calibrate-x4
./calibrate-x4 recording.insv
```

- `yaw` is the heading in degrees from the side away from the selfie stick, and `pan` turns the view by that many degrees per second.
- `stab=0` turns stabilisation off, and `seam=0` turns seam matching off.
- Keep everything these programs make out of the repository.
