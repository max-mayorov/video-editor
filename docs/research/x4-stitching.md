# How X4 stitching works

What the stitching test (issue #4) found out about Insta360 X4 `.insv` files, and the settings that gave a stitched, steady, level picture. The app's stitcher is in [`stitcher`](../../stitcher). The test code, which also has the calibration, is in [`prototypes/x4-stitching`](../../prototypes/x4-stitching).

The field meanings below were worked out from two Recordings from one camera (firmware 1.9.21, 3840 x 3840 per lens, 29.97 fps). They are not from Insta360 documentation. Items marked _inferred_ were not checked separately.

## The file

An `.insv` file is an MP4 followed by Insta360's trailer.

- **Two HEVC video tracks**, 3840 x 3840, 8-bit, full-range BT.709. Each holds one fisheye lens. The first is lens 0 and the second is lens 1.
- **One AAC stereo track**, 48 kHz. The test copied it unchanged.
- The `.lrv` file is H.264, 1664 x 832. The test did not use its picture.

`src/recordings/insta360Trailer.ts` already finds records through the trailer's directory. Positions in the directory count from the start of the trailer. All numbers are little-endian.

| Record | Content |
| --- | --- |
| 1 | Camera details, as protobuf |
| 3 | Motion samples, 20 bytes each, 1000 per second |
| 4 | Exposure, 16 bytes per frame: timestamp (u64, µs), exposure time (f64, seconds) |

Fields used from record 1:

| Field | Content |
| --- | --- |
| 24 | Timestamp of the first video frame (varint, µs) |
| 25 | Sensor readout time in ms (f64), 30.76 here |
| 56 | Factory lens values, as text |
| 65 | Motion sensor ranges: 32 g and 2000 °/s (_inferred_) |

Field 1 is the camera's serial number. Never log it or put it in a test file.

### Motion samples

Each sample is a u64 timestamp in µs, then six u16 values: acceleration x, y, z and rotation x, y, z. Subtract 32768 and divide by 32768, then multiply by 32 for g or by 2000 for °/s. Subtract field 24 from the timestamp to get video time.

### Factory lens values

Field 56 is separated by `_`. It starts with the lens count, `2`, then has 19 values per lens:

`xi, fx, fy, cx, cy, yaw, pitch, roll, tx, ty, tz, k1, k2, k3, p1, p2, width, height, type`

They are for an 8000 x 6000 sensor per lens, and lens 1's `cx` is 8000 higher. The 3840 image is the middle 5632 x 5632 pixels (record 1, field 27), so:

- `scale = 3840 / 5632`
- `fx` and `fy` are multiplied by `scale`
- `cx = (cx - 8000 * lens - 4000) * scale + 1920`
- `cy = (cy - 3000) * scale + 1920`

`yaw`, `pitch`, `roll`, `tx`, `ty` and `tz` were not used. The corrections below replace the angles. `tz` is the 31 mm between the lenses, which causes the parallax at the seam.

## From a viewing direction to a pixel

Lens frame: x right, y down, z out of the lens. For a unit vector `(x, y, z)`:

```
mx = x / (z + xi)          my = y / (z + xi)
r2 = mx² + my²
g  = 1 + k1·r2 + k2·r2² + k3·r2³
u  = fx·(mx·g + 2·p1·mx·my + p2·(r2 + 2·mx²)) + cx
v  = fy·(my·g + 2·p2·mx·my + p1·(r2 + 2·my²)) + cy
```

The body frame is lens 0's frame. Lens 1 looks the other way: its vector in the body frame is `diag(-1, 1, -1) · E · v`, where `E` is the small rotation below. Each lens sees about 96° from its axis at the image edge, so the two overlap by about 6° on each side of the seam.

### Corrections

The factory values alone leave the lenses about 4° apart at the seam. The corrections bring the typical difference to about 0.2°.

| Correction | Lens 0 | Lens 1 |
| --- | --- | --- |
| Multiply `fx` and `fy` by `exp(…)` | 0.0283 | 0.0601 |
| Add to `cx`, in 3840 pixels | 4.3168 | -11.3103 |
| Add to `cy`, in 3840 pixels | -0.5745 | 14.0606 |
| Add to `k1` | -0.0654 | -0.1484 |

| Rotation vector, in degrees | x | y | z |
| --- | --- | --- | --- |
| `E`, lens 1 to lens 0 | -0.5234 | 0.2876 | 0.5269 |
| `mis`, motion sensor to lens 0 | 0.1807 | 0.4462 | -0.4073 |

`calibrate` finds them. It tracks points between frames and between lenses, then solves for all values together. They were fitted on one Recording. A fit on half of its tracked points did equally well on the other half, and the same values gave the second Recording the same typical steadiness. Use them as one set: several combinations fit almost equally well.

## Stabilising and levelling

1. **Axes:** sensor `(x, y, z)` becomes body `(z, x, y)`, for both rotation and acceleration.
2. **Orientation:** add up the rotation samples, `q = q · exp(ω·dt)`.
3. **Level:** rotate each acceleration sample into that frame and smooth it over about 1.5 seconds (Gaussian). The result points up. Turn the orientation so that it points straight up. Smoothing both forwards and backwards avoids a lag, but needs the whole motion record, which is small enough to read at once.
4. **Time:** use the orientation at `video time - 0.0079 s`.
5. **Rolling shutter:** both sensors read from the top row to the bottom row in 0.0275 s. A pixel in row `v` uses the orientation at `(v / 3840 - 0.5) · 0.0275 s` from the frame's time. The row depends on the orientation, so repeat the lookup two or three times. 33 orientations per frame are enough, with blending in between.
6. **Heading:** the samples followed the camera's heading, smoothed over about a second. The steadiness measurements smoothed it over about 6 seconds. The app adds up the camera's turns and pulls the result towards the stick's direction, because a stick held upright points nowhere.

The time offset matters. At 960 x 540, in 8 seconds of each Recording, the typical frame-to-frame shake in pixels was:

| Setting | First Recording | Second Recording |
| --- | --- | --- |
| Offset -0.008 s | 0.20 | 0.20 |
| Offset -0.024 s | 0.63 | 0.80 |
| Offset -0.040 s | 1.17 | not measured |
| Offset +0.008 s | 0.80 | not measured |
| No rolling shutter correction | 0.40 | not measured |
| No stabilisation | 0.85 | 1.02 |

## Hiding the seam

The seam is the ring 90° from both lens axes. Near objects appear shifted between the lenses, only across the seam and never along it.

1. Sample both lenses in a strip from 84° to 96° around the ring.
2. Every 1° around the ring, compare the strips at shifts from -1° to 5.9° (normalised correlation of log brightness).
3. Choose a smooth path of shifts around the ring (Viterbi), with a pull towards the previous frame's path. Without that pull the seam would be free to flicker.
4. Bend each lens by half the shift, fading to nothing 14° from the seam.
5. Match brightness and colour across the seam in the same way, fading between 5° and 40°.
6. Blend over ±0.7°. Widen this to ±3.6° where there is no detail, or a dark sky shows a faint edge.

## Measurements

On a Mac mini with an M6 and 32 GB of memory:

- A full 1080p H.264 export took 9 to 10 seconds per minute of footage, including decoding both lenses, seam matching and sound. Two hours would take about 20 minutes.
- Three 960 x 540 exports at the same time each took about 26 seconds per minute of footage.

### Playing in the browser

[ADR-0005](../adr/0005-stitch-the-sphere-look-around-in-the-page.md) explains how the app plays a Recording. Measured in Chrome on the same Mac, with both Recordings:

- All 30 pictures a second were shown, and none were dropped.
- The first picture appeared after about 0.9 seconds, and after about 0.7 seconds when jumping to another time.

| Sphere video | Time to stitch a minute of footage |
| --- | --- |
| 3840 x 1920, H.264 (used) | 19 s |
| 3840 x 1920, HEVC | 21 s |
| 5760 x 2880, HEVC | 47 s |
| 7680 x 3840, HEVC | 84 s |

macOS can only write the video in pieces when it encodes the sound again, so the page doesn't get the exact original sound track. An export can still copy it.

### Taking stills

Analysis takes a still of the whole sphere every 2 seconds, as a 1536 x 768 JPEG. Each one is stitched at 3840 x 1920 first and then made smaller, because drawing it small directly skips pixels.

- A Recording has a picture that can be decoded by itself every 20 frames, so a still needs at most 20 frames of each lens to be decoded, and only that part of the file to be read.
- 35 stills from a 70-second Recording on the Mac's own disk took 5 seconds.
- A whole Outing of 21 Recordings, 77 minutes and 82 GB, read from a network share, took 13 minutes for 2314 stills. They take up 390 MB.
- All stills of a Recording come from one run of the stitcher, so its motion record is read and added up once.
- The seam match normally follows on from the frame before. A still has none, so its seam is matched from scratch.

## Not tested

- Playing in Safari, Firefox or Vivaldi
- Recordings longer than about a minute
- Decoding both lenses in the browser, or any part of this on Linux
- FFmpeg
- Daylight footage, other resolutions, frame rates or shooting modes, and a second camera
- Lens guards. The camera stores several sets of lens values, and it is unknown whether guards change which one applies.
