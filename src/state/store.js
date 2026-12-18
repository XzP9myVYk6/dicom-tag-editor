/**
 * Multi-file workspace, lazy parsing, and application UI state.
 * Each file entry owns its live document and history through its session.
 */

import { validateVrValue } from '../dicom/vrSpec.js';
import { tagHex } from '../dicom/dictionary.js';
import { parseDicomBuffer } from '../dicom/parser.js';
import {
  DicomDocumentSession,
  countDocChanges,
  getReadOnlyTagMessage,
  hasPixelData,
} from '../dicom/documentSession.js';
import {
  ANONYMIZE_PRESET_TAGS,
  applyAnonymizationToSessions,
  isPreservedUidNode,
  previewAnonymization,
} from '../dicom/anonymizer.js';
import { isSrDocument } from '../dicom/srParser.js';
import { UNDECLARED_CHARSET_MODES, getUndeclaredCharsetMode, setUndeclaredCharsetMode } from '../dicom/charset.js';
import { getLang, setLang as setI18nLang } from '../i18n.js';

export { ANONYMIZE_PRESET_TAGS, isPreservedUidNode };
export {
  canEditNodeValue,
  canRestoreDeletedNode,
  countDocChanges,
  getReadOnlyTagMessage,
  hasPixelData,
  isMediaStorageSopClassSynced,
} from '../dicom/documentSession.js';

let _fileIdSeq = 1;
function nextFileId() {
  return `file_${_fileIdSeq++}`;
}

async function isSameFile(entry, item) {
  try {
    if (entry.fileHandle && item.fileHandle) {
      return await entry.fileHandle.isSameEntry(item.fileHandle);
    }
    if (!entry.sourceFile || !item.sourceFile) {
      return Boolean(entry.arrayBuffer && entry.arrayBuffer === item.arrayBuffer);
    }
    if (entry.sourceFile === item.sourceFile) return true;
    const size = item.sourceFile.size;
    if (entry.sourceFile.size !== size) return false;
    const chunkSize = 1024 * 1024;
    for (let start = 0; start < size; start += chunkSize) {
      const end = start + chunkSize;
      const [a, b] = await Promise.all([
        entry.sourceFile.slice(start, end).arrayBuffer(),
        item.sourceFile.slice(start, end).arrayBuffer(),
      ]);
      const other = new Uint8Array(b);
      if (!new Uint8Array(a).every((byte, index) => byte === other[index])) return false;
    }
    return true;
  } catch {
    // If we cannot compare the original files, keep both entries.
    return false;
  }
}

/** First-visit theme follows the OS until the user picks one in Settings. */
function systemTheme() {
  try {
    return globalThis.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function safeStorageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeStorageSet(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore restricted storage environments
  }
}

export class AppStore {
  constructor() {
    /** @type {Array<{
     *   id: string,
     *   name: string,
     *   size: number,
     *   sourceFile: File|null,
     *   arrayBuffer: ArrayBuffer|null,
     *   fileHandle: any,
     *   doc: any,
     *   error: string|null,
     *   session: DicomDocumentSession,
     * }>} */
    this.files = [];
    this.activeFileId = null;

    this.searchQuery = '';
    this.filterMode = 'all'; // 'all' | 'modified' | 'invalid' | 'sequence' | 'private' | 'meta'
    this.showPixelPanel = true;
    this._userPrefPixelOpen = true;
    this.showFileList = false;
    this._userToggledFileList = false;
    this.viewMode = 'tree'; // 'tree' | 'pixel' | 'sr' | 'raw' | 'compare'
    this.compareFileAId = null;
    this.compareFileBId = null;
    this.mobileTab = 'tree'; // 'files' | 'tree' | 'inspector' | 'pixel'
    const savedTheme = safeStorageGet('dcm_editor_theme');
    this.theme = savedTheme === 'light' || savedTheme === 'dark' ? savedTheme : systemTheme();
    this.uiStyle = safeStorageGet('dcm_editor_ui') === 'raw' ? 'raw' : 'modern';
    const savedCharsetMode = safeStorageGet('dcm_editor_undeclared_charset');
    if (UNDECLARED_CHARSET_MODES.includes(savedCharsetMode)) setUndeclaredCharsetMode(savedCharsetMode);
    this.undeclaredCharsetMode = getUndeclaredCharsetMode();
    this.lang = getLang();
    this.listeners = new Set();
    this.pixelVersion = 0;
    this.workspaceVersion = 0;
    this._activeOpToken = 0;
    this._pendingParses = new WeakMap();
    this.anonymizing = false;
    this._batchEditing = false;
    this._busyDepth = 0;
  }

  get isBusy() {
    return Boolean(this.anonymizing || this._batchEditing || this._busyDepth > 0);
  }

  async runBusy(task) {
    this._busyDepth += 1;
    try {
      this.emit('busy');
      return await task();
    } finally {
      this._busyDepth = Math.max(0, this._busyDepth - 1);
      try { this.emit('busy'); } catch { /* preserve primary outcome */ }
    }
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(reason = 'state') {
    if (this.viewMode === 'sr' && (!this.doc || !isSrDocument(this.doc))) {
      this.viewMode = 'tree';
    }
    if (this.viewMode === 'pixel' && (!this.doc || !hasPixelData(this.doc))) {
      this.viewMode = 'tree';
    }
    for (const fn of this.listeners) fn(reason);
  }

  setTheme(theme) {
    this.theme = theme;
    safeStorageSet('dcm_editor_theme', theme);
    this.emit('theme');
  }

  setUiStyle(style) {
    const next = style === 'raw' ? 'raw' : 'modern';
    this.uiStyle = next;
    safeStorageSet('dcm_editor_ui', next);
    this.emit('uiStyle');
  }

  setLang(lang) {
    setI18nLang(lang);
    this.lang = getLang();
    const revalidate = (nodes) => {
      for (const n of nodes || []) {
        if (!n.isBinary && !n.isSequence) {
          n.validation = validateVrValue(n.vr, n.value, n.tag);
        }
        if (n.isSequence && n.items) {
          for (const item of n.items) revalidate(item.children);
        }
      }
    };
    for (const entry of this.files) {
      if (entry.doc) {
        revalidate(entry.doc.metaNodes);
        revalidate(entry.doc.datasetNodes);
      }
    }
    this.emit('lang');
  }

  togglePixelPanel() {
    this.showPixelPanel = !this.showPixelPanel;
    const hasPixel = Boolean(
      this.doc?.datasetNodes?.some((n) => n.tag === '7FE00010' && n.status !== 'deleted')
    );
    if (hasPixel) {
      this._userPrefPixelOpen = this.showPixelPanel;
    }
    this.emit('layout');
  }

  toggleFileList() {
    this._userToggledFileList = true;
    this.showFileList = !this.showFileList;
    this.emit('layout');
  }

  get compareMode() {
    return this.viewMode === 'compare';
  }

  set compareMode(val) {
    if (val) {
      this.viewMode = 'compare';
    } else if (this.viewMode === 'compare') {
      this.viewMode = 'tree';
    }
  }

  setViewMode(mode) {
    if (mode === 'compare') {
      this.enterCompareMode();
      return;
    }
    if (mode === 'pixel') {
      if (!this.doc || !hasPixelData(this.doc)) return;
      if (this.viewMode === 'pixel' && this.mobileTab === 'tree') return;
      this.viewMode = 'pixel';
      this.mobileTab = 'tree';
      this.emit('view');
      return;
    }
    if (mode === 'sr') {
      if (!this.doc || !isSrDocument(this.doc)) return;
      if (this.viewMode === 'sr' && this.mobileTab === 'tree') return;
      this.viewMode = 'sr';
      this.mobileTab = 'tree';
      this.emit('view');
      return;
    }
    if (mode === 'raw') {
      if (!this.doc) return;
      if (this.viewMode === 'raw' && this.mobileTab === 'tree') return;
      this.viewMode = 'raw';
      this.mobileTab = 'tree';
      this.emit('view');
      return;
    }
    if (this.viewMode !== 'tree') {
      this.viewMode = 'tree';
      this.emit('view');
    }
  }

  enterCompareMode(fileAId = null, fileBId = null) {
    if (this.files.length < 2) return;
    const validIds = new Set(this.files.map((f) => f.id));
    let a = fileAId && validIds.has(fileAId)
      ? fileAId
      : this.compareFileAId && validIds.has(this.compareFileAId)
        ? this.compareFileAId
        : this.activeFileId || this.files[0].id;
    let b = fileBId && validIds.has(fileBId)
      ? fileBId
      : this.compareFileBId && validIds.has(this.compareFileBId) && this.compareFileBId !== a
        ? this.compareFileBId
        : (this.files.find((f) => f.id !== a) || this.files[1]).id;
    this.compareFileAId = a;
    this.compareFileBId = b;
    this.compareMode = true;
    this.mobileTab = 'tree';
    this.emit('compare');
  }

  exitCompareMode() {
    if (!this.compareMode) return;
    this.compareMode = false;
    this.emit('compare');
  }

  setCompareFiles(fileAId, fileBId) {
    if (this.files.length < 2) return;
    const validIds = new Set(this.files.map((f) => f.id));
    const prevA = this.compareFileAId;
    const prevB = this.compareFileBId;
    let nextA = fileAId && validIds.has(fileAId) ? fileAId : prevA;
    let nextB = fileBId && validIds.has(fileBId) ? fileBId : prevB;

    if (nextA && nextA === nextB) {
      if (nextA !== prevA && prevA && validIds.has(prevA)) {
        nextB = prevA;
      } else if (nextB !== prevB && prevB && validIds.has(prevB)) {
        nextA = prevB;
      } else {
        const other = this.files.find((f) => f.id !== nextA);
        if (other) nextB = other.id;
      }
    }

    this.compareFileAId = nextA;
    this.compareFileBId = nextB;
    this.emit('compare');
  }

  setMobileTab(tab) {
    if (this.mobileTab === tab) return;
    this.mobileTab = tab;
    this.emit('layout');
  }

  getActiveEntry() {
    return this.files.find((f) => f.id === this.activeFileId) || null;
  }

  get doc() {
    return this.getActiveEntry()?.session.doc ?? null;
  }

  set doc(doc) {
    const session = this.getActiveEntry()?.session;
    if (session && session.doc !== doc) session.setDocument(doc);
  }

  get fileHandle() {
    return this.getActiveEntry()?.fileHandle ?? null;
  }

  set fileHandle(handle) {
    const entry = this.getActiveEntry();
    if (entry) entry.fileHandle = handle;
  }

  get selectedId() {
    return this.getActiveEntry()?.session.selectedId ?? null;
  }

  set selectedId(id) {
    const entry = this.getActiveEntry();
    if (entry) entry.session.selectedId = id;
  }

  get expandedIds() {
    return this.getActiveEntry()?.session.expandedIds ?? new Set(['__meta__', '__main__']);
  }

  set expandedIds(ids) {
    const entry = this.getActiveEntry();
    if (entry) entry.session.expandedIds = ids;
  }

  get undoStack() {
    return this.getActiveEntry()?.session.undoStack ?? [];
  }

  set undoStack(stack) {
    const entry = this.getActiveEntry();
    if (entry) entry.session.undoStack = stack;
  }

  get redoStack() {
    return this.getActiveEntry()?.session.redoStack ?? [];
  }

  set redoStack(stack) {
    const entry = this.getActiveEntry();
    if (entry) entry.session.redoStack = stack;
  }

  get lastEditedNodeId() {
    return this.getActiveEntry()?.session.lastEditNodeId ?? null;
  }

  get lastAffectedIds() {
    return this.getActiveEntry()?.session.lastAffectedIds ?? [];
  }

  _activateEntry(entry) {
    this.activeFileId = entry?.id ?? null;
    if (!entry && (this.viewMode === 'sr' || this.viewMode === 'pixel')) this.viewMode = 'tree';
    // Auto-collapse Pixel Preview when opening non-image DICOMs (e.g. SR, RT Plan).
    if (entry?.doc) {
      this.showPixelPanel = hasPixelData(entry.doc) ? this._userPrefPixelOpen : false;
    }
  }

  /**
   * Ensure a file entry has been parsed into a live DICOM document (lazy parsing).
   */
  async ensureEntryParsed(entry) {
    if (!entry) return null;
    if (entry.doc) return entry.doc;
    if (this._pendingParses.has(entry)) return this._pendingParses.get(entry);
    const pending = this._parseEntry(entry);
    this._pendingParses.set(entry, pending);
    try {
      return await pending;
    } finally {
      this._pendingParses.delete(entry);
    }
  }

  async _parseEntry(entry) {
    try {
      const buf = entry.arrayBuffer || (entry.sourceFile ? await entry.sourceFile.arrayBuffer() : null);
      if (!buf) throw new Error('No file data available');
      const doc = await parseDicomBuffer(buf, entry.name);
      entry.session.setDocument(doc);
      if (doc.wasGzipped) entry.fileHandle = null;
      entry.error = null;
      entry.errorCode = null;
      entry.errorDetails = null;
      entry.arrayBuffer = null; // free duplicate raw buffer once parsed
      return doc;
    } catch (err) {
      entry.error = err.message || 'Parse error';
      entry.errorCode = err.code || null;
      entry.errorDetails = err.details || null;
      throw err;
    }
  }

  /**
   * Load a single pre-parsed document (e.g. sample DICOM). Replaces current list unless append=true.
   */
  loadDocument(doc, fileHandle = null, { append = false } = {}) {
    this._activeOpToken++;
    const entry = {
      id: nextFileId(),
      name: doc.fileName,
      size: doc.fileSize || 0,
      sourceFile: null,
      arrayBuffer: null,
      fileHandle: doc.wasGzipped ? null : fileHandle,
      session: new DicomDocumentSession(doc),
      get doc() { return this.session.doc; },
      error: null,
    };

    if (append && this.files.length > 0) {
      this.files.push(entry);
      if (!this._userToggledFileList && this.files.length > 1) this.showFileList = true;
    } else {
      this.files = [entry];
      this.showFileList = false;
      this._userToggledFileList = false;
      this.viewMode = 'tree';
      this.compareFileAId = null;
      this.compareFileBId = null;
      this.workspaceVersion++;
    }

    this.compareMode = false;
    this._activateEntry(entry);
    this.searchQuery = '';
    this.filterMode = 'all';
    this.mobileTab = 'tree';
    this.pixelVersion++;
    this.emit('document');
  }

  /**
   * Register one or multiple files (File / ArrayBuffer / FileSystemFileHandle) with lazy parsing.
   * Defaults to appending to existing open files, checking candidate duplicates by identity or contents,
   * and activating the first newly added file (or switching to the existing duplicate).
   * @param {Array<{ name: string, size?: number, sourceFile?: File, arrayBuffer?: ArrayBuffer, fileHandle?: any }>} items
   * @param {{ append?: boolean }} [opts]
   */
  async loadFileItems(items, { append = true } = {}) {
    if (!items || items.length === 0) return { loadedCount: 0, addedCount: 0, totalCount: this.files.length };
    const opToken = ++this._activeOpToken;
    const startWorkspaceVersion = this.workspaceVersion;

    const hadExisting = append && this.files.length > 0;
    const newEntries = [];
    let firstExistingMatch = null;

    for (const it of items) {
      const size = it.size ?? it.sourceFile?.size ?? it.arrayBuffer?.byteLength ?? 0;
      let duplicate = null;
      for (const entry of hadExisting ? this.files.slice() : []) {
        if (entry.name === it.name && entry.size === size && await isSameFile(entry, it)) {
          duplicate = entry;
          break;
        }
      }
      if (opToken !== this._activeOpToken || startWorkspaceVersion !== this.workspaceVersion) {
        return { loadedCount: 0, addedCount: 0, totalCount: this.files.length, stale: true };
      }
      if (duplicate) {
        firstExistingMatch ??= duplicate;
        continue;
      }
      newEntries.push({
        id: nextFileId(),
        name: it.name,
        size,
        sourceFile: it.sourceFile || null,
        arrayBuffer: it.arrayBuffer || null,
        fileHandle: it.fileHandle || null,
        session: new DicomDocumentSession(),
        get doc() { return this.session.doc; },
        error: null,
      });
    }

    if (opToken !== this._activeOpToken || startWorkspaceVersion !== this.workspaceVersion) {
      return { loadedCount: 0, addedCount: 0, totalCount: this.files.length, stale: true };
    }

    // All dropped/selected files were already open -> switch to the existing entry
    if (hadExisting && newEntries.length === 0 && firstExistingMatch) {
      if (!this.files.includes(firstExistingMatch)) {
        return { loadedCount: 0, addedCount: 0, totalCount: this.files.length, stale: true };
      }
      await this.switchToFile(firstExistingMatch.id);
      if (this.activeFileId !== firstExistingMatch.id) {
        return { loadedCount: 0, addedCount: 0, totalCount: this.files.length, stale: true };
      }
      return {
        loadedCount: 0,
        addedCount: 0,
        totalCount: this.files.length,
        alreadyOpenEntry: firstExistingMatch,
      };
    }

    if (hadExisting) {
      this.files.push(...newEntries);
    } else {
      this.files = newEntries;
      this.activeFileId = null;
      this.viewMode = 'tree';
      this.compareFileAId = null;
      this.compareFileBId = null;
      this.workspaceVersion++;
    }
    const loadWorkspaceVersion = this.workspaceVersion;

    if (!this._userToggledFileList && this.files.length > 1) {
      this.showFileList = true;
    } else if (!hadExisting) {
      this.showFileList = false;
      this._userToggledFileList = false;
    }

    // Parse and activate the first newly added valid file
    let activated = null;
    let firstError = null;
    const failedEntries = [];
    for (const entry of newEntries) {
      try {
        await this.ensureEntryParsed(entry);
        activated = entry;
        break;
      } catch (err) {
        if (!firstError) firstError = err;
        failedEntries.push({ fileName: entry.name, size: entry.size, error: err });
      }
    }

    const isStale = opToken !== this._activeOpToken || loadWorkspaceVersion !== this.workspaceVersion;

    if (!activated) {
      const failedSet = new Set(newEntries);
      if (isStale) {
        const hadFailedInCurrent = this.files.some((f) => failedSet.has(f));
        if (hadFailedInCurrent) {
          this.files = this.files.filter((f) => !failedSet.has(f));
          if (this.files.length <= 1) {
            this.showFileList = false;
            this.compareMode = false;
            this.compareFileAId = null;
            this.compareFileBId = null;
          }
          this.emit('files');
        }
      } else if (!hadExisting) {
        this._resetEmptyWorkspace();
      } else {
        this.files = this.files.filter((f) => !failedSet.has(f));
        if (this.files.length <= 1) {
          this.showFileList = false;
          this.compareMode = false;
          this.compareFileAId = null;
          this.compareFileBId = null;
        }
        this.emit('files');
      }
      const finalErr = firstError || new Error('Failed to parse DICOM file(s).');
      finalErr.failures = failedEntries;
      if (isStale) finalErr.stale = true;
      throw finalErr;
    }

    const canRecoverSameWorkspace =
      loadWorkspaceVersion === this.workspaceVersion &&
      !this.doc &&
      !this.activeFileId &&
      this.files.includes(activated);

    if ((isStale && !canRecoverSameWorkspace) || !this.files.includes(activated)) {
      if (this.files.includes(activated)) {
        this.emit('files');
      }
      return {
        loadedCount: newEntries.length,
        addedCount: newEntries.length,
        wasAppended: hadExisting,
        totalCount: this.files.length,
        activeEntry: this.getActiveEntry(),
        failedEntries,
        stale: true,
      };
    }

    this.compareMode = false;
    this._activateEntry(activated);
    this.searchQuery = '';
    this.filterMode = 'all';
    this.mobileTab = 'tree';
    this.pixelVersion++;
    this.emit('document');
    return {
      loadedCount: newEntries.length,
      addedCount: newEntries.length,
      wasAppended: hadExisting,
      totalCount: this.files.length,
      activeEntry: activated,
      failedEntries,
    };
  }

  /**
   * Switch active file in the multi-file list (lazy-parsing if needed).
   * Cancels stale in-flight switches and exits Compare mode cleanly.
   */
  async switchToFile(fileId) {
    const target = this.files.find((f) => f.id === fileId);
    if (!target) return;

    const opToken = ++this._activeOpToken;
    if (this.activeFileId === fileId) {
      if (this.compareMode) {
        this.compareMode = false;
        this.emit('compare');
      }
      return;
    }

    await this.ensureEntryParsed(target);
    if (opToken !== this._activeOpToken || !this.files.includes(target)) return;
    this.compareMode = false;
    this._activateEntry(target);
    this.pixelVersion++;
    this.emit('document');
  }

  _resetEmptyWorkspace() {
    this.files = [];
    this.showFileList = false;
    this._userToggledFileList = false;
    this.viewMode = 'tree'; // 'tree' | 'pixel' | 'sr' | 'raw' | 'compare'
    this.compareFileAId = null;
    this.compareFileBId = null;
    this.searchQuery = '';
    this.filterMode = 'all';
    this.mobileTab = 'tree';
    this.workspaceVersion++;
    this._activateEntry(null);
    this.pixelVersion++;
    this.emit('document');
  }

  /**
   * Remove a file from the open files list.
   */
  async removeFile(fileId) {
    return this.removeFiles([fileId]);
  }

  /**
   * Reorder an open file tab/entry relative to another entry.
   */
  reorderFile(fromId, toId, insertAfter = false) {
    if (!fromId || !toId || fromId === toId) return;
    const fromIdx = this.files.findIndex((f) => f.id === fromId);
    const toIdx = this.files.findIndex((f) => f.id === toId);
    if (fromIdx < 0 || toIdx < 0) return;

    const [moved] = this.files.splice(fromIdx, 1);
    let targetIdx = this.files.findIndex((f) => f.id === toId);
    if (targetIdx < 0) {
      this.files.push(moved);
    } else {
      if (insertAfter) targetIdx += 1;
      this.files.splice(targetIdx, 0, moved);
    }
    this.emit('files');
  }

  /**
   * Remove multiple files at once (e.g. "Close Others" or "Close to the Right").
   */
  async removeFiles(fileIds) {
    const idSet = new Set(fileIds || []);
    if (idSet.size === 0) return;

    const wasActive = idSet.has(this.activeFileId);
    const firstRemovedIdx = this.files.findIndex((f) => idSet.has(f.id));
    if (firstRemovedIdx < 0) return;
    this.files = this.files.filter((f) => !idSet.has(f.id));

    if (this.files.length <= 1) {
      this.showFileList = false;
      this._userToggledFileList = false;
      this.compareMode = false;
      this.compareFileAId = null;
      this.compareFileBId = null;
    } else if (this.compareMode) {
      const validIds = new Set(this.files.map((f) => f.id));
      if (!validIds.has(this.compareFileAId)) {
        this.compareFileAId = (this.files.find((f) => f.id !== this.compareFileBId) || this.files[0]).id;
      }
      if (!validIds.has(this.compareFileBId)) {
        this.compareFileBId = (this.files.find((f) => f.id !== this.compareFileAId) || this.files[0]).id;
      }
    }

    if (this.files.length === 0) {
      this._activeOpToken++;
      this._resetEmptyWorkspace();
      return;
    }

    if (wasActive) {
      const opToken = ++this._activeOpToken;
      this._activateEntry(null);
      const idx = firstRemovedIdx;
      const next = this.files.slice(idx).concat(this.files.slice(0, idx).reverse());
      let active = null;
      const fallbackErrors = [];
      for (const entry of next) {
        try {
          await this.ensureEntryParsed(entry);
          if (opToken !== this._activeOpToken) return { fallbackErrors };
          if (this.files.includes(entry)) {
            active = entry;
            break;
          }
        } catch (err) {
          if (opToken !== this._activeOpToken) return { fallbackErrors };
          fallbackErrors.push({ fileName: entry.name, size: entry.size, error: err });
          continue;
        }
      }
      if (opToken !== this._activeOpToken) return { fallbackErrors };
      if (!active) {
        this._resetEmptyWorkspace();
        return { fallbackErrors };
      }
      this._activateEntry(active);
      this.pixelVersion++;
      this.emit('document');
      return { fallbackErrors };
    } else {
      this.emit('files');
      return { fallbackErrors: [] };
    }
  }

  /**
   * Count total unsaved tag modifications across all open files.
   */
  getTotalUnsavedChanges() {
    let total = 0;
    for (const entry of this.files) {
      if (entry.doc) total += countDocChanges(entry.doc);
    }
    return total;
  }

  /**
   * Reset all loaded files and return to the initial welcome screen.
   */
  closeAll() {
    this._activeOpToken++;
    this._resetEmptyWorkspace();
  }

  selectNode(id) {
    if (this.selectedId === id) return;
    this.selectedId = id;
    this.emit('selection');
  }

  toggleExpand(id) {
    if (this.expandedIds.has(id)) this.expandedIds.delete(id);
    else this.expandedIds.add(id);
    this.emit('tree');
  }

  expandAll() {
    const session = this.getActiveEntry()?.session;
    if (!session?.doc) return;
    session.expandAll();
    this.emit('tree');
  }

  collapseAll() {
    this.getActiveEntry()?.session.collapseAll();
    this.emit('tree');
  }

  /** Expand just the ancestors of a node so a jump can scroll to it. */
  revealNode(id) {
    if (this.getActiveEntry()?.session.revealNode(id)) this.emit('tree');
  }

  setSearchQuery(q) {
    this.searchQuery = q;
    this.emit('filter');
  }

  setFilterMode(mode) {
    this.filterMode = mode;
    this.emit('filter');
  }

  /**
   * Find a node by ID across Meta and Main Dataset (recursively in SQ items).
   * Returns node info along with clickable breadcrumb objects.
   */
  findNodeInfo(targetId) {
    return this.getActiveEntry()?.session.findNodeInfo(targetId) ?? null;
  }

  getSpecificCharacterSet() {
    return this.getActiveEntry()?.session.getSpecificCharacterSet() ?? '';
  }

  getOriginalSequenceItemCount(node) {
    return this.getActiveEntry()?.session.getOriginalSequenceItemCount(node) ?? (node.items || []).length;
  }

  getDocumentRevision(doc) {
    return this.files.find((entry) => entry.doc === doc)?.session.revision ?? 0;
  }

  _editActive(edit) {
    const session = this.getActiveEntry()?.session;
    if (!session?.doc || this.isBusy) return;
    const before = session.revision;
    const result = edit(session);
    if (session.revision !== before) {
      if (session.lastEditAffectsPixel) this.pixelVersion++;
      this.emit('edit');
    }
    return result;
  }

  canUndo() {
    return this.getActiveEntry()?.session.canUndo() ?? false;
  }

  canRedo() {
    return this.getActiveEntry()?.session.canRedo() ?? false;
  }

  endUndoCoalescing(doc = this.doc) {
    this.files.find((entry) => entry.doc === doc)?.session.endUndoCoalescing();
  }

  undo() {
    this._editActive((session) => session.undo());
  }

  redo() {
    this._editActive((session) => session.redo());
  }

  updateNodeValue(nodeId, newValue, opts) {
    return this._editActive((session) => session.updateNodeValue(nodeId, newValue, opts)) ?? false;
  }

  revertNode(nodeId) {
    return this._editActive((session) => session.revertNode(nodeId));
  }

  toggleDeleteNode(nodeId) {
    return this._editActive((session) => session.toggleDeleteNode(nodeId));
  }

  addTag(params) {
    const result = this._editActive((session) => session.addTag(params));
    if (result?.duplicate) this.emit('selection');
    return result ?? null;
  }

  addSequenceItem(seqNodeId) {
    this._editActive((session) => session.addSequenceItem(seqNodeId));
  }

  removeSequenceItem(itemId) {
    this._editActive((session) => session.removeSequenceItem(itemId));
  }

  ensureUtf8Charset() {
    this._editActive((session) => session.ensureUtf8Charset());
  }

  convertGuessedCharsetToUtf8() {
    return this._editActive((session) => session.convertGuessedCharsetToUtf8()) || 0;
  }

  /**
   * Change how undeclared non-ASCII text is read, persist it, and re-read open files that have no
   * edit history. Returns how many open files were skipped because they have history.
   * @param {string} mode one of UNDECLARED_CHARSET_MODES
   */
  setUndeclaredCharsetMode(mode) {
    if (!UNDECLARED_CHARSET_MODES.includes(mode)) return 0;
    setUndeclaredCharsetMode(mode);
    this.undeclaredCharsetMode = mode;
    safeStorageSet('dcm_editor_undeclared_charset', mode);
    let skipped = 0;
    let changed = 0;
    for (const entry of this.files) {
      if (!entry.session?.doc) continue;
      const result = entry.session.redecodeUndeclaredText();
      if (result.skipped) skipped++;
      changed += result.changed;
    }
    this.emit(changed ? 'document' : 'state');
    return skipped;
  }

  previewAnonymization(rules, opts = {}) {
    return previewAnonymization(this.doc, rules, opts);
  }

  async previewAnonymizationAllFiles(rules, opts = {}) {
    const { entries, errors } = await this._loadAnonymizationEntries();
    const result = previewAnonymization(entries.map((entry) => entry.doc), rules, opts);
    result.perFileErrors.unshift(...errors);
    return result;
  }

  async _loadAnonymizationEntries() {
    const entries = [];
    const errors = [];
    for (const entry of this.files.slice()) {
      try {
        await this.ensureEntryParsed(entry);
        entries.push(entry);
      } catch (error) {
        if (this.files.includes(entry)) errors.push({ fileName: entry.name, message: error.message });
      }
    }
    return { entries: entries.filter((entry) => this.files.includes(entry)), errors };
  }

  _anonymizationSession(entry) {
    return {
      doc: entry.doc,
      fileName: entry.name,
      executeCommand: (command) => {
        entry.session.executeCommand(command);
        if (entry.id === this.activeFileId && entry.session.lastEditAffectsPixel) {
          this.pixelVersion++;
        }
      },
    };
  }

  applyAnonymization(rules, opts = {}) {
    const entry = this.isBusy ? null : this.getActiveEntry();
    const result = applyAnonymizationToSessions(entry && this._anonymizationSession(entry), rules, opts);
    if (result.affectedFiles) this.emit('edit');
    return result;
  }

  /**
   * Apply anonymization across ALL open files (preserving Study/Series/Reference UID consistency).
   */
  async applyAnonymizationAllFiles(rules, opts = {}) {
    if (this.isBusy) return applyAnonymizationToSessions([], rules, opts);
    this.anonymizing = true;
    try {
      this.emit('files');
      const { entries, errors } = await this._loadAnonymizationEntries();
      const result = applyAnonymizationToSessions(
        entries.map((entry) => this._anonymizationSession(entry)),
        rules,
        opts
      );
      result.perFileErrors.unshift(...errors);
      return result;
    } finally {
      this.anonymizing = false;
      this.emit('edit');
    }
  }

  /**
   * Batch set/update/delete a single tag across ALL open files.
   * @param {{ group: number, element: number, vr: string, value: string, mode: 'set'|'update'|'delete' }} params
   */
  async batchEditAcrossFiles({ group, element, vr, value, mode }) {
    const hex = tagHex(group, element);
    // Doc-independent read-only tags are refused up front; doc-dependent ones are checked per file.
    if (getReadOnlyTagMessage(hex, null)) return { affectedFiles: 0, locked: true };
    if (this.isBusy) return { affectedFiles: 0 };
    let affectedFiles = 0;
    let activePixelChanged = false;

    this._batchEditing = true;
    try {
      this.emit('files');
      for (const entry of this.files.slice()) {
        try {
          await this.ensureEntryParsed(entry);
        } catch {
          continue;
        }
        if (!this.files.includes(entry) || !entry.session.batchEditTag({ group, element, vr, value, mode })) continue;
        affectedFiles++;
        if (entry.id === this.activeFileId && entry.session.lastEditAffectsPixel) activePixelChanged = true;
      }
    } finally {
      this._batchEditing = false;
      if (activePixelChanged) this.pixelVersion++;
      this.emit('edit');
    }
    return { affectedFiles };
  }

  getStatsAndDiff() {
    return this.getActiveEntry()?.session.getStatsAndDiff() ?? DicomDocumentSession.emptyStats();
  }

  /**
   * Forget an entry's original file handle without touching its dirty baseline. Used when Save As
   * falls back to a browser download: the edits now live elsewhere, so a later Save must not
   * silently overwrite the original file, yet the download is not a confirmed write either.
   */
  detachFileHandle(doc) {
    const entry = this.files.find((item) => item.doc === doc);
    if (!entry) return;
    entry.fileHandle = null;
  }

  markSaved(doc, revision, file = null) {
    const entry = this.files.find((item) => item.doc === doc);
    if (!entry) return true;
    if (file) {
      entry.fileHandle = file.handle;
      entry.sourceFile = null;
      entry.name = doc.fileName = file.name;
      entry.size = doc.fileSize = file.size;
      doc.wasGzipped = false;
    }
    return entry.session.markSaved(revision);
  }
}
