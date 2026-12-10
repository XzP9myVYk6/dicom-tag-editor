/**
 * Hierarchical DICOM Tag Tree Table with inline editing,
 * recursive search/filter preservation, status/VR color coding, and keyboard navigation.
 */

import { getVrSpec, NUMERIC_VRS } from '../dicom/vrSpec.js';
import { computeVm } from '../dicom/parser.js';
import { getPhiTagInfo } from '../dicom/phiSpec.js';
import { canEditNodeValue, getReadOnlyTagMessage, isActivePhiNode } from '../dicom/documentSession.js';
import { filterDocumentTree, isFiltering, matchesFilterMode, projectVisibleRows, tokenizeQuery } from '../dicom/tagQuery.js';
import { copyTextToClipboard } from '../utils/uiHelpers.js';
import { openPopupMenu, closePopupMenu } from './popupMenu.js';
import { icons, escapeHtml } from './icons.js';
import { t } from '../i18n.js';

const TEXT_ENCODER = new TextEncoder();

/** Row count from which the desktop tree renders only the rows in view (plus overscan). */
export const VIRTUAL_MIN_ROWS = 400;
const VIRTUAL_OVERSCAN = 24;
const DEFAULT_ROW_HEIGHT = 31;

export class TreeView {
  /**
   * @param {HTMLElement} container
   * @param {import('../state/store.js').AppStore} store
   * @param {{
   *   onToast?: (msg: string, type?: string) => void,
   *   onOpenAddTagForItem?: (item: any, parentSeq: any, section: string) => void,
   * }} [callbacks]
   */
  constructor(container, store, callbacks = {}) {
    this.container = container;
    this.store = store;
    this.callbacks = callbacks;
    this.visibleRows = [];
    this.filterExpansion = new Map();
    this.inlineEditId = null;
    this._virtual = false;
    this._rowHeight = 0;
    this._range = [0, 0];
    this._scrollRaf = 0;

    this.container.addEventListener('scroll', () => this._onScroll(), { passive: true });
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(() => this._onResize()).observe(this.container);
    }
    this.container.addEventListener('click', (e) => this._onClick(e));
    this.container.addEventListener('dblclick', (e) => this._onDblClick(e));
    this.container.addEventListener('keydown', (e) => this._onKeyDown(e));
    this.container.addEventListener('contextmenu', (e) => this._onContextMenu(e));
  }

  async _copyText(str) {
    if (await copyTextToClipboard(str)) {
      this.callbacks.onToast?.(t('toastCopied'), 'ok');
    }
  }

  _onContextMenu(e) {
    const rowEl = e.target.closest('.tree-row[data-kind="tag"], .tree-row[data-kind="item"]');
    if (!rowEl) return;
    const id = rowEl.dataset.rowId;
    const info = this.store.findNodeInfo(id);
    if (!info) return;
    e.preventDefault();
    this._selectRow(id);

    const items = info.isSeqItem
      ? this._buildItemContextItems(info, this.visibleRows.find((row) => row.id === id), id)
      : this._buildTagContextItems(info.node, id, info);

    openPopupMenu({
      x: e.clientX,
      y: e.clientY,
      scrollEl: this.container,
      items,
    });
  }

  _buildItemContextItems(info, row, id) {
    const disabled = info.parentSeq.status === 'deleted' || Boolean(info.ancestorDeleted);
    const items = [];
    if (row?.hasChildren) {
      items.push({
        icon: row.isExpanded ? icons.chevronDown(13) : icons.chevronRight(13),
        label: t(row.isExpanded ? 'treeCollapseBranch' : 'treeExpandBranch'),
        action: () => {
          const current = this.store.findNodeInfo(id);
          if (current?.isSeqItem) this._runItemContextAction(current, 'toggle-item');
        },
      });
    }
    items.push(
      {
        icon: icons.plus(13),
        label: t('inspAddTagInItem'),
        disabled,
        action: () => {
          const current = this.store.findNodeInfo(id);
          if (current?.isSeqItem) this._runItemContextAction(current, 'add-tag-in-item');
        },
      },
      {
        icon: icons.trash(13),
        label: t('inspDeleteSeqItem'),
        danger: true,
        disabled,
        action: () => {
          const current = this.store.findNodeInfo(id);
          if (current?.isSeqItem) this._runItemContextAction(current, 'delete-item');
        },
      }
    );
    return items;
  }

  _runItemContextAction(info, action) {
    if (action === 'toggle-item') {
      this._toggleRow(this.visibleRows.find((row) => row.id === info.item.id));
      return;
    }
    if (info.parentSeq.status === 'deleted' || info.ancestorDeleted) return;
    if (action === 'add-tag-in-item') {
      this.callbacks.onOpenAddTagForItem?.(info.item, info.parentSeq, info.section);
    } else if (action === 'delete-item') {
      this.store.removeSequenceItem(info.item.id);
    }
  }

  _buildTagContextItems(node, id, info = null) {
    const ancestorDeleted = Boolean(info?.ancestorDeleted);
    const canEdit = canEditNodeValue(node, info, this.store.doc);
    const isDeleted = node.status === 'deleted';
    const canDelete = !ancestorDeleted && !getReadOnlyTagMessage(node.tag, this.store.doc);
    const canRevert = canDelete && (node.status === 'modified' || node.status === 'added');

    const runAction = (action) => () => {
      const current = this.store.findNodeInfo(id);
      if (current && !current.isSeqItem) this._runTagContextAction(current.node, action);
    };

    const items = [
      {
        icon: icons.copy(13),
        labelHtml: `${escapeHtml(t('ctxCopyTag'))} <span class="muted mono">${escapeHtml(node.formattedTag)}</span>`,
        action: runAction('copy-tag'),
      },
    ];
    if (!node.isSequence && !node.isBinary) {
      items.push({
        icon: icons.copy(13),
        label: t('ctxCopyValue'),
        action: runAction('copy-val'),
      });
    }
    items.push({
      icon: icons.code(13),
      label: t('ctxCopyLine'),
      action: runAction('copy-line'),
    });

    if (canEdit || canRevert || canDelete) {
      items.push({ sep: true });
    }
    if (canEdit) {
      items.push({
        label: t('ctxEditInline'),
        action: runAction('edit'),
      });
    }
    if (canRevert) {
      items.push({
        icon: icons.rotateCcw(13),
        label: t('ctxRevert'),
        action: runAction('revert'),
      });
    }
    if (canDelete) {
      items.push({
        icon: isDeleted ? icons.rotateCcw(13) : icons.trash(13),
        label: isDeleted ? t('ctxRestore') : t('ctxDelete'),
        danger: !isDeleted,
        action: runAction('delete'),
      });
    }
    return items;
  }

  _runTagContextAction(node, action) {
    if (action === 'copy-tag') {
      this._copyText(node.formattedTag);
    } else if (action === 'copy-val') {
      this._copyText(node.value || '');
    } else if (action === 'copy-line') {
      const vm = computeVm(node);
      const val = node.isBinary || node.isSequence ? node.value || `(${node.vr})` : `[${node.value || ''}]`;
      this._copyText(`${node.formattedTag.toLowerCase()} ${node.vr} ${val} # ${vm} ${node.keyword}`);
    } else if (action === 'edit') {
      this.startInlineEdit(node.id);
    } else if (action === 'revert') {
      this.store.revertNode(node.id);
    } else if (action === 'delete') {
      this.store.toggleDeleteNode(node.id);
    }
  }

  _matchesFilterMode(node, mode) {
    return matchesFilterMode(node, mode);
  }

  /**
   * Recursively filter nodes; keep parent SQ if any descendant matches.
   */
  _filterTree(nodes, tokens, mode) {
    return filterDocumentTree(nodes, { tokens, mode });
  }

  _isFiltering() {
    return isFiltering({ tokens: tokenizeQuery(this.store.searchQuery), mode: this.store.filterMode });
  }

  _buildVisibleRows() {
    return projectVisibleRows(this.store.doc, {
      query: this.store.searchQuery,
      mode: this.store.filterMode,
      expandedIds: this.store.expandedIds,
      filterExpansion: this.filterExpansion,
      sectionLabels: { meta: t('sectionMeta'), main: t('sectionMain') },
    });
  }

  _computeIndent(depth) {
    const isMobile = typeof window !== 'undefined' && window.innerWidth <= 820;
    const maxLevels = isMobile ? 4 : 6;
    const step = isMobile ? 10 : 14;
    return Math.min(Math.max(0, depth - 1), maxLevels) * step + 4;
  }

  _buildTagRowParts(row) {
    const n = row.node;
    const spec = getVrSpec(n.vr);
    const invalid = n.status !== 'deleted' && n.validation && !n.validation.valid;
    const phiInfo = isActivePhiNode(n) ? getPhiTagInfo(n.tag) : null;
    const readOnlyReason = getReadOnlyTagMessage(n.tag, this.store.doc);
    const indent = this._computeIndent(row.depth);

    const vm = computeVm(n);
    const byteLen = n.isSequence
      ? `${(n.items || []).length} itm`
      : n.isBinary
        ? n.rawLength
        : n.status === 'unchanged' && n.rawBytes
          ? n.rawBytes.length
          : spec.fixedLength && (NUMERIC_VRS.has(n.vr) || n.vr === 'AT')
            ? vm * spec.fixedLength
            : TEXT_ENCODER.encode(n.value || '').length;

    let valueHtml;
    if (this.inlineEditId === n.id && canEditNodeValue(n, null, this.store.doc)) {
      valueHtml = `<input class="inline-edit-input" data-inline-id="${n.id}" value="${escapeHtml(n.value)}" />`;
    } else if (n.isSequence) {
      valueHtml = `<span class="val-seq">${(n.items || []).length} item(s)</span>`;
    } else if (n.isBinary) {
      valueHtml = `<span class="val-binary">${escapeHtml(n.value)}</span>`;
    } else if (n.value === '') {
      valueHtml = `<span class="val-empty">(empty)</span>`;
    } else {
      valueHtml = `<span class="val-text" title="${escapeHtml(n.value)}">${escapeHtml(n.value)}</span>`;
    }

    const nameHtml = `
      <span class="tag-name">${escapeHtml(n.keyword !== 'UnknownTag' ? n.keyword : n.name)}</span>
      ${phiInfo ? `<span class="mini-badge badge-phi" title="${escapeHtml(t('inspPhiActionTitle', { action: phiInfo.action }))}">PHI</span>` : ''}
      ${n.isPrivate ? '<span class="mini-badge badge-private">PRIV</span>' : ''}
      ${invalid ? `<span class="mini-badge badge-err" title="${escapeHtml(n.validation.messages.join(' / '))}">${icons.alertCircle(12)}</span>` : ''}
    `;

    const valCellHtml = `
      ${readOnlyReason ? `<button type="button" class="mini-badge tree-readonly-badge" data-tree-readonly tabindex="-1" title="${escapeHtml(t(readOnlyReason))}">${escapeHtml(t('tagReadOnly'))}</button>` : ''}
      ${valueHtml}
    `;

    return { n, spec, invalid, readOnlyReason, indent, vm, byteLen, nameHtml, valCellHtml };
  }

  /**
   * Patch the edited tag and any related mounted rows during live typing.
   * @param {string | null} nodeId
   * @returns {boolean}
   */
  tryPatchEditedNode(nodeId) {
    if (!nodeId || this.inlineEditId || this._isFiltering()) {
      return false;
    }
    const editedRowEl = this._getRowElement(nodeId);
    if (!editedRowEl || !this._patchTagRow(nodeId, editedRowEl)) return false;
    for (const id of this.store.lastAffectedIds) {
      if (id === nodeId) continue;
      const rowEl = this._getRowElement(id);
      if (rowEl && !this._patchTagRow(id, rowEl)) return false;
    }
    return true;
  }

  _patchTagRow(nodeId, rowEl) {
    const row = this.visibleRows.find((r) => r.kind === 'tag' && r.id === nodeId);
    if (!row) return false;

    const { n, invalid, readOnlyReason, vm, byteLen, nameHtml, valCellHtml } = this._buildTagRowParts(row);
    rowEl.classList.remove('status-unchanged', 'status-modified', 'status-added', 'status-deleted', 'has-error');
    rowEl.classList.add(`status-${n.status}`);
    if (invalid) rowEl.classList.add('has-error');

    const nameEl = rowEl.querySelector('.col-name');
    const vmEl = rowEl.querySelector('.col-vm');
    const lenEl = rowEl.querySelector('.col-len');
    const valEl = rowEl.querySelector('.col-val');
    if (!nameEl || !vmEl || !lenEl || !valEl) return false;

    const hadMobBtn = Boolean(valEl.querySelector('[data-mob-inspect]'));
    nameEl.innerHTML = nameHtml;
    vmEl.textContent = String(vm);
    lenEl.textContent = String(byteLen);
    valEl.classList.toggle('has-readonly-badge', Boolean(readOnlyReason));
    valEl.innerHTML = valCellHtml;
    if (hadMobBtn) {
      valEl.insertAdjacentHTML(
        'beforeend',
        `<button class="btn btn-xs btn-primary mob-edit-pill" data-mob-inspect="${rowEl.dataset.rowId}">${escapeHtml(t('mobEditTagBtn'))}</button>`
      );
    }

    return true;
  }

  render(reason) {
    if (reason === 'selection') {
      this._syncSelection();
      return;
    }
    if (reason === 'document' || reason === 'filter' || reason === 'tree') {
      this.filterExpansion.clear();
    }
    if (reason === 'document') {
      this.inlineEditId = null;
    }
    closePopupMenu();
    this.container.setAttribute('aria-label', t('treeLabel'));
    if (!this.store.doc) {
      this.visibleRows = [];
      this._setVirtual(false);
      this.container.innerHTML = '';
      this.container.removeAttribute('aria-activedescendant');
      return;
    }

    const prevScroll = this.container.scrollTop;
    this.visibleRows = this._buildVisibleRows();

    if (this.visibleRows.length === 0) {
      this._setVirtual(false);
      this.container.removeAttribute('aria-activedescendant');
      this.container.innerHTML = `
        <div class="tree-empty">
          <p>${escapeHtml(t('treeEmptyMsg'))}</p>
          <button class="btn btn-sm" data-action="clear-filter">${escapeHtml(t('treeClearFilter'))}</button>
        </div>
      `;
      return;
    }

    if (this._shouldVirtualize()) {
      this._setVirtual(true);
      this._measureRowHeight();
      this._renderWindow(true, prevScroll);
    } else {
      this._setVirtual(false);
      this.container.innerHTML = this.visibleRows.map((row) => this._rowHtml(row)).join('');
      this.container.scrollTop = prevScroll;
      this._syncSelection();
    }
    this._attachInlineEditor();
  }

  _rowHtml(row) {
    const attrs = `id="tree-row-${row.id}" data-row-id="${row.id}" data-kind="${row.kind}" role="treeitem" aria-level="${row.depth + 1}" aria-selected="false"${row.hasChildren ? ` aria-expanded="${row.isExpanded}"` : ''}`;
    const chevron = row.hasChildren
      ? `<button type="button" class="tree-chevron" data-toggle="${row.id}" tabindex="-1" aria-label="${escapeHtml(t(row.isExpanded ? 'treeCollapseBranch' : 'treeExpandBranch'))}">${row.isExpanded ? icons.chevronDown(14) : icons.chevronRight(14)}</button>`
      : '<span class="tree-chevron-spacer"></span>';
    if (row.kind === 'section') {
      return `
        <div class="tree-row tree-section-row section-${row.sectionType}" ${attrs}>
          <div class="col-tag-group">
            ${chevron}
            <span class="section-label">${escapeHtml(row.label)}</span>
            <span class="section-count">${row.count}</span>
          </div>
        </div>
      `;
    }

    if (row.kind === 'item') {
      const indent = this._computeIndent(row.depth);
      return `
        <div class="tree-row tree-item-row" ${attrs}>
          <div class="col-tag" style="padding-left:${indent}px">
            ${chevron}
            <span class="item-badge">Item #${row.itemIndex}</span>
          </div>
          <div class="col-name muted"><span class="tag-name">${escapeHtml(t('seqItemDesc', { n: row.childCount }))}</span></div>
          <div class="col-vr"></div>
          <div class="col-vm"></div>
          <div class="col-len"></div>
          <div class="col-val muted"></div>
        </div>
      `;
    }

    // Standard / Private / SQ tag row
    const { n, spec, invalid, readOnlyReason, indent, vm, byteLen, nameHtml, valCellHtml } = this._buildTagRowParts(row);
    const statusCls = `status-${n.status}`;
    const invalidCls = invalid ? 'has-error' : '';
    const privateCls = n.isPrivate ? 'is-private' : '';
    const seqCls = n.isSequence ? 'is-sequence' : '';
    const metaCls = n.isMeta ? 'is-meta' : '';

    return `
      <div class="tree-row ${statusCls} ${invalidCls} ${privateCls} ${seqCls} ${metaCls}" ${attrs}>
        <div class="col-tag" style="padding-left:${indent}px" title="${n.formattedTag}">
          ${chevron}
          <span class="tag-code">${n.formattedTag}</span>
        </div>
        <div class="col-name" title="${escapeHtml(n.name)} (${escapeHtml(n.keyword)})">
          ${nameHtml}
        </div>
        <div class="col-vr">
          <span class="vr-pill vr-cat-${spec.category}" title="${escapeHtml(spec.name)}">${escapeHtml(n.vr)}</span>
        </div>
        <div class="col-vm">${vm}</div>
        <div class="col-len">${byteLen}</div>
        <div class="col-val${readOnlyReason ? ' has-readonly-badge' : ''}">
          ${valCellHtml}
        </div>
      </div>
    `;
  }

  _attachInlineEditor() {
    if (!this.inlineEditId) return;
    const inp = this.container.querySelector(`input[data-inline-id="${this.inlineEditId}"]`);
    if (!inp) return;
    inp.focus();
    inp.select();
    inp.addEventListener('blur', () => this._commitInlineEdit(inp));
    inp.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        this._commitInlineEdit(inp);
        this.container.focus({ preventScroll: true });
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.inlineEditId = null;
        this.render();
        this.container.focus({ preventScroll: true });
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Windowed rendering: large trees (e.g. enhanced multi-frame functional groups) mount only the
  // rows in view between two spacers, so expanding tens of thousands of rows stays responsive.
  // Rows get one uniform height (measured from a real row) so offsets are index * height.
  // ---------------------------------------------------------------------------

  _isMobileLayout() {
    return typeof window !== 'undefined' && window.innerWidth <= 820;
  }

  _shouldVirtualize() {
    // Mobile uses wrapping two-line cards with variable heights, so it keeps the full render.
    return this.visibleRows.length >= VIRTUAL_MIN_ROWS && !this._isMobileLayout();
  }

  _setVirtual(on) {
    this._virtual = on;
    this._range = [0, 0];
    this.container.classList.toggle('is-virtual', on);
  }

  _measureRowHeight() {
    const probe = this.visibleRows.find((row) => row.kind === 'tag') || this.visibleRows[0];
    this.container.classList.remove('is-virtual');
    this.container.innerHTML = this._rowHtml(probe);
    const height = this.container.firstElementChild?.getBoundingClientRect().height || 0;
    this.container.classList.add('is-virtual');
    this._rowHeight = height >= 12 ? height : DEFAULT_ROW_HEIGHT;
    this.container.style.setProperty('--tree-row-h', `${this._rowHeight}px`);
  }

  _windowFor(scrollTop) {
    const rowHeight = this._rowHeight || DEFAULT_ROW_HEIGHT;
    const total = this.visibleRows.length;
    const viewHeight = this.container.clientHeight || 600;
    const top = Math.min(Math.max(0, scrollTop), Math.max(0, total * rowHeight - viewHeight));
    const first = Math.min(total, Math.floor(top / rowHeight));
    const lastNeeded = Math.min(total, first + Math.ceil(viewHeight / rowHeight) + 1);
    return {
      top,
      needStart: first,
      needEnd: lastNeeded,
      start: Math.max(0, first - VIRTUAL_OVERSCAN),
      end: Math.min(total, lastNeeded + VIRTUAL_OVERSCAN),
    };
  }

  _windowCovers(win) {
    return win.needStart >= this._range[0] && win.needEnd <= this._range[1];
  }

  _renderWindow(force = false, scrollTop = this.container.scrollTop) {
    const win = this._windowFor(scrollTop);
    if (!force && this._windowCovers(win)) return;
    const rowHeight = this._rowHeight || DEFAULT_ROW_HEIGHT;
    const total = this.visibleRows.length;
    this._range = [win.start, win.end];
    const parts = [`<div class="tree-virtual-spacer" aria-hidden="true" style="height:${win.start * rowHeight}px"></div>`];
    for (let i = win.start; i < win.end; i++) parts.push(this._rowHtml(this.visibleRows[i]));
    parts.push(`<div class="tree-virtual-spacer" aria-hidden="true" style="height:${(total - win.end) * rowHeight}px"></div>`);
    this.container.innerHTML = parts.join('');
    if (force) this.container.scrollTop = win.top;
    this._syncSelection();
  }

  _onScroll() {
    if (!this._virtual || this._scrollRaf) return;
    this._scrollRaf = requestAnimationFrame(() => {
      this._scrollRaf = 0;
      if (!this._virtual) return;
      if (this._windowCovers(this._windowFor(this.container.scrollTop))) return;
      // Scrolling the inline editor out of the mounted window commits it instead of losing input.
      if (this.inlineEditId) {
        this.container.querySelector('.inline-edit-input')?.blur();
        if (!this._virtual) return;
      }
      this._renderWindow(false);
    });
  }

  _onResize() {
    if (!this.store.doc || this.visibleRows.length === 0) return;
    if (this._shouldVirtualize() !== this._virtual) {
      this.render('layout');
    } else if (this._virtual) {
      this._renderWindow(false);
    }
  }

  /** Virtual mode: move scrollTop so the row is in view ('nearest' semantics). */
  _scrollRowIntoView(id) {
    const index = this.visibleRows.findIndex((row) => row.id === id);
    if (index < 0) return false;
    const rowHeight = this._rowHeight || DEFAULT_ROW_HEIGHT;
    const rowTop = index * rowHeight;
    const viewTop = this.container.scrollTop;
    const viewHeight = this.container.clientHeight;
    if (rowTop < viewTop) this.container.scrollTop = rowTop;
    else if (rowTop + rowHeight > viewTop + viewHeight) this.container.scrollTop = rowTop + rowHeight - viewHeight;
    return true;
  }

  _getRowElement(id) {
    return this.container.querySelector(`.tree-row[data-row-id="${id}"]`);
  }

  _syncSelection() {
    if (this.visibleRows.length === 0) return;
    const previous = this.container.querySelector('.tree-row.selected');
    const selected = this._getRowElement(this.store.selectedId);
    if (previous !== selected) {
      previous?.classList.remove('selected');
      previous?.setAttribute('aria-selected', 'false');
      previous?.querySelector('[data-mob-inspect]')?.remove();
      if (selected) {
        selected.classList.add('selected');
        selected.setAttribute('aria-selected', 'true');
        if (selected.dataset.kind === 'tag') {
          selected.querySelector('.col-val').insertAdjacentHTML('beforeend',
            `<button class="btn btn-xs btn-primary mob-edit-pill" data-mob-inspect="${selected.dataset.rowId}">${escapeHtml(t('mobEditTagBtn'))}</button>`);
        }
      }
    }

    // A selected row scrolled out of the virtual window has no element; never mark another row.
    const selectionUnmounted = !selected && this._virtual && this.visibleRows.some((row) => row.id === this.store.selectedId);
    const active = selected || (selectionUnmounted ? null : this.container.querySelector('.tree-row'));
    this.container.querySelector('.tree-row.is-active')?.classList.remove('is-active');
    if (!active) {
      this.container.removeAttribute('aria-activedescendant');
      return;
    }
    active.classList.add('is-active');
    this.container.setAttribute('aria-activedescendant', active.id);
  }

  _commitInlineEdit(inputEl) {
    if (!this.inlineEditId || inputEl.dataset.inlineId !== this.inlineEditId || !this.container.contains(inputEl)) return;
    const id = this.inlineEditId;
    const val = inputEl.value;
    this.inlineEditId = null;
    const changed = this.store.updateNodeValue(id, val);
    // Only re-render manually if updateNodeValue did not emit an 'edit' event
    if (!changed) this.render();
  }

  startInlineEdit(nodeId) {
    if (this.store.isBusy) return;
    const info = this.store.findNodeInfo(nodeId);
    if (!info || info.isSeqItem) return;
    if (info.ancestorDeleted) {
      this.callbacks.onToast?.(t('deletedSeqEditErr'), 'info');
      return;
    }
    const readOnlyReason = getReadOnlyTagMessage(info.node.tag, this.store.doc);
    if (readOnlyReason) {
      this.callbacks.onToast?.(t(readOnlyReason), 'info');
      return;
    }
    if (!canEditNodeValue(info.node, info, this.store.doc)) return;
    this.inlineEditId = nodeId;
    if (this._virtual) this._scrollRowIntoView(nodeId);
    this.render();
  }

  _selectRow(id) {
    this.store.selectNode(id);
    this.container.focus({ preventScroll: true });
  }

  _toggleRow(row) {
    if (!row?.hasChildren) return;
    if (this._isFiltering()) {
      this.filterExpansion.set(row.id, !row.isExpanded);
      this.render();
    } else {
      this.store.toggleExpand(row.id);
    }
  }

  _onClick(e) {
    const mobBtn = e.target.closest('[data-mob-inspect]');
    if (mobBtn) {
      e.stopPropagation();
      this.store.selectNode(mobBtn.dataset.mobInspect);
      this.store.setMobileTab('inspector');
      return;
    }

    const clearBtn = e.target.closest('[data-action="clear-filter"]');
    if (clearBtn) {
      this.store.setSearchQuery('');
      this.store.setFilterMode('all');
      return;
    }

    if (e.target.closest('.inline-edit-input')) return;

    const rowEl = e.target.closest('.tree-row');
    if (!rowEl) return;
    const id = rowEl.dataset.rowId;
    this._selectRow(id);
    if (e.target.closest('[data-tree-readonly]')) {
      this.startInlineEdit(id);
      return;
    }
    if (rowEl.dataset.kind === 'section' || e.target.closest('[data-toggle]')) {
      this._toggleRow(this.visibleRows.find((row) => row.id === id));
    }
  }

  _onDblClick(e) {
    if (e.target.closest('button, .inline-edit-input')) return;
    const rowEl = e.target.closest('.tree-row');
    if (!rowEl) return;
    const row = this.visibleRows.find((item) => item.id === rowEl.dataset.rowId);
    if (row?.kind === 'item' || row?.node?.isSequence) {
      this._toggleRow(row);
    } else if (row?.kind === 'tag') {
      this.startInlineEdit(row.id);
    }
  }

  _getPageStep() {
    const viewportHeight = this.container.clientHeight;
    if (!viewportHeight) return 10;
    const rowEl = this._getRowElement(this.store.selectedId) || this.container.querySelector('.tree-row');
    const rowHeight = rowEl?.getBoundingClientRect().height || 28;
    return Math.max(1, Math.floor(viewportHeight / rowHeight) - 1);
  }

  _onKeyDown(e) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
        e.target.closest('button, input, textarea, select, [contenteditable]')) return;
    if (this.visibleRows.length === 0) return;

    const selectedIndex = this.visibleRows.findIndex((row) => row.id === this.store.selectedId);
    const index = Math.max(0, selectedIndex);
    const current = this.visibleRows[index];
    let targetId;

    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp': {
        const step = selectedIndex < 0 ? 0 : e.key === 'ArrowDown' ? 1 : -1;
        const nextIndex = Math.max(0, Math.min(this.visibleRows.length - 1, index + step));
        targetId = this.visibleRows[nextIndex].id;
        break;
      }
      case 'PageDown':
      case 'PageUp': {
        const delta = this._getPageStep() * (e.key === 'PageDown' ? 1 : -1);
        const nextIndex = Math.max(0, Math.min(this.visibleRows.length - 1, index + delta));
        targetId = this.visibleRows[nextIndex].id;
        break;
      }
      case 'Home':
        targetId = this.visibleRows[0].id;
        break;
      case 'End':
        targetId = this.visibleRows[this.visibleRows.length - 1].id;
        break;
      case 'ArrowRight': {
        if (current.hasChildren && !current.isExpanded) {
          e.preventDefault();
          this.store.selectNode(current.id);
          this._toggleRow(current);
          return;
        }
        const next = this.visibleRows[index + 1];
        if (next?.parentId === current.id) targetId = next.id;
        break;
      }
      case 'ArrowLeft':
        if (current.isExpanded) {
          e.preventDefault();
          this.store.selectNode(current.id);
          this._toggleRow(current);
          return;
        }
        targetId = current.parentId;
        break;
      case 'F2':
        if (selectedIndex < 0 || current.kind !== 'tag') return;
        e.preventDefault();
        this.startInlineEdit(current.id);
        return;
      case 'Delete':
        if (selectedIndex < 0 || current.kind !== 'tag') return;
        e.preventDefault();
        this.store.toggleDeleteNode(current.id);
        return;
      default:
        return;
    }

    e.preventDefault();
    if (targetId) {
      this.store.selectNode(targetId);
      this.scrollToNode(targetId);
    }
  }

  scrollToNode(id) {
    requestAnimationFrame(() => {
      if (this._virtual) {
        if (this._scrollRowIntoView(id)) this._renderWindow(false);
        return;
      }
      this._getRowElement(id)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }
}
