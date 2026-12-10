import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { decodePixelFrame } from '../src/dicom/pixelRenderer.js';
import { decodeWasmFrame, hasWasmDecoder, setWasmCodecLoader } from '../src/dicom/wasmCodecs.js';

// Load the same vendored Emscripten builds the browser uses, through Node's CommonJS loader.
const require = createRequire(import.meta.url);
const VENDOR = {
  jpeg2000: '../vendor/codecs/openjpeg/openjpegwasm_decode.js',
  'jpeg-ls': '../vendor/codecs/charls/charlswasm_decode.js',
  htj2k: '../vendor/codecs/openjph/openjphjs.js',
};
setWasmCodecLoader((codec) => require(VENDOR[codec])({ print() {}, printErr() {} }));

const W = 64;
const H = 48;
const fixture = (name) => new Uint8Array(readFileSync(new URL(`fixtures/codecs/${name}`, import.meta.url)));
// Fixtures were encoded losslessly from these exact patterns (tests/fixtures/codecs/README.md).
const expectedGray = (i) => i * 7 - 1000;
const expectedRgb = Uint8Array.from({ length: W * H * 3 }, (_, i) => (i * 37 + (i >> 5)) & 255);

function frameMeta(codec, bytes, overrides = {}) {
  return {
    pixelNode: { fragments: [bytes], basicOffsetTable: new Uint8Array(0) },
    rows: H,
    cols: W,
    samplesPerPixel: 1,
    photometric: 'MONOCHROME2',
    planarConfig: 0,
    numberOfFrames: 1,
    bitsAllocated: 16,
    bitsStored: 16,
    highBit: 15,
    pixelRepresentation: 1,
    rescaleSlope: 1,
    rescaleIntercept: 0,
    compressed: true,
    codec,
    transferSyntaxName: codec,
    overlays: [],
    littleEndian: true,
    ...overrides,
  };
}

test('WASM codecs are registered only for JPEG 2000, JPEG-LS and HTJ2K', () => {
  for (const codec of ['jpeg2000', 'jpeg-ls', 'htj2k']) assert.equal(hasWasmDecoder(codec), true);
  for (const codec of ['jpeg-baseline', 'jpeg-lossless', 'rle', 'raw', 'unknown', 'toString']) {
    assert.equal(hasWasmDecoder(codec), false);
  }
});

for (const [codec, file] of [['jpeg2000', 'gray16s.j2k'], ['htj2k', 'gray16s.htj2k'], ['jpeg-ls', 'gray16s.jls']]) {
  test(`decodePixelFrame renders signed 16-bit ${codec} losslessly`, async () => {
    const decoded = await decodePixelFrame(frameMeta(codec, fixture(file)), 0);
    assert.equal(decoded.kind, 'scalar', decoded.reason);
    assert.equal(decoded.width, W);
    assert.equal(decoded.height, H);
    for (let i = 0; i < W * H; i++) assert.equal(decoded.values[i], expectedGray(i), `pixel ${i}`);
    assert.equal(decoded.min, expectedGray(0));
    assert.equal(decoded.max, expectedGray(W * H - 1));
  });
}

test('JPEG 2000 YBR_RCT color frames decode to RGB', async () => {
  const meta = frameMeta('jpeg2000', fixture('rgb8.j2k'), {
    samplesPerPixel: 3, photometric: 'YBR_RCT', bitsAllocated: 8, bitsStored: 8, highBit: 7, pixelRepresentation: 0,
  });
  const decoded = await decodePixelFrame(meta, 0);
  assert.equal(decoded.kind, 'rgb', decoded.reason);
  for (let i = 0; i < W * H; i++) {
    assert.deepEqual(Array.from(decoded.rgba.slice(i * 4, i * 4 + 3)), Array.from(expectedRgb.slice(i * 3, i * 3 + 3)));
  }
});

test('JPEG-LS line-interleaved color output is converted to pixel-interleaved RGB', async () => {
  const raw = await decodeWasmFrame('jpeg-ls', fixture('rgb8-line.jls'));
  assert.equal(raw.componentCount, 3);
  assert.equal(raw.planarConfig, 0);
  assert.deepEqual(Array.from(raw.data), Array.from(expectedRgb));
});

test('a corrupt codestream reports a localized unsupported frame instead of throwing', async () => {
  const broken = fixture('gray16s.j2k').slice(0, 40);
  const decoded = await decodePixelFrame(frameMeta('jpeg2000', broken), 0);
  assert.equal(decoded.kind, 'unsupported');
  assert.equal(decoded.codec, 'jpeg2000');
  assert.ok(decoded.reason.length > 0);
});
