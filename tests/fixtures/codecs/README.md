# Codec fixtures

Tiny lossless codestreams used by `tests/wasm-codecs.test.mjs`. They were encoded once with the
full (encoder + decoder) builds of the same `@cornerstonejs/codec-*` packages that are vendored as
decode-only builds under `vendor/codecs/`:

| File | Codec | Image |
| --- | --- | --- |
| `gray16s.j2k` | JPEG 2000 (OpenJPEG, reversible) | 64×48, 16-bit signed, sample `i` = `i * 7 - 1000` |
| `gray16s.htj2k` | HTJ2K (OpenJPH, reversible) | same as above |
| `gray16s.jls` | JPEG-LS (CharLS, lossless) | same bytes as above |
| `rgb8.j2k` | JPEG 2000 with RCT (`YBR_RCT`) | 64×48 RGB, byte `i` = `(i * 37 + (i >> 5)) & 255` (pixel-interleaved) |
| `rgb8-line.jls` | JPEG-LS, line interleave mode | the same RGB image |
