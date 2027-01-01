# Stitch the whole sphere on the Mac and look around in the page

To play a Recording, the Mac stitches it into a steady, level video of the whole sphere, and the page draws the flat view from that. Turning the view then needs nothing from the Mac, so it is immediate, and the stitching exists only once, in the Swift program that will also make previews and exports.

The video is made while it plays, and nothing is stored. Jumping to another time starts the stitching again from there, which takes under a second.

## Considered Options

- **Stitch in the page**: gives the full sharpness of the Recording, but the browser would have to read `.insv` files and decode both lenses, and the stitching would exist a second time in another language.
- **Stitch the flat view on the Mac**: also sharper, but every turn of the view would have to wait for a round trip and for video that was already on its way.
- **Stitch every Recording before it can be played**: makes the user wait, and needs about as much disk space again as the Recordings.

## Consequences

- The sphere is 3840 pixels around, so a 90° view in the page is softer than the Recording allows. An export has to stitch its flat view straight from the Recording.
- The page needs a browser that plays H.264 and has WebGL.
