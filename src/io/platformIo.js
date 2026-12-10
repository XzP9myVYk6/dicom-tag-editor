/**
 * PlatformIoPort: the seam between file/batch-save orchestration (fileIo.js) and the host platform.
 *
 * Two adapters satisfy the port:
 *  - createBrowserIoAdapter: File System Access pickers, <input type="file">, window drag & drop
 *    (recursive webkitGetAsEntry directory reading, never getAsFileSystemHandle), PWA launchQueue,
 *    window.confirm and Blob downloads.
 *  - createInMemoryIoAdapter: a virtual file system with scripted picker/confirm answers, captured
 *    downloads and fake input/drop/launch triggers, so Node tests need no window/document globals.
 *
 * Picker methods surface raw platform errors (AbortError, SecurityError, ...); the fallback policy
 * lives in fileIo.js so both adapters share it.
 *
 * @typedef {{ name: string, size: number|null, sourceFile: File, fileHandle: any }} FileItem
 * @typedef {{
 *   onInputFiles?: (files: File[]) => Promise<void>|void,
 *   onDropItems?: (items: FileItem[]) => Promise<void>|void,
 *   onLaunchHandles?: (handles: any[]) => Promise<void>|void,
 * }} FileSourceHandlers
 * @typedef {{
 *   canPickOpenFiles: () => boolean,
 *   canPickSaveFile: () => boolean,
 *   canPickDirectory: () => boolean,
 *   pickOpenFiles: (options: object) => Promise<any[]>,
 *   pickSaveFile: (options: object) => Promise<any>,
 *   pickDirectory: (options: object) => Promise<any>,
 *   requestFileInput: () => void,
 *   confirm: (message: string) => boolean,
 *   downloadBytes: (data: Uint8Array|ArrayBuffer|string, mimeType: string, fileName: string) => void,
 *   bindFileSources: (handlers: FileSourceHandlers) => () => void,
 * }} PlatformIoPort
 */

import { INTERNAL_FILE_DRAG_MIME, downloadBlobBytes } from '../utils/uiHelpers.js';

// Hidden OS junk files like .DS_Store / Thumbs.db / desktop.ini are skipped inside dropped folders.
const JUNK_FILE_RE = /^(\.|thumbs\.db$|desktop\.ini$)/i;

/** @returns {FileItem} */
export function fileToItem(file, fileHandle = null, name = file.name) {
  return { name, size: file.size, sourceFile: file, fileHandle };
}

/**
 * Recursively read a webkitGetAsEntry()-style entry into file items with folder-relative names.
 * @returns {Promise<FileItem[]>}
 */
export function readEntryRecursive(entry, prefix = '') {
  return new Promise((resolve) => {
    if (entry.isFile) {
      entry.file(
        (file) => {
          if (JUNK_FILE_RE.test(file.name)) {
            resolve([]);
            return;
          }
          resolve([fileToItem(file, null, prefix ? `${prefix}/${file.name}` : file.name)]);
        },
        () => resolve([])
      );
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const collected = [];
      const childPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
      const readBatch = () => {
        reader.readEntries(
          async (entries) => {
            if (!entries || entries.length === 0) {
              resolve(collected);
              return;
            }
            for (const child of entries) {
              collected.push(...await readEntryRecursive(child, childPrefix));
            }
            readBatch();
          },
          () => resolve(collected)
        );
      };
      readBatch();
    } else {
      resolve([]);
    }
  });
}

/**
 * Turn the entries/files captured synchronously in a drop event into file items.
 * Folders are walked recursively; plain file drops use the File list.
 * @returns {Promise<FileItem[]>}
 */
export async function collectDroppedItems(entries, fallbackFiles) {
  if (entries.length > 0 && entries.some((en) => en.isDirectory)) {
    const items = [];
    for (const en of entries) items.push(...await readEntryRecursive(en, ''));
    return items;
  }
  return fallbackFiles.map((f) => fileToItem(f));
}

const isInternalFileDrag = (e) => Array.from(e.dataTransfer?.types || []).includes(INTERNAL_FILE_DRAG_MIME);

/**
 * Browser adapter. Globals are resolved lazily so callers (and legacy tests) may install `window` /
 * `document` after module import.
 * @param {{ fileInput?: HTMLInputElement, dragOverlay?: HTMLElement, windowObj?: Window, documentObj?: Document }} deps
 * @returns {PlatformIoPort}
 */
export function createBrowserIoAdapter({ fileInput, dragOverlay, windowObj, documentObj } = {}) {
  // `any`: the File System Access and Launch Queue APIs are not in TypeScript's DOM lib.
  /** @type {() => any} */
  const win = () => windowObj ?? globalThis.window;
  const doc = () => documentObj ?? globalThis.document;
  const secure = () => Boolean(win()?.isSecureContext);
  const has = (name) => secure() && typeof win()?.[name] === 'function';

  return {
    canPickOpenFiles: () => has('showOpenFilePicker'),
    canPickSaveFile: () => has('showSaveFilePicker'),
    canPickDirectory: () => has('showDirectoryPicker'),
    pickOpenFiles: (options) => win().showOpenFilePicker(options),
    pickSaveFile: (options) => win().showSaveFilePicker(options),
    pickDirectory: (options) => win().showDirectoryPicker(options),

    requestFileInput() {
      if (!fileInput) return;
      fileInput.value = '';
      fileInput.click();
    },

    confirm: (message) => Boolean(win()?.confirm(message)),

    downloadBytes(data, mimeType, fileName) {
      downloadBlobBytes(data, mimeType, fileName, doc());
    },

    bindFileSources({ onInputFiles, onDropItems, onLaunchHandles } = {}) {
      const disposers = [];
      const listen = (target, type, fn) => {
        target.addEventListener(type, fn);
        if (typeof target.removeEventListener === 'function') {
          disposers.push(() => target.removeEventListener(type, fn));
        }
      };

      if (fileInput && onInputFiles) {
        listen(fileInput, 'change', async () => {
          const files = Array.from(fileInput.files || []);
          if (files.length > 0) await onInputFiles(files);
        });
      }

      const w = win();
      if (w && onDropItems) {
        let dragDepth = 0;
        const showOverlay = (visible) => dragOverlay?.classList[visible ? 'remove' : 'add']('hidden');
        listen(w, 'dragenter', (e) => {
          if (isInternalFileDrag(e)) return;
          e.preventDefault();
          dragDepth++;
          showOverlay(true);
        });
        listen(w, 'dragover', (e) => {
          if (isInternalFileDrag(e)) return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        });
        listen(w, 'dragleave', (e) => {
          if (isInternalFileDrag(e)) return;
          e.preventDefault();
          dragDepth = Math.max(0, dragDepth - 1);
          if (dragDepth === 0) showOverlay(false);
        });
        listen(w, 'drop', (e) => {
          if (isInternalFileDrag(e)) return;
          e.preventDefault();
          dragDepth = 0;
          showOverlay(false);
          // Capture entries/files synchronously within the drop event turn. Never call
          // getAsFileSystemHandle() (Chromium RESULT_CODE_KILLED_BAD_MESSAGE).
          const entries = Array.from(e.dataTransfer?.items || [])
            .map((it) => (typeof it.webkitGetAsEntry === 'function' ? it.webkitGetAsEntry() : null))
            .filter(Boolean);
          const fallbackFiles = Array.from(e.dataTransfer?.files || []);
          collectDroppedItems(entries, fallbackFiles).then(onDropItems).catch((err) => console.error(err));
        });
      }

      if (w && onLaunchHandles && 'launchQueue' in w && typeof w.launchQueue.setConsumer === 'function') {
        w.launchQueue.setConsumer(async (launchParams) => {
          if (!launchParams?.files?.length) return;
          await onLaunchHandles(Array.from(launchParams.files));
        });
      }

      return () => disposers.splice(0).forEach((fn) => fn());
    },
  };
}

// ---------------------------------------------------------------------------
// In-memory adapter
// ---------------------------------------------------------------------------

function domError(name, message = name) {
  return Object.assign(new Error(message), { name });
}

function splitPath(path) {
  return String(path || '').split('/').filter((seg) => seg && seg !== '.');
}

function toBytes(data) {
  if (data instanceof Uint8Array) return new Uint8Array(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  return new TextEncoder().encode(String(data ?? ''));
}

/**
 * In-memory adapter for tests. All picker/confirm answers are scripted via queues; an empty queue
 * means "cancel" for pickers (AbortError) and `confirmDefault` (boolean or `(message) => boolean`)
 * for confirm().
 * A queued picker answer may be a path (string), an array of paths, an Error to throw, null, or a
 * function `(options) => answer | Promise<answer>`. Queued confirm answers are booleans or
 * `(message) => boolean`.
 * @param {{
 *   files?: Record<string, Uint8Array|ArrayBuffer|string>,
 *   supports?: { openPicker?: boolean, savePicker?: boolean, directoryPicker?: boolean },
 *   confirmDefault?: boolean | ((message: string) => boolean),
 *   readBatchSize?: number,
 * }} [options]
 */
export function createInMemoryIoAdapter(options = {}) {
  const supports = { openPicker: true, savePicker: true, directoryPicker: true, ...options.supports };
  let confirmDefault = options.confirmDefault ?? true;
  const readBatchSize = Math.max(1, options.readBatchSize ?? 2);
  const root = { kind: 'directory', name: '', children: new Map() };

  const queues = { open: [], save: [], directory: [], confirm: [] };
  const calls = { open: [], save: [], directory: [] };
  const confirms = [];
  const downloads = [];
  let fileInputRequests = 0;
  let overlayVisible = false;
  let handlers = {};

  // --- virtual file system -------------------------------------------------
  function lookup(path) {
    let node = root;
    for (const seg of splitPath(path)) {
      if (node.kind !== 'directory') return null;
      node = node.children.get(seg);
      if (!node) return null;
    }
    return node;
  }

  function ensureDir(path) {
    let node = root;
    for (const seg of splitPath(path)) {
      let next = node.children.get(seg);
      if (!next) {
        next = { kind: 'directory', name: seg, children: new Map() };
        node.children.set(seg, next);
      }
      if (next.kind !== 'directory') throw domError('TypeMismatchError', `${seg} is not a directory`);
      node = next;
    }
    return node;
  }

  function writeFile(path, data) {
    const segs = splitPath(path);
    const name = segs.pop();
    const dir = ensureDir(segs.join('/'));
    const existing = dir.children.get(name);
    if (existing?.kind === 'directory') throw domError('TypeMismatchError', `${name} is a directory`);
    dir.children.set(name, { kind: 'file', name, data: toBytes(data), failWrite: existing?.failWrite || null });
  }

  function readFile(path) {
    const node = lookup(path);
    return node?.kind === 'file' ? new Uint8Array(node.data) : null;
  }

  function listFiles(dirPath = '') {
    const out = [];
    const walk = (node, prefix) => {
      for (const child of node.children.values()) {
        const p = prefix ? `${prefix}/${child.name}` : child.name;
        if (child.kind === 'file') out.push(p);
        else walk(child, p);
      }
    };
    const start = lookup(dirPath);
    if (start?.kind === 'directory') walk(start, '');
    return out.sort();
  }

  function makeFile(node) {
    return new File([node.data], node.name);
  }

  function fileHandleFor(dir, name) {
    return {
      kind: 'file',
      name,
      async getFile() {
        const node = dir.children.get(name);
        if (!node || node.kind !== 'file') throw domError('NotFoundError', `${name} not found`);
        if (node.failRead) throw node.failRead;
        return makeFile(node);
      },
      async createWritable() {
        const current = dir.children.get(name);
        if (current?.failWrite) throw current.failWrite;
        let pending = null;
        return {
          async write(data) { pending = toBytes(data); },
          async close() {
            const node = dir.children.get(name);
            const failWrite = node?.failWrite || null;
            dir.children.set(name, { kind: 'file', name, data: pending ?? new Uint8Array(0), failWrite });
          },
          async abort() { pending = null; },
        };
      },
    };
  }

  function directoryHandleFor(dir) {
    return {
      kind: 'directory',
      name: dir.name,
      async getFileHandle(name, { create = false } = {}) {
        const node = dir.children.get(name);
        if (node?.kind === 'directory') throw domError('TypeMismatchError', `${name} is a directory`);
        if (!node) {
          if (!create) throw domError('NotFoundError', `${name} not found`);
          dir.children.set(name, { kind: 'file', name, data: new Uint8Array(0) });
        }
        return fileHandleFor(dir, name);
      },
      async getDirectoryHandle(name, { create = false } = {}) {
        let node = dir.children.get(name);
        if (node?.kind === 'file') throw domError('TypeMismatchError', `${name} is a file`);
        if (!node) {
          if (!create) throw domError('NotFoundError', `${name} not found`);
          node = { kind: 'directory', name, children: new Map() };
          dir.children.set(name, node);
        }
        return directoryHandleFor(node);
      },
    };
  }

  function fileHandle(path) {
    const segs = splitPath(path);
    const name = segs.pop();
    const dir = lookup(segs.join('/'));
    if (!dir || dir.kind !== 'directory') throw domError('NotFoundError', `${path} not found`);
    return fileHandleFor(dir, name);
  }

  function directoryHandle(path) {
    const node = path ? lookup(path) : root;
    if (!node || node.kind !== 'directory') throw domError('NotFoundError', `${path} not found`);
    return directoryHandleFor(node);
  }

  function setFault(path, kind, err) {
    const node = lookup(path);
    if (!node || node.kind !== 'file') throw domError('NotFoundError', `${path} not found`);
    node[kind] = err;
  }

  // webkitGetAsEntry()-style views so drops run through the real recursive reader.
  function webkitEntryFor(node) {
    if (node.kind === 'file') {
      return { isFile: true, isDirectory: false, name: node.name, file: (ok) => ok(makeFile(node)) };
    }
    return {
      isFile: false,
      isDirectory: true,
      name: node.name,
      createReader() {
        const children = Array.from(node.children.values());
        let offset = 0;
        return {
          readEntries(ok) {
            const batch = children.slice(offset, offset + readBatchSize).map(webkitEntryFor);
            offset += batch.length;
            ok(batch);
          },
        };
      },
    };
  }

  for (const [path, data] of Object.entries(options.files || {})) writeFile(path, data);

  // --- scripted answers ----------------------------------------------------
  async function answer(kind, opts) {
    calls[kind].push(opts);
    if (queues[kind].length === 0) throw domError('AbortError', 'The user aborted a request.');
    let next = queues[kind].shift();
    if (typeof next === 'function') next = await next(opts);
    if (next instanceof Error) throw next;
    return next;
  }

  const filesFromPaths = (paths) =>
    [].concat(paths).map((p) => {
      const node = lookup(p);
      if (!node || node.kind !== 'file') throw domError('NotFoundError', `${p} not found`);
      return makeFile(node);
    });

  /** @type {PlatformIoPort & Record<string, any>} */
  const adapter = {
    canPickOpenFiles: () => supports.openPicker,
    canPickSaveFile: () => supports.savePicker,
    canPickDirectory: () => supports.directoryPicker,
    async pickOpenFiles(opts) {
      const res = await answer('open', opts);
      return [].concat(res ?? []).map((p) => (typeof p === 'string' ? fileHandle(p) : p));
    },
    async pickSaveFile(opts) {
      const res = await answer('save', opts);
      return typeof res === 'string' ? fileHandle(res) : res;
    },
    async pickDirectory(opts) {
      const res = await answer('directory', opts);
      return typeof res === 'string' ? directoryHandle(res) : res;
    },
    requestFileInput() {
      fileInputRequests++;
    },
    confirm(message) {
      confirms.push(message);
      const next = queues.confirm.length > 0 ? queues.confirm.shift() : confirmDefault;
      return Boolean(typeof next === 'function' ? next(message) : next);
    },
    downloadBytes(data, mimeType, fileName) {
      downloads.push({ name: fileName, mimeType, bytes: toBytes(data) });
    },
    bindFileSources(next = {}) {
      handlers = next;
      return () => { handlers = {}; };
    },

    // --- test-facing helpers -------------------------------------------------
    fs: { writeFile, readFile, listFiles, exists: (p) => Boolean(lookup(p)), fileHandle, directoryHandle, setFault },
    queueOpenPicker: (res) => queues.open.push(res),
    queueSavePicker: (res) => queues.save.push(res),
    queueDirectoryPicker: (res) => queues.directory.push(res),
    queueConfirm: (...answers) => queues.confirm.push(...answers),
    /** Answer for confirm() once the queue is empty: a boolean or `(message) => boolean`. */
    setConfirmDefault: (next) => { confirmDefault = next; },
    pickerCalls: calls,
    confirms,
    downloads,
    get fileInputRequests() { return fileInputRequests; },
    get overlayVisible() { return overlayVisible; },

    /** Simulate choosing files in the fallback <input type="file">. */
    async selectInputFiles(paths) {
      const files = filesFromPaths(paths);
      if (files.length > 0) await handlers.onInputFiles?.(files);
    },
    dragEnter({ internal = false } = {}) {
      if (!internal) overlayVisible = true;
    },
    /**
     * Simulate an OS drop of virtual paths (files and/or folders). Internal tab/list drags are ignored
     * exactly like the browser adapter does.
     */
    async drop(paths, { internal = false } = {}) {
      if (internal) return;
      overlayVisible = false;
      const nodes = [].concat(paths).map((p) => {
        const node = lookup(p);
        if (!node) throw domError('NotFoundError', `${p} not found`);
        return node;
      });
      const entries = nodes.map(webkitEntryFor);
      const fallbackFiles = nodes.filter((n) => n.kind === 'file').map(makeFile);
      await handlers.onDropItems?.(await collectDroppedItems(entries, fallbackFiles));
    },
    /** Simulate the PWA launchQueue delivering file handles for virtual paths. */
    async launch(paths) {
      const handles = [].concat(paths).map((p) => (typeof p === 'string' ? fileHandle(p) : p));
      if (handles.length > 0) await handlers.onLaunchHandles?.(handles);
    },
  };
  return adapter;
}
