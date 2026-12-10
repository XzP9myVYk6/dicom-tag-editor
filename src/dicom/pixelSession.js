/**
 * Stateful, DOM-free Pixel Viewport Session for a single DICOM document.
 * Owns frame decoding/lifecycle, Window/Level state machine (tag/auto/manual),
 * per-frame Enhanced VOI/rescale updates, pixel/HU probing, zoom/pan clamping,
 * and a single unified render/export path so live canvas rendering and PNG export
 * can never diverge.
 */

import {
  extractPixelMeta,
  decodePixelFrame,
  renderFrameToCanvas,
} from './pixelRenderer.js';

export const CT_PRESETS = [
  { key: 'pixelPresetBrain', wc: 40, ww: 80 },
  { key: 'pixelPresetSoft', wc: 40, ww: 400 },
  { key: 'pixelPresetLung', wc: -600, ww: 1500 },
  { key: 'pixelPresetBone', wc: 300, ww: 1500 },
];

export function getWlPrecision(decoded) {
  const range = decoded && decoded.kind === 'scalar' ? Math.abs(decoded.max - decoded.min) : 255;
  if (range < 20) return { step: 0.01, decimals: 2, minWw: 0.01 };
  if (range < 200) return { step: 0.1, decimals: 1, minWw: 0.1 };
  return { step: 1, decimals: 0, minWw: 1 };
}

// Per-frame (Enhanced) VOI resolved by the decoder wins over root-level tag values.
export function getTagWindow(meta, decoded) {
  const wc = decoded?.windowCenter ?? meta?.windowCenter ?? null;
  const ww = decoded?.windowWidth ?? meta?.windowWidth ?? null;
  return { wc, ww };
}

export function formatWlNum(val, decimals) {
  if (!Number.isFinite(val)) return '0';
  return decimals === 0 ? String(Math.round(val)) : String(Number(val.toFixed(decimals)));
}

function closeBitmapSafe(decoded) {
  if (decoded?.kind === 'bitmap') {
    try {
      decoded.bitmap.close?.();
    } catch {
      // ignore already-closed bitmap
    }
  }
}

export class PixelViewportSession {
  /**
   * @param {object | null} [doc]
   * @param {{ pixelVersion?: number, showOverlays?: boolean }} [options]
   */
  constructor(doc = null, options = {}) {
    this.doc = null;
    this.pixelVersion = -1;
    this.meta = null;
    /** @type {import('./pixelRenderer.js').DecodedFrame | null} */
    this.decoded = null;
    this.frameIndex = 0;
    this.windowMode = 'tag'; // 'tag' | 'auto' | 'manual'
    this.wc = 40;
    this.ww = 400;
    this.invert = false;
    this.showOverlays = options.showOverlays ?? true;
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this._renderedFrame = null;
    this._loadToken = 0;

    if (doc) {
      this.attachDocument(doc, options.pixelVersion ?? 0);
    }
  }

  /**
   * Attach or refresh a DICOM document. Switching to a new document resets
   * frame index, invert, and window mode while preserving overlay visibility.
   */
  attachDocument(doc, pixelVersion = 0) {
    if (!doc) {
      const hadDoc = this.doc !== null;
      this.release();
      return { docChanged: hadDoc, meta: null };
    }

    const docChanged = this.doc !== doc;
    if (docChanged) {
      this.release();
      this.frameIndex = 0;
      this.invert = false;
      this.windowMode = 'tag';
    }

    this.doc = doc;
    this.pixelVersion = pixelVersion;
    this.meta = extractPixelMeta(doc);

    if (!docChanged) {
      this.frameIndex = Math.max(
        0,
        Math.min(this.frameIndex, Math.max(0, (this.meta?.numberOfFrames || 1) - 1)),
      );
    }

    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;

    return { docChanged, meta: this.meta };
  }

  /**
   * Release decoded frame resources (e.g. ImageBitmap) without detaching doc/meta.
   */
  releaseDecoded() {
    closeBitmapSafe(this.decoded);
    this.decoded = null;
    this._renderedFrame = null;
  }

  /**
   * Release all decoded resources, invalidate in-flight loads, and detach the document.
   */
  release() {
    this._loadToken++;
    this.releaseDecoded();
    this.doc = null;
    this.meta = null;
    this.pixelVersion = -1;
  }

  /**
   * Decode and activate a frame, cancelling any superseded async loads.
   * For scalar frames in 'tag' or 'auto' mode, updates wc/ww via resolveWindow().
   */
  /** @param {number} [frameIndex] @param {{ validate?: () => boolean }} [options] */
  async loadFrame(frameIndex = this.frameIndex, { validate } = {}) {
    const token = ++this._loadToken;
    const doc = this.doc;
    const meta = this.meta;
    const pixelVersion = this.pixelVersion;

    if (!meta) {
      this.releaseDecoded();
      return { status: 'empty', meta: null, decoded: null };
    }

    const totalFrames = meta.numberOfFrames || 1;
    const targetFrame = Math.max(0, Math.min(totalFrames - 1, Math.trunc(frameIndex)));
    this.frameIndex = targetFrame;

    /** @type {import('./pixelRenderer.js').DecodedFrame} */
    let decoded;
    try {
      decoded = await decodePixelFrame(meta, targetFrame);
    } catch (err) {
      decoded = { kind: 'unsupported', reason: err.message };
    }

    if (token !== this._loadToken || doc !== this.doc || (validate && !validate())) {
      closeBitmapSafe(decoded);
      return { status: 'stale', meta, decoded: null };
    }

    this.releaseDecoded();
    this.decoded = decoded;

    if (decoded.kind === 'unsupported') {
      return { status: 'unsupported', meta, decoded };
    }

    if (decoded.kind === 'scalar' && this.windowMode !== 'manual') {
      const win = this.resolveWindow(decoded, meta, this.windowMode);
      this.wc = win.wc;
      this.ww = win.ww;
    }

    this._renderedFrame = { doc, pixelVersion, frameIndex: targetFrame };
    return {
      status: 'ready',
      meta,
      decoded,
      window: this.resolveWindow(decoded, meta),
    };
  }

  /**
   * Single resolution path for Window/Level used by state transitions,
   * live canvas rendering, and PNG export.
   */
  resolveWindow(decoded = this.decoded, meta = this.meta, mode = this.windowMode) {
    if (!decoded || decoded.kind !== 'scalar') {
      return { wc: null, ww: null, mode };
    }
    if (mode === 'manual') {
      return { wc: this.wc, ww: this.ww, mode: 'manual' };
    }
    const { wc, ww } = mode === 'tag' ? getTagWindow(meta, decoded) : {};
    return {
      wc: wc ?? decoded.autoWC,
      ww: ww > 0 ? ww : decoded.autoWW,
      mode,
    };
  }

  getWlPrecision(decoded = this.decoded) {
    return getWlPrecision(decoded);
  }

  getTagWindow(decoded = this.decoded, meta = this.meta) {
    return getTagWindow(meta, decoded);
  }

  hasTagWindow(decoded = this.decoded, meta = this.meta) {
    return getTagWindow(meta, decoded).wc !== null;
  }

  setWindowMode(mode) {
    if (mode !== 'tag' && mode !== 'auto' && mode !== 'manual') {
      throw new Error(`Invalid window mode: ${mode}`);
    }
    this.windowMode = mode;
    if (this.decoded?.kind === 'scalar' && mode !== 'manual') {
      const win = this.resolveWindow(this.decoded, this.meta, mode);
      this.wc = win.wc;
      this.ww = win.ww;
    }
    return { wc: this.wc, ww: this.ww, mode: this.windowMode };
  }

  resetWindow() {
    return this.setWindowMode('tag');
  }

  setManualWindow(wc, ww) {
    this.windowMode = 'manual';
    const prec = getWlPrecision(this.decoded);
    if (wc !== undefined && Number.isFinite(wc)) {
      this.wc = wc;
    }
    if (ww !== undefined && Number.isFinite(ww)) {
      this.ww = Math.max(prec.minWw, ww);
    }
    return { wc: this.wc, ww: this.ww, mode: this.windowMode };
  }

  applyPreset(presetOrWc, ww) {
    let targetWc = presetOrWc;
    let targetWw = ww;
    if (typeof presetOrWc === 'string') {
      const found = CT_PRESETS.find((p) => p.key === presetOrWc);
      if (!found) return null;
      targetWc = found.wc;
      targetWw = found.ww;
    } else if (presetOrWc && typeof presetOrWc === 'object') {
      targetWc = presetOrWc.wc;
      targetWw = presetOrWc.ww;
    }
    return this.setManualWindow(targetWc, targetWw);
  }

  applyWindowDrag(dx, dy, startWc = this.wc, startWw = this.ww, divisor = 250) {
    const decoded = this.decoded;
    if (!decoded || decoded.kind !== 'scalar') return null;
    this.windowMode = 'manual';
    const prec = getWlPrecision(decoded);
    const range = Math.max(prec.minWw, Math.abs(decoded.max - decoded.min));
    const scale = range / divisor;
    const rawWw = Math.max(prec.minWw, startWw + dx * scale);
    const rawWc = startWc + dy * scale;
    this.ww = prec.decimals === 0 ? Math.round(rawWw) : Number(rawWw.toFixed(prec.decimals));
    this.wc = prec.decimals === 0 ? Math.round(rawWc) : Number(rawWc.toFixed(prec.decimals));
    return { wc: this.wc, ww: this.ww, mode: this.windowMode };
  }

  setInvert(value) {
    this.invert = Boolean(value);
    return this.invert;
  }

  toggleInvert() {
    this.invert = !this.invert;
    return this.invert;
  }

  setShowOverlays(value) {
    this.showOverlays = Boolean(value);
    return this.showOverlays;
  }

  toggleOverlays() {
    this.showOverlays = !this.showOverlays;
    return this.showOverlays;
  }

  clampPan(viewport = null) {
    if (this.zoom <= 1) {
      this.panX = 0;
      this.panY = 0;
      return { zoom: this.zoom, panX: 0, panY: 0 };
    }
    const baseW = viewport?.width || 256;
    const baseH = viewport?.height || 256;
    const maxX = Math.max(0, (baseW * (this.zoom - 1)) / 2 + 24);
    const maxY = Math.max(0, (baseH * (this.zoom - 1)) / 2 + 24);
    this.panX = Math.max(-maxX, Math.min(maxX, this.panX));
    this.panY = Math.max(-maxY, Math.min(maxY, this.panY));
    return { zoom: this.zoom, panX: this.panX, panY: this.panY };
  }

  setZoom(nextZoom, viewport = null) {
    this.zoom = Math.max(1, Math.min(5, Number(nextZoom.toFixed(2))));
    return this.clampPan(viewport);
  }

  zoomBy(delta, viewport = null) {
    return this.setZoom(this.zoom + delta, viewport);
  }

  setPan(panX, panY, viewport = null) {
    this.panX = panX;
    this.panY = panY;
    return this.clampPan(viewport);
  }

  panBy(dx, dy, viewport = null) {
    return this.setPan(this.panX + dx, this.panY + dy, viewport);
  }

  resetZoom() {
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    return { zoom: 1, panX: 0, panY: 0 };
  }

  /**
   * Probe pixel/HU value at image-space coordinates (x, y).
   */
  probeAt(x, y) {
    const decoded = this.decoded;
    const meta = this.meta;
    if (!decoded || !meta || decoded.kind === 'unsupported') return null;
    const px = Math.floor(x);
    const py = Math.floor(y);
    if (px < 0 || py < 0 || px >= decoded.width || py >= decoded.height) return null;

    const idx = py * decoded.width + px;
    if (decoded.kind === 'scalar') {
      const value = decoded.values[idx];
      const slope = decoded.rescaleSlope ?? meta.rescaleSlope ?? 1;
      const intercept = decoded.rescaleIntercept ?? meta.rescaleIntercept ?? 0;
      const unit = intercept !== 0 || slope !== 1 ? 'HU' : '';
      const formatted = Number.isInteger(value) ? String(value) : value.toFixed(1);
      return {
        x: px,
        y: py,
        kind: 'scalar',
        value,
        unit,
        label: `(${px}, ${py}) · ${formatted}${unit ? ` ${unit}` : ''}`,
      };
    }

    if (decoded.kind === 'rgb') {
      const p = idx * 4;
      const r = decoded.rgba[p];
      const g = decoded.rgba[p + 1];
      const b = decoded.rgba[p + 2];
      return {
        x: px,
        y: py,
        kind: 'rgb',
        rgb: [r, g, b],
        label: `(${px}, ${py}) · RGB(${r},${g},${b})`,
      };
    }

    return {
      x: px,
      y: py,
      kind: decoded.kind,
      label: `(${px}, ${py})`,
    };
  }

  /**
   * Probe using normalized [0, 1) coordinates relative to rendered canvas bounds.
   */
  probeNormalized(normX, normY) {
    const decoded = this.decoded;
    if (!decoded || decoded.kind === 'unsupported') return null;
    return this.probeAt(normX * decoded.width, normY * decoded.height);
  }

  /**
   * Compute canonical render options for both live rendering and PNG export.
   */
  getRenderOptions(decoded = this.decoded, meta = this.meta, overrides = {}) {
    const mode = overrides.windowMode ?? this.windowMode;
    const win = this.resolveWindow(decoded, meta, mode);
    return {
      wc: win.wc,
      ww: win.ww,
      invert: overrides.invert ?? this.invert,
      showOverlays: overrides.showOverlays ?? this.showOverlays,
    };
  }

  /**
   * Render the current (or provided) decoded frame onto a canvas using the
   * canonical render options.
   */
  renderToCanvas(canvas, decoded = this.decoded, meta = this.meta) {
    if (!canvas || !decoded || !meta || decoded.kind === 'unsupported') return false;
    const options = this.getRenderOptions(decoded, meta);
    renderFrameToCanvas(canvas, decoded, meta, options);
    return true;
  }

  /**
   * Produce a rendered canvas for export using the exact same W/L, invert, and
   * overlay resolution path as live rendering. Reuses `existingCanvas` only when
   * it matches the requested document, pixelVersion, and frameIndex.
   * @param {{ doc?: object, pixelVersion?: number, frameIndex?: number, createCanvas?: () => any,
   *   existingCanvas?: any, forceRedecode?: boolean }} [options]
   */
  async exportFrame({
    doc = this.doc,
    pixelVersion = this.pixelVersion,
    frameIndex,
    createCanvas,
    existingCanvas = null,
    forceRedecode = false,
  } = {}) {
    const meta = extractPixelMeta(doc);
    if (!meta) return null;

    const sameDoc = this.doc === doc;
    const selectedFrame = frameIndex ?? (sameDoc ? this.frameIndex : 0);
    const targetFrame = Math.max(0, Math.min(meta.numberOfFrames - 1, Math.trunc(selectedFrame)));
    const sameRendered =
      !forceRedecode &&
      this._renderedFrame?.doc === doc &&
      this._renderedFrame.pixelVersion === pixelVersion &&
      this._renderedFrame.frameIndex === targetFrame;

    if (sameRendered && existingCanvas) {
      return {
        canvas: existingCanvas,
        meta,
        frameIndex: targetFrame,
        window: this.resolveWindow(this.decoded, meta),
        reused: true,
      };
    }

    if (typeof createCanvas !== 'function') {
      throw new Error('exportFrame requires a createCanvas factory.');
    }

    if (sameRendered && this.decoded && this.decoded.kind !== 'unsupported') {
      const canvas = createCanvas();
      const options = this.getRenderOptions(this.decoded, meta);
      renderFrameToCanvas(canvas, this.decoded, meta, options);
      return {
        canvas,
        meta,
        frameIndex: targetFrame,
        window: { wc: options.wc, ww: options.ww, mode: this.windowMode },
        reused: false,
      };
    }

    const decoded = await decodePixelFrame(meta, targetFrame);
    if (decoded.kind === 'unsupported') {
      throw new Error(decoded.reason);
    }

    const canvas = createCanvas();
    const windowMode = sameDoc ? this.windowMode : 'tag';
    const invert = sameDoc ? this.invert : false;
    const options = this.getRenderOptions(decoded, meta, {
      windowMode,
      invert,
      showOverlays: this.showOverlays,
    });

    try {
      renderFrameToCanvas(canvas, decoded, meta, options);
    } finally {
      closeBitmapSafe(decoded);
    }

    return {
      canvas,
      meta,
      frameIndex: targetFrame,
      window: { wc: options.wc, ww: options.ww, mode: windowMode },
      reused: false,
    };
  }
}

export function createPixelSession(doc = null, options = {}) {
  return new PixelViewportSession(doc, options);
}
