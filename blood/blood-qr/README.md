# blood-qr

A pure Blood reader for one QR Model 2 symbol per frame. No camera, browser, network or file access. Use the `blood-qr` package from `blood/blood-qr` and call `qr.decode(pixels, width, height)` for grayscale or `qr.decode_rgba(pixels, width, height)` for opaque RGBA8888. Pass packed rows, top to bottom, with dimensions in pixels.

Both return `Option<Vec<u8>>`. Numeric, alphanumeric and byte segments are concatenated as bytes, without ECI transcoding. For UTF-8, validate the result with `.to_str()`. A missing, unsupported or unreadable code returns `.None`. Versions 1 through 40 are supported. Frames are limited to 8192 pixels per side and 16 megapixels (16,777,216 pixels) total.

See NOTICE and LICENSE-jsQR for the reference implementation and the adapted block table.
