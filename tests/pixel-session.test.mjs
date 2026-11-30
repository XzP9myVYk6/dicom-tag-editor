import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CT_PRESETS,
  PixelViewportSession,
  createPixelSession,
  getWlPrecision,
} from '../src/dicom/pixelSession.js';

function tag(hex, value, vr = 'US') {
  return { tag: hex, value: String(value), vr, status: 'unchanged' };
}

function seq(hex, groups) {
  return { tag: hex, value: '', vr: 'SQ', status: 'unchanged', items: groups.map((children) => ({ children })) };
}

function createMockCanvas() {
  const canvas = {
    width: 0,
    height: 0,
    pixels: null,
    getContext() {
      return {
        createImageData(w, h) {
          return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
        },
        putImageData(imgData) {
          canvas.pixels = Uint8ClampedArray.from(imgData.data);
        },
        getImageData() {
          return { width: canvas.width, height: canvas.height, data: canvas.pixels };
        },
        save() {},
        restore() {},
        drawImage() {},
      };
    },
  };
  return canvas;
}

function makeScalarDoc({
  rows = 2,
  cols = 2,
  values = [0, 100, 200, 300],
  bitsAllocated = 16,
  wc = 120,
  ww = 240,
  slope = 1,
  intercept = 0,
  photometric = 'MONOCHROME2',
  extraNodes = [],
  fileName = 'scalar.dcm',
} = {}) {
  const rawBytes = bitsAllocated === 16
    ? new Uint8Array(new Uint16Array(values).buffer)
    : Uint8Array.from(values);
  const nodes = [
    tag('00280002', 1),
    tag('00280004', photometric, 'CS'),
    tag('00280010', rows),
    tag('00280011', cols),
    tag('00280100', bitsAllocated),
    tag('00280101', bitsAllocated),
    tag('00280102', bitsAllocated - 1),
    tag('00280103', 0),
    tag('00281052', intercept, 'DS'),
    tag('00281053', slope, 'DS'),
  ];
  if (wc !== null) nodes.push(tag('00281050', wc, 'DS'));
  if (ww !== null) nodes.push(tag('00281051', ww, 'DS'));
  nodes.push(...extraNodes);
  nodes.push({ tag: '7FE00010', rawBytes, status: 'unchanged' });
  return { fileName, littleEndian: true, datasetNodes: nodes };
}

test('Window/Level state machine transitions: tag -> manual drag -> preset -> auto -> reset', async () => {
  const doc = makeScalarDoc({ values: [0, 100, 200, 400], wc: 150, ww: 300 });
  const session = createPixelSession(doc);
  const loaded = await session.loadFrame(0);

  assert.equal(loaded.status, 'ready');
  assert.equal(session.windowMode, 'tag');
  assert.equal(session.wc, 150);
  assert.equal(session.ww, 300);
  assert.deepEqual(session.resolveWindow(), { wc: 150, ww: 300, mode: 'tag' });
  assert.equal(session.hasTagWindow(), true);

  // Manual drag shifts W/L proportionally to pixel range and enters 'manual' mode
  const dragged = session.applyWindowDrag(50, -25, session.wc, session.ww, 250);
  assert.equal(session.windowMode, 'manual');
  assert.equal(dragged.wc, 110); // 150 + (-25 * 400/250) = 110
  assert.equal(dragged.ww, 380); // 300 + (50 * 400/250) = 380
  assert.deepEqual(session.resolveWindow(), { wc: 110, ww: 380, mode: 'manual' });

  // Preset applies manual W/L
  const lung = session.applyPreset('pixelPresetLung');
  assert.equal(session.windowMode, 'manual');
  assert.equal(lung.wc, -600);
  assert.equal(lung.ww, 1500);
  assert.equal(CT_PRESETS.length, 4);

  // Switch to Auto W/L
  const autoWin = session.setWindowMode('auto');
  assert.equal(session.windowMode, 'auto');
  assert.equal(autoWin.wc, 200);
  assert.equal(autoWin.ww, 400);
  assert.deepEqual(session.resolveWindow(), { wc: 200, ww: 400, mode: 'auto' });

  // Reset returns to 'tag' mode with tag W/L
  const resetWin = session.resetWindow();
  assert.equal(session.windowMode, 'tag');
  assert.equal(resetWin.wc, 150);
  assert.equal(resetWin.ww, 300);
});

test('Enhanced multi-frame navigation updates per-frame W/L and rescale automatically', async () => {
  const voi = (wc, ww) => seq('00289132', [[tag('00281050', wc, 'DS'), tag('00281051', ww, 'DS')]]);
  const rescale = (slope, intercept) => seq('00289145', [[tag('00281053', slope, 'DS'), tag('00281052', intercept, 'DS')]]);

  const doc = {
    fileName: 'enhanced.dcm',
    littleEndian: true,
    datasetNodes: [
      tag('00280002', 1),
      tag('00280004', 'MONOCHROME2', 'CS'),
      tag('00280008', 2, 'IS'),
      tag('00280010', 1),
      tag('00280011', 2),
      tag('00280100', 8),
      tag('00280101', 8),
      tag('00280102', 7),
      seq('52009230', [
        [rescale(1, -1000), voi(40, 400)],
        [rescale(2, 10), voi(55.5, 90)],
      ]),
      { tag: '7FE00010', rawBytes: Uint8Array.of(10, 20, 5, 25), status: 'unchanged' },
    ],
  };

  const session = new PixelViewportSession(doc);
  await session.loadFrame(0);
  assert.equal(session.frameIndex, 0);
  assert.equal(session.wc, 40);
  assert.equal(session.ww, 400);
  assert.deepEqual(session.probeAt(0, 0), {
    x: 0,
    y: 0,
    kind: 'scalar',
    value: -990,
    unit: 'HU',
    label: '(0, 0) · -990 HU',
  });

  // Stepping to frame 1 in 'tag' mode refreshes W/L and rescale
  await session.loadFrame(1);
  assert.equal(session.frameIndex, 1);
  assert.equal(session.wc, 55.5);
  assert.equal(session.ww, 90);
  assert.deepEqual(session.probeAt(1, 0), {
    x: 1,
    y: 0,
    kind: 'scalar',
    value: 60, // 25 * 2 + 10
    unit: 'HU',
    label: '(1, 0) · 60 HU',
  });

  // In 'manual' mode, stepping frames keeps the user's manual W/L intact
  session.setManualWindow(12, 34);
  await session.loadFrame(0);
  assert.equal(session.windowMode, 'manual');
  assert.equal(session.wc, 12);
  assert.equal(session.ww, 34);

  // Switching to 'auto' mode recomputes per-frame auto W/L on frame step
  session.setWindowMode('auto');
  assert.equal(session.wc, -985);
  assert.equal(session.ww, 10);
  await session.loadFrame(1);
  assert.equal(session.wc, 40); // min=20, max=60 -> autoWC=40, autoWW=40
  assert.equal(session.ww, 40);
});

test('live renderToCanvas and exportFrame match 100% across modes including sub-unit autoWW < 1', async () => {
  // Sub-unit auto window: raw [0, 1, 2] * 0.25 + 100 => [100, 100.25, 100.5], autoWW = 0.5 < 1
  const subUnitDoc = makeScalarDoc({
    rows: 1,
    cols: 3,
    values: [0, 1, 2],
    bitsAllocated: 8,
    wc: null,
    ww: null,
    slope: 0.25,
    intercept: 100,
    fileName: 'fractional.dcm',
  });

  const session = new PixelViewportSession(subUnitDoc);
  await session.loadFrame(0);

  assert.equal(session.ww, 0.5);
  assert.equal(getWlPrecision(session.decoded).minWw, 0.01);

  const assertLiveMatchesExport = async (label) => {
    const liveCanvas = createMockCanvas();
    assert.equal(session.renderToCanvas(liveCanvas), true, label);

    // Force a fresh decode in exportFrame to verify the non-cached export path too
    const exported = await session.exportFrame({
      createCanvas: createMockCanvas,
      forceRedecode: true,
    });
    assert.ok(exported, label);
    assert.deepEqual(exported.window, session.resolveWindow(), `${label}: window`);
    assert.deepEqual([...exported.canvas.pixels], [...liveCanvas.pixels], `${label}: pixels`);
    return liveCanvas.pixels;
  };

  const autoPixels = await assertLiveMatchesExport('sub-unit auto window');
  assert.deepEqual(
    [...autoPixels].filter((_, idx) => idx % 4 === 0),
    [0, 128, 255],
  );

  // Inverted sub-unit auto window
  session.toggleInvert();
  const invPixels = await assertLiveMatchesExport('sub-unit inverted');
  assert.deepEqual(
    [...invPixels].filter((_, idx) => idx % 4 === 0),
    [255, 127, 0],
  );

  // Manual window + overlay toggle
  session.toggleInvert();
  session.setManualWindow(100.25, 0.25);
  await assertLiveMatchesExport('manual window');

  // Exporting a different document without attaching it uses tag/auto defaults without mutating session state
  const otherDoc = makeScalarDoc({
    rows: 1,
    cols: 3,
    values: [0, 1, 2],
    bitsAllocated: 8,
    wc: null,
    ww: null,
    slope: 0.25,
    intercept: 100,
    fileName: 'other.dcm',
  });
  const otherExport = await session.exportFrame({
    doc: otherDoc,
    pixelVersion: 99,
    createCanvas: createMockCanvas,
  });
  assert.deepEqual(
    [...otherExport.canvas.pixels].filter((_, idx) => idx % 4 === 0),
    [0, 128, 255],
  );
  // Active session state remains untouched
  assert.equal(session.doc, subUnitDoc);
  assert.equal(session.windowMode, 'manual');
});

test('zoom/pan clamping, scalar/RGB probing, and release() resource cleanup', async (t) => {
  // 1) Zoom/pan clamping
  const scalarDoc = makeScalarDoc({ rows: 2, cols: 2, values: [10, 20, 30, 40], slope: 1, intercept: 0 });
  const session = new PixelViewportSession(scalarDoc);
  await session.loadFrame(0);

  // At zoom 1, pan is always clamped to (0, 0)
  assert.deepEqual(session.setPan(100, -100, { width: 200, height: 100 }), { zoom: 1, panX: 0, panY: 0 });

  // Zoom is clamped to [1, 5]
  assert.equal(session.setZoom(10, { width: 200, height: 100 }).zoom, 5);
  assert.equal(session.setZoom(0.25, { width: 200, height: 100 }).zoom, 1);

  // At zoom 2 on 200x100 viewport: maxX = 200*(2-1)/2 + 24 = 124, maxY = 100*(2-1)/2 + 24 = 74
  session.setZoom(2, { width: 200, height: 100 });
  assert.deepEqual(session.setPan(500, -500, { width: 200, height: 100 }), { zoom: 2, panX: 124, panY: -74 });
  assert.deepEqual(session.resetZoom(), { zoom: 1, panX: 0, panY: 0 });

  // 2) Probe scalar (no HU when slope=1, intercept=0) and out-of-bounds
  assert.deepEqual(session.probeAt(1, 0), {
    x: 1,
    y: 0,
    kind: 'scalar',
    value: 20,
    unit: '',
    label: '(1, 0) · 20',
  });
  assert.equal(session.probeAt(-1, 0), null);
  assert.equal(session.probeAt(2, 0), null);

  // 3) RGB probe
  const rgbDoc = {
    fileName: 'rgb.dcm',
    littleEndian: true,
    datasetNodes: [
      tag('00280002', 3),
      tag('00280004', 'RGB', 'CS'),
      tag('00280006', 0),
      tag('00280010', 1),
      tag('00280011', 2),
      tag('00280100', 8),
      tag('00280101', 8),
      tag('00280102', 7),
      { tag: '7FE00010', rawBytes: Uint8Array.of(10, 20, 30, 200, 150, 100), status: 'unchanged' },
    ],
  };
  session.attachDocument(rgbDoc, 2);
  await session.loadFrame(0);
  assert.deepEqual(session.probeNormalized(0.75, 0.5), {
    x: 1,
    y: 0,
    kind: 'rgb',
    rgb: [200, 150, 100],
    label: '(1, 0) · RGB(200,150,100)',
  });

  // 4) Bitmap cleanup on release() and cancellation of in-flight decode
  let closedCount = 0;
  let resolveSlow;
  let callCount = 0;
  const origCreateBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    writable: true,
    value: async () => {
      callCount++;
      if (callCount === 2) {
        await new Promise((r) => { resolveSlow = r; });
      }
      return { width: 2, height: 2, close() { closedCount++; } };
    },
  });
  t.after(() => {
    if (origCreateBitmap) Object.defineProperty(globalThis, 'createImageBitmap', origCreateBitmap);
    else delete globalThis.createImageBitmap;
  });

  const jpegDoc = {
    fileName: 'jpeg.dcm',
    transferSyntaxInfo: { compressed: true, codec: 'jpeg-baseline' },
    datasetNodes: [
      tag('00280002', 3),
      tag('00280004', 'RGB', 'CS'),
      tag('00280008', 2, 'IS'),
      tag('00280010', 2),
      tag('00280011', 2),
      {
        tag: '7FE00010',
        encapsulated: true,
        fragments: [Uint8Array.of(0xff, 0xd8, 0xff, 0xd9), Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)],
        status: 'unchanged',
      },
    ],
  };

  session.attachDocument(jpegDoc, 3);
  await session.loadFrame(0);
  assert.equal(session.decoded?.kind, 'bitmap');

  // Start a slow decode for frame 1, then release() before it resolves
  const pendingLoad = session.loadFrame(1);
  session.release();
  assert.equal(session.doc, null);
  assert.equal(session.meta, null);
  assert.equal(session.decoded, null);
  assert.equal(closedCount, 1);

  resolveSlow();
  const staleRes = await pendingLoad;
  assert.equal(staleRes.status, 'stale');
  assert.equal(session.decoded, null);
  assert.equal(closedCount, 2);
});
