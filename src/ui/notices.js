/**
 * Centered notice popup for errors and warnings that need a human to read them.
 *
 * Toasts suit "done" confirmations, but they disappear in seconds at the edge of the screen. Errors
 * and warnings go here instead: a native modal <dialog> (top layer, so it also sits above an open
 * modal) that stays until dismissed, keeps its text selectable, and offers Copy. Notices raised while
 * one is open are appended to the same list, so a batch of failures never stacks popups.
 */
import { copyTextToClipboard } from '../utils/uiHelpers.js';
import { icons, escapeHtml } from './icons.js';
import { t } from '../i18n.js';

const SEVERITY = { error: 2, warn: 1 };

export class NoticeCenter {
  /** @param {Document} [doc] */
  constructor(doc = document) {
    this.doc = doc;
    /** @type {Array<{ message: string, type: string }>} */
    this.items = [];
    /** @type {HTMLDialogElement | null} */
    this.dialog = null;
  }

  isOpen() {
    return Boolean(this.dialog?.open);
  }

  /**
   * @param {string} message
   * @param {'error' | 'warn'} [type]
   */
  show(message, type = 'error') {
    const text = String(message ?? '').trim();
    if (!text) return;
    // The same message raised twice in a row (e.g. a repeated keypress) is shown once.
    if (this.isOpen() && this.items.at(-1)?.message === text && this.items.at(-1)?.type === type) return;
    if (!this.isOpen()) this.items = [];
    this.items.push({ message: text, type });
    this._render();
  }

  close() {
    if (this.dialog?.open) this.dialog.close();
  }

  _ensureDialog() {
    if (this.dialog) return this.dialog;
    const dialog = this.doc.createElement('dialog');
    dialog.className = 'notice-dialog';
    dialog.setAttribute('aria-labelledby', 'notice-title');
    // Keys inside the notice belong to it: never let them reach the workspace shortcuts or the
    // modal manager behind it. Esc still closes the dialog through its native cancel action.
    dialog.addEventListener('keydown', (e) => e.stopPropagation());
    dialog.addEventListener('close', () => {
      this.items = [];
    });
    dialog.addEventListener('click', async (e) => {
      const target = /** @type {HTMLElement} */ (e.target);
      if (target === dialog) {
        // Click on the backdrop (outside the card) closes, like the other modals.
        const rect = dialog.querySelector('.notice-card')?.getBoundingClientRect();
        if (rect && (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom)) {
          dialog.close();
        }
        return;
      }
      if (target.closest('[data-notice-close]')) {
        dialog.close();
      } else if (target.closest('[data-notice-copy]')) {
        const btn = target.closest('[data-notice-copy]');
        if (await copyTextToClipboard(this.items.map((item) => item.message).join('\n\n'))) {
          const label = btn.querySelector('span');
          if (label) label.textContent = t('noticeCopied');
        }
      }
    });
    this.doc.body.appendChild(dialog);
    this.dialog = dialog;
    return dialog;
  }

  _render() {
    const dialog = this._ensureDialog();
    const worst = this.items.reduce((max, item) => Math.max(max, SEVERITY[item.type] || 0), 0);
    const type = worst >= 2 ? 'error' : 'warn';
    const listHtml = this.items
      .map((item) => `<li class="notice-item notice-item-${item.type === 'error' ? 'error' : 'warn'}">${escapeHtml(item.message)}</li>`)
      .join('');
    dialog.dataset.type = type;
    dialog.innerHTML = `
      <div class="notice-card">
        <div class="notice-header">
          <span class="notice-icon">${icons.alertCircle(18)}</span>
          <h3 id="notice-title">${escapeHtml(t(type === 'error' ? 'noticeTitleError' : 'noticeTitleWarn'))}</h3>
        </div>
        <ul class="notice-list">${listHtml}</ul>
        <div class="notice-footer">
          <button type="button" class="btn btn-sm" data-notice-copy>${icons.copy(14)} <span>${escapeHtml(t('noticeCopy'))}</span></button>
          <button type="button" class="btn btn-primary" data-notice-close>${escapeHtml(t('modalClose'))}</button>
        </div>
      </div>
    `;
    if (!dialog.open) dialog.showModal();
    dialog.querySelector('[data-notice-close]')?.focus();
  }
}
