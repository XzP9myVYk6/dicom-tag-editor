/**
 * Collapsible Pixel Preview Dock Panel.
 * Thin DOM and pointer-event adapter over PixelViewportSession.
 */

import { extractPixelMeta } from '../dicom/pixelRenderer.js';
import {
  CT_PRESETS,
  PixelViewportSession,
  formatWlNum,
} from '../dicom/pixelSession.js';
import { icons, escapeHtml } from './icons.js';
import { t, getLang } from '../i18n.js';
import { downloadBlobBytes, stripDicomBaseName } from '../utils/uiHelpers.js';

export class PixelPanel {
  /**
   * @param {HTMLElement} container
   * @param {import('../state/store.js').AppStore} store
   * @param {(message: string) => void} [onExportError]
   */
  constructor(container, store, onExportError) {
    this.container = container;
    this.store = store;
    this.onExportError = onExportError;
    this.session = new PixelViewportSession();
    this._lastPixelVersion = -1;
    this._lastLang = null;
    this._lastFullMode = false;
    this._renderedUiSig = null;
    this._dragMode = null; // 'wl' | 'pan'
    this._dragStart = null;
    this._cleanupDrag = null;

    this.container.addEventListener('click', (e) => {
      if (e.target.closest('[data-pixel-expand]')) {
        e.stopPropagation();
        this.store.setViewMode('pixel');
        return;
      }
      if (e.target.closest('[data-pixel-exit]')) {
        e.stopPropagation();
        this.store.setViewMode('tree');
        return;
      }
      if (e.target.closest('[data-pixel-toggle]')) {
        if (window.innerWidth > 820 && this.store.viewMode !== 'pixel') {
          this.store.togglePixelPanel();
        }
      }
    });

    this.container.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('[data-pixel-toggle]')) {
        if (window.innerWidth > 820 && this.store.viewMode !== 'pixel' && !e.target.closest('button')) {
          e.preventDefault();
          this.store.togglePixelPanel();
        }
      }
    });
  }

  // Compatibility accessors delegating to PixelViewportSession
  get _previewDoc() { return this.session.doc; }
  get _meta() { return this.session.meta; }
  get _decoded() { return this.session.decoded; }
  get _frameIndex() { return this.session.frameIndex; }
  set _frameIndex(value) { this.session.frameIndex = value; }
  get _windowMode() { return this.session.windowMode; }
  set _windowMode(value) { this.session.windowMode = value; }
  get _wc() { return this.session.wc; }
  set _wc(value) { this.session.wc = value; }
  get _ww() { return this.session.ww; }
  set _ww(value) { this.session.ww = value; }
  get _invert() { return this.session.invert; }
  set _invert(value) { this.session.invert = value; }
  get _showOverlays() { return this.session.showOverlays; }
  set _showOverlays(value) { this.session.showOverlays = value; }

  _endActiveDrag() {
    if (this._cleanupDrag) {
      const fn = this._cleanupDrag;
      this._cleanupDrag = null;
      fn();
    }
    this._dragMode = null;
    this._dragStart = null;
  }

  pruneStaleDoc() {
    const doc = this.session.doc;
    if (!doc) return;
    const files = this.store.files;
    const stillOpen = Array.isArray(files)
      ? files.some((f) => f.doc === doc)
      : doc === this.store.doc;
    if (!stillOpen) this.suspend();
  }

  suspend() {
    if (!this.session.doc) return;
    this._endActiveDrag();
    this.session.release();
    this._lastPixelVersion = -1;
    this._renderedUiSig = null;
    this.container.innerHTML = '';
  }

  _headerHtml(meta, isCollapsed) {
    const isFull = this.store.viewMode === 'pixel';
    const isMobile = window.innerWidth <= 820;
    const canToggle = !isMobile && !isFull;
    const chev = canToggle ? (isCollapsed ? icons.chevronRight(14) : icons.chevronDown(14)) : '';
    const metaPill = meta
      ? `<span class="pixel-meta-pill">${meta.cols}×${meta.rows} · ${meta.bitsStored}/${meta.bitsAllocated}b${isCollapsed ? '' : ` · ${escapeHtml(meta.photometric)}`}</span>`
      : '';
    const actionBtn = isFull
      ? `<button type="button" class="btn btn-xs" data-pixel-exit="true">${icons.x(13)}<span>${escapeHtml(t('rawExitBtn'))}</span></button>`
      : meta
        ? `<button type="button" class="btn-icon pixel-expand-btn" data-pixel-expand="true" title="${escapeHtml(t('pixelExpandTitle'))}">${icons.maximize(13)}</button>`
        : '';
    return `
      <div class="pixel-header ${canToggle ? 'pixel-header-toggle' : ''}" ${canToggle ? `data-pixel-toggle="true" role="button" tabindex="0" title="${escapeHtml(t('pixelToggleHint'))}"` : ''}>
        <span class="pixel-title">${chev}${icons.image(15)} ${escapeHtml(t('pixelTitle'))}</span>
        <div class="pixel-header-right">
          ${metaPill}
          ${actionBtn}
        </div>
      </div>
    `;
  }

  _viewportSize() {
    const wrap = this.container.querySelector('#pixel-canvas-wrap');
    const canvas = this.container.querySelector('#pixel-canvas');
    return {
      width: canvas?.clientWidth || wrap?.clientWidth || 256,
      height: canvas?.clientHeight || wrap?.clientHeight || 256,
    };
  }

  fitCanvas() {
    const wrap = this.container.querySelector('#pixel-canvas-wrap');
    const canvas = this.container.querySelector('#pixel-canvas');
    const decoded = this.session.decoded;
    if (!wrap || !canvas || !decoded || decoded.kind === 'unsupported') return;

    if (this.store.viewMode !== 'pixel') {
      canvas.style.width = '';
      canvas.style.height = '';
      return;
    }

    const availW = wrap.clientWidth;
    const availH = wrap.clientHeight;
    if (availW <= 0 || availH <= 0) return;

    const scale = Math.min(availW / decoded.width, availH / decoded.height);
    canvas.style.width = `${Math.max(1, Math.floor(decoded.width * scale))}px`;
    canvas.style.height = `${Math.max(1, Math.floor(decoded.height * scale))}px`;
  }

  async sync(force = false) {
    const isFull = this.store.viewMode === 'pixel';
    const isMobile = window.innerWidth <= 820;
    if (isMobile) {
      const shouldHide = !isFull && this.store.mobileTab !== 'pixel';
      this.container.classList.toggle('hidden', shouldHide);
      this.container.classList.remove('collapsed');
      if (shouldHide) {
        this.suspend();
        return;
      }
    } else {
      this.container.classList.remove('hidden');
      const collapsed = !isFull && !this.store.showPixelPanel;
      this.container.classList.toggle('collapsed', collapsed);

      if (collapsed) {
        this._lastFullMode = false;
        this.suspend();
        const meta = this.store.doc ? extractPixelMeta(this.store.doc) : null;
        this.container.innerHTML = this._headerHtml(meta, true);
        return;
      }
    }

    if (!this.store.doc) {
      this.suspend();
      this._lastLang = null;
      this._lastFullMode = isFull;
      this.container.innerHTML = `
        ${this._headerHtml(null, false)}
        <div class="pixel-empty">${escapeHtml(t('pixelEmptyNoDoc'))}</div>
      `;
      return;
    }

    const curLang = getLang();
    if (
      !force &&
      this._lastPixelVersion === this.store.pixelVersion &&
      this._lastLang === curLang &&
      this.session.decoded &&
      this.container.querySelector('#pixel-canvas, .pixel-unsupported, .pixel-empty')
    ) {
      if (this._lastFullMode !== isFull) {
        this._lastFullMode = isFull;
        const oldHeader = this.container.querySelector('.pixel-header');
        if (oldHeader) oldHeader.outerHTML = this._headerHtml(this.session.meta, false);
        requestAnimationFrame(() => this.fitCanvas());
      } else if (isFull) {
        requestAnimationFrame(() => this.fitCanvas());
      }
      return;
    }

    if (this.session.doc !== this.store.doc) this.suspend();
    this._lastPixelVersion = this.store.pixelVersion;
    this._lastLang = curLang;
    this._lastFullMode = isFull;

    this.session.attachDocument(this.store.doc, this.store.pixelVersion);
    await this._loadAndDrawFrame();
  }

  async _loadAndDrawFrame() {
    const doc = this.session.doc;
    const pixelVersion = this._lastPixelVersion;
    const result = await this.session.loadFrame(this.session.frameIndex, {
      validate: () => doc === this.store.doc && pixelVersion === this.store.pixelVersion,
    });

    if (result.status === 'stale') return;

    if (result.status === 'empty') {
      this._endActiveDrag();
      this._renderedUiSig = null;
      this.container.innerHTML = `
        ${this._headerHtml(null, false)}
        <div class="pixel-empty">${escapeHtml(t('pixelEmptyNoTag'))}</div>
      `;
      return;
    }

    const { meta, decoded } = result;
    if (result.status === 'unsupported') {
      this._endActiveDrag();
      this._renderedUiSig = null;
      this.container.innerHTML = `
        ${this._headerHtml(meta, false)}
        <div class="pixel-unsupported">
          <div class="pixel-ts-badge">${escapeHtml(meta.transferSyntaxName)}</div>
          <p>${escapeHtml(decoded.reason)}</p>
        </div>
        <div class="pixel-controls">${this._frameControlsHtml(meta)}</div>
      `;
      this._bindControls();
      return;
    }

    const uiSig = [
      decoded.kind,
      meta.numberOfFrames > 1 ? 1 : 0,
      meta.overlays?.length || 0,
      this.session.hasTagWindow(decoded, meta) ? 1 : 0,
      meta.cols, meta.rows, meta.bitsStored, meta.bitsAllocated, meta.photometric,
      this._lastLang || '',
    ].join('|');

    if (this._renderedUiSig === uiSig && this.container.querySelector('#pixel-canvas')) {
      this._updateUiInPlace(meta, decoded);
    } else {
      this._renderUi(meta, decoded);
      this._renderedUiSig = uiSig;
    }
    this._redrawCanvas();
    this.fitCanvas();
    this._applyCanvasTransform();
  }

  _frameControlsHtml(meta) {
    if (meta.numberOfFrames <= 1) return '';
    return `
      <label class="wl-row">
        <span>Frame</span>
        <input type="range" id="pixel-frame" min="0" max="${meta.numberOfFrames - 1}" step="1" value="${this.session.frameIndex}" />
        <span class="wl-num" id="pixel-frame-num">${this.session.frameIndex + 1}/${meta.numberOfFrames}</span>
      </label>`;
  }

  _updateUiInPlace(meta, decoded) {
    const frameSlider = this.container.querySelector('#pixel-frame');
    const frameLbl = this.container.querySelector('#pixel-frame-num');
    if (frameSlider) {
      frameSlider.max = String(Math.max(0, meta.numberOfFrames - 1));
      if (Number(frameSlider.value) !== this.session.frameIndex) {
        frameSlider.value = String(this.session.frameIndex);
      }
    }
    if (frameLbl) {
      frameLbl.textContent = `${this.session.frameIndex + 1}/${meta.numberOfFrames}`;
    }
    const invertBtn = this.container.querySelector('#btn-pixel-invert');
    if (invertBtn) invertBtn.classList.toggle('btn-primary', this.session.invert);
    const overlayBtn = this.container.querySelector('#btn-pixel-overlay');
    if (overlayBtn) overlayBtn.classList.toggle('btn-primary', this.session.showOverlays);
    if (decoded.kind === 'scalar') {
      const prec = this.session.getWlPrecision(decoded);
      const wcSlider = this.container.querySelector('#wl-wc');
      const wwSlider = this.container.querySelector('#wl-ww');
      if (wcSlider) wcSlider.step = String(prec.step);
      if (wwSlider) {
        wwSlider.min = String(prec.minWw);
        wwSlider.step = String(prec.step);
      }
      this._updateWlReadout();
    }
  }

  _renderUi(meta, decoded) {
    this._endActiveDrag();
    const isScalar = decoded.kind === 'scalar';
    const prec = this.session.getWlPrecision(decoded);
    const minVal = isScalar ? Math.min(-1024, Math.floor(decoded.min), Math.floor(this.session.wc)) : 0;
    const maxVal = isScalar ? Math.max(1500, Math.ceil(decoded.max), Math.ceil(this.session.wc)) : 255;
    const maxW = isScalar ? Math.max(2000, Math.ceil((decoded.max - decoded.min) * 2), Math.ceil(this.session.ww)) : 512;
    const wcStr = formatWlNum(this.session.wc, prec.decimals);
    const wwStr = formatWlNum(this.session.ww, prec.decimals);

    const presetBtns = isScalar
      ? `<div class="pixel-presets">
          ${CT_PRESETS.map(
            (p) => `<button class="btn btn-xs" data-wl-preset="${p.wc},${p.ww}" title="WC ${p.wc} / WW ${p.ww}">${escapeHtml(t(p.key))}</button>`
          ).join('')}
        </div>`
      : '';

    this.container.innerHTML = `
      ${this._headerHtml(meta, false)}
      <div class="pixel-canvas-wrap" id="pixel-canvas-wrap" title="${escapeHtml(t('pixelCanvasHintV3'))}">
        <canvas id="pixel-canvas"></canvas>
        ${isScalar ? `<div class="pixel-hud" id="pixel-hud">WC: ${wcStr} / WW: ${wwStr}</div>` : ''}
        <div class="pixel-hud pixel-hud-tr hidden" id="pixel-probe"></div>
      </div>
      <div class="pixel-controls">
        ${isScalar ? `
          <label class="wl-row">
            <span>WC</span>
            <input type="range" id="wl-wc" min="${minVal}" max="${maxVal}" step="${prec.step}" value="${wcStr}" />
            <span class="wl-num" id="wl-wc-num">${wcStr}</span>
          </label>
          <label class="wl-row">
            <span>WW</span>
            <input type="range" id="wl-ww" min="${prec.minWw}" max="${maxW}" step="${prec.step}" value="${wwStr}" />
            <span class="wl-num" id="wl-ww-num">${wwStr}</span>
          </label>
        ` : ''}
        ${this._frameControlsHtml(meta)}
        ${presetBtns}
        <div class="pixel-btn-row">
          <button class="btn btn-xs ${this.session.invert ? 'btn-primary' : ''}" id="btn-pixel-invert">${icons.contrast(13)} ${escapeHtml(t('pixelInvert'))}</button>
          ${(meta.overlays?.length || 0) > 0 ? `<button class="btn btn-xs ${this.session.showOverlays ? 'btn-primary' : ''}" id="btn-pixel-overlay" title="${escapeHtml(t('pixelOverlayTitle', { n: meta.overlays.length }))}">${icons.layers(12)} ${escapeHtml(t('pixelOverlay'))}${meta.overlays.length > 1 ? ` (${meta.overlays.length})` : ''}</button>` : ''}
          ${isScalar ? `<button class="btn btn-xs" id="btn-pixel-auto">${escapeHtml(t('pixelAutoWl'))}</button>` : ''}
          ${isScalar && this.session.hasTagWindow(decoded, meta) ? `<button class="btn btn-xs" id="btn-pixel-tag-wl">${escapeHtml(t('pixelTagWl'))}</button>` : ''}
          <button class="btn btn-xs" id="btn-pixel-png" title="${escapeHtml(t('pixelExportPngTitle'))}">${icons.download(12)} PNG</button>
          <span class="pixel-zoom-group">
            <button class="btn btn-xs" id="btn-zoom-out" title="Zoom Out">-</button>
            <button class="btn btn-xs" id="btn-zoom-reset" title="Reset Zoom">${escapeHtml(t('pixelZoomReset'))}</button>
            <button class="btn btn-xs" id="btn-zoom-in" title="Zoom In">+</button>
          </span>
        </div>
      </div>
    `;

    this._bindControls();
  }

  _applyCanvasTransform() {
    const { zoom, panX, panY } = this.session.clampPan(this._viewportSize());
    const canvas = this.container.querySelector('#pixel-canvas');
    if (!canvas) return;
    canvas.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
  }

  _bindControls() {
    const wrap = this.container.querySelector('#pixel-canvas-wrap');
    const canvas = this.container.querySelector('#pixel-canvas');
    const probeEl = this.container.querySelector('#pixel-probe');
    const wcSlider = this.container.querySelector('#wl-wc');
    const wwSlider = this.container.querySelector('#wl-ww');
    const frameSlider = this.container.querySelector('#pixel-frame');
    const invertBtn = this.container.querySelector('#btn-pixel-invert');
    const overlayBtn = this.container.querySelector('#btn-pixel-overlay');
    const autoBtn = this.container.querySelector('#btn-pixel-auto');
    const tagWlBtn = this.container.querySelector('#btn-pixel-tag-wl');
    const pngBtn = this.container.querySelector('#btn-pixel-png');
    const zoomInBtn = this.container.querySelector('#btn-zoom-in');
    const zoomOutBtn = this.container.querySelector('#btn-zoom-out');
    const zoomResetBtn = this.container.querySelector('#btn-zoom-reset');

    if (wcSlider) {
      wcSlider.addEventListener('input', () => {
        this.session.setManualWindow(Number(wcSlider.value), undefined);
        this._updateWlReadout();
        this._redrawCanvas();
      });
    }
    if (wwSlider) {
      wwSlider.addEventListener('input', () => {
        this.session.setManualWindow(undefined, Number(wwSlider.value));
        this._updateWlReadout();
        this._redrawCanvas();
      });
    }
    if (frameSlider) {
      frameSlider.addEventListener('input', async () => {
        const totalFrames = this.session.meta?.numberOfFrames || 1;
        this.session.frameIndex = Math.max(0, Math.min(totalFrames - 1, Number(frameSlider.value)));
        const lbl = this.container.querySelector('#pixel-frame-num');
        if (lbl) lbl.textContent = `${this.session.frameIndex + 1}/${totalFrames}`;
        await this._loadAndDrawFrame();
      });
    }

    this.container.querySelectorAll('[data-wl-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [wc, ww] = btn.dataset.wlPreset.split(',').map(Number);
        this.session.applyPreset(wc, ww);
        this._updateWlReadout();
        this._redrawCanvas();
      });
    });

    if (invertBtn) {
      invertBtn.addEventListener('click', () => {
        const inverted = this.session.toggleInvert();
        invertBtn.classList.toggle('btn-primary', inverted);
        this._redrawCanvas();
      });
    }
    if (overlayBtn) {
      overlayBtn.addEventListener('click', () => {
        const shown = this.session.toggleOverlays();
        overlayBtn.classList.toggle('btn-primary', shown);
        this._redrawCanvas();
      });
    }
    if (autoBtn) {
      autoBtn.addEventListener('click', () => {
        this.session.setWindowMode('auto');
        this._updateWlReadout();
        this._redrawCanvas();
      });
    }
    if (tagWlBtn) {
      tagWlBtn.addEventListener('click', () => {
        this.session.setWindowMode('tag');
        this._updateWlReadout();
        this._redrawCanvas();
      });
    }
    if (pngBtn) {
      pngBtn.addEventListener('click', () => this.exportPng());
    }

    if (zoomInBtn) zoomInBtn.addEventListener('click', () => {
      this.session.zoomBy(0.5, this._viewportSize());
      this._applyCanvasTransform();
    });
    if (zoomOutBtn) zoomOutBtn.addEventListener('click', () => {
      this.session.zoomBy(-0.5, this._viewportSize());
      this._applyCanvasTransform();
    });
    if (zoomResetBtn) {
      zoomResetBtn.addEventListener('click', () => {
        this.session.resetZoom();
        this._applyCanvasTransform();
      });
    }

    if (wrap && canvas) {
      wrap.addEventListener('wheel', (e) => {
        e.preventDefault();
        this.session.zoomBy(e.deltaY < 0 ? 0.25 : -0.25, this._viewportSize());
        this._applyCanvasTransform();
      }, { passive: false });

      canvas.addEventListener('mousemove', (e) => {
        if (!probeEl || this._dragMode) return;
        const rect = canvas.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const probe = this.session.probeNormalized(
          (e.clientX - rect.left) / rect.width,
          (e.clientY - rect.top) / rect.height,
        );
        if (!probe) {
          probeEl.classList.add('hidden');
          return;
        }
        probeEl.textContent = probe.label;
        probeEl.classList.remove('hidden');
      });

      canvas.addEventListener('mouseleave', () => {
        if (probeEl) probeEl.classList.add('hidden');
      });

      const applyWlDrag = (dx, dy, divisor) => {
        if (!this._dragStart) return;
        const next = this.session.applyWindowDrag(dx, dy, this._dragStart.wc, this._dragStart.ww, divisor);
        if (!next) return;
        this._updateWlReadout();
        this._redrawCanvas();
      };

      const onMove = (e) => {
        if (!this._dragMode || !this._dragStart) return;
        const dx = e.clientX - this._dragStart.x;
        const dy = e.clientY - this._dragStart.y;
        if (this._dragMode === 'pan') {
          this.session.setPan(this._dragStart.panX + dx, this._dragStart.panY + dy, this._viewportSize());
          this._applyCanvasTransform();
        } else if (this._dragMode === 'wl') {
          applyWlDrag(dx, dy, 250);
        }
      };
      const onUp = () => {
        this._endActiveDrag();
      };

      wrap.addEventListener('mousedown', (e) => {
        this._endActiveDrag();
        if (e.shiftKey || e.button === 1) {
          if (this.session.zoom <= 1) return;
          e.preventDefault();
          this._dragMode = 'pan';
          this._dragStart = { x: e.clientX, y: e.clientY, panX: this.session.panX, panY: this.session.panY };
        } else if (e.button === 0 && this.session.decoded?.kind === 'scalar') {
          this._dragMode = 'wl';
          this._dragStart = { x: e.clientX, y: e.clientY, wc: this.session.wc, ww: this.session.ww };
        } else {
          return;
        }
        window.addEventListener?.('mousemove', onMove);
        window.addEventListener?.('mouseup', onUp);
        window.addEventListener?.('blur', onUp);
        this._cleanupDrag = () => {
          window.removeEventListener?.('mousemove', onMove);
          window.removeEventListener?.('mouseup', onUp);
          window.removeEventListener?.('blur', onUp);
        };
      });

      canvas.addEventListener('touchstart', (e) => {
        if (this.session.decoded?.kind !== 'scalar' || e.touches.length !== 1) return;
        this._endActiveDrag();
        e.preventDefault();
        const pt = e.touches[0];
        this._dragMode = 'wl';
        this._dragStart = { x: pt.clientX, y: pt.clientY, wc: this.session.wc, ww: this.session.ww };
      }, { passive: false });

      canvas.addEventListener('touchmove', (e) => {
        if (this._dragMode !== 'wl' || !this._dragStart || e.touches.length !== 1) return;
        e.preventDefault();
        const pt = e.touches[0];
        applyWlDrag(pt.clientX - this._dragStart.x, pt.clientY - this._dragStart.y, 220);
      }, { passive: false });

      const endTouch = () => this._endActiveDrag();
      canvas.addEventListener('touchend', endTouch);
      canvas.addEventListener('touchcancel', endTouch);
    }
  }

  _updateWlReadout() {
    const prec = this.session.getWlPrecision();
    const wcStr = formatWlNum(this.session.wc, prec.decimals);
    const wwStr = formatWlNum(this.session.ww, prec.decimals);
    const wcSlider = this.container.querySelector('#wl-wc');
    const wwSlider = this.container.querySelector('#wl-ww');
    const wcNum = this.container.querySelector('#wl-wc-num');
    const wwNum = this.container.querySelector('#wl-ww-num');
    const hud = this.container.querySelector('#pixel-hud');
    if (wcSlider) {
      if (this.session.wc < Number(wcSlider.min)) wcSlider.min = String(Math.floor(this.session.wc));
      if (this.session.wc > Number(wcSlider.max)) wcSlider.max = String(Math.ceil(this.session.wc));
      wcSlider.value = wcStr;
    }
    if (wwSlider) {
      if (this.session.ww > Number(wwSlider.max)) wwSlider.max = String(Math.ceil(this.session.ww));
      wwSlider.value = wwStr;
    }
    if (wcNum) wcNum.textContent = wcStr;
    if (wwNum) wwNum.textContent = wwStr;
    if (hud) hud.textContent = `WC: ${wcStr} / WW: ${wwStr}`;
  }

  async exportPng() {
    const { doc, pixelVersion } = this.store;
    try {
      const exported = await this.session.exportFrame({
        doc,
        pixelVersion,
        existingCanvas: this.container.querySelector?.('#pixel-canvas') || null,
        createCanvas: () => document.createElement('canvas'),
      });
      if (!exported) return false;

      const base = stripDicomBaseName(doc.fileName);
      const frameSuffix = exported.meta.numberOfFrames > 1 ? `_f${exported.frameIndex + 1}` : '';
      const blob = await new Promise((resolve) => exported.canvas.toBlob(resolve, 'image/png'));
      if (!blob) throw new Error(t('pixelErrPng'));
      downloadBlobBytes(blob, 'image/png', `${base}${frameSuffix}.png`);
      return true;
    } catch (err) {
      this.onExportError?.(err.message);
      return false;
    }
  }

  _redrawCanvas() {
    const canvas = this.container.querySelector('#pixel-canvas');
    this.session.renderToCanvas(canvas);
  }
}
