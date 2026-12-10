# Vendored third-party assets

The app has no build step and makes no third-party requests at runtime, so the few external assets
it needs are committed here and served from the same origin. Each is used unmodified except where
noted.

## `fonts/`

| Font | Version | Files | License |
| --- | --- | --- | --- |
| Pretendard Variable | 1.3.9 (`pretendard@1.3.9`, `dist/web/variable/woff2-dynamic-subset`) | `pretendard/*.woff2` | SIL OFL 1.1 (`pretendard/LICENSE`) |
| JetBrains Mono | variable, latin and latin-ext subsets (Google Fonts build) | `jetbrains-mono/*.woff2` | SIL OFL 1.1 (`jetbrains-mono/OFL.txt`) |

`fonts/fonts.css` holds the `@font-face` rules. The Pretendard rules come from the upstream
`pretendardvariable-dynamic-subset.css` with the CDN banner comment removed and paths made relative.

## `codecs/`

Decode-only WebAssembly builds, loaded lazily by `src/dicom/wasmCodecs.js` the first time a frame
in one of these transfer syntaxes is previewed. Copied from the `dist/` folder of each npm package:

| Directory | Package | Codec | Transfer syntaxes | License |
| --- | --- | --- | --- | --- |
| `openjpeg/` | `@cornerstonejs/codec-openjpeg@1.3.6` | OpenJPEG `J2KDecoder` | JPEG 2000 (`.4.90`, `.4.91`) | BSD-2-Clause (`openjpeg/LICENSE-OpenJPEG`) |
| `charls/` | `@cornerstonejs/codec-charls@1.2.7` | CharLS `JpegLSDecoder` | JPEG-LS (`.4.80`, `.4.81`) | BSD-3-Clause (`charls/LICENSE-CharLS`) |
| `openjph/` | `@cornerstonejs/codec-openjph@2.4.11` | OpenJPH `HTJ2KDecoder` | HTJ2K (`.4.201`, `.4.202`, `.4.203`) | BSD-2-Clause (`openjph/LICENSE-OpenJPH`) |

The wrappers are MIT licensed (`codecs/LICENSE-cornerstonejs-codecs`). `codecs/package.json` marks
the Emscripten wrappers as CommonJS so the Node tests can `require()` them. In the browser they are
loaded as classic scripts, which is why the page's Content-Security-Policy allows
`'wasm-unsafe-eval'`.

To update a codec, replace the `.js` and `.wasm` pair with the same files from a newer package
release, then run `npm test` and `npm run test:e2e` (the codec fixtures cover all three decoders).
