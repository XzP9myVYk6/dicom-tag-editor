// FileWorkspaceIo integration tests at the PlatformIoPort seam.
// Uses only createInMemoryIoAdapter: no globalThis.window / document patching.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDicomBuffer } from '../src/dicom/parser.js';
import { generateSampleDicomBuffer } from '../src/dicom/sampleGenerator.js';
import { createFileIoController } from '../src/io/fileIo.js';
import { createInMemoryIoAdapter } from '../src/io/platformIo.js';
import { AppStore, countDocChanges } from '../src/state/store.js';
import { setLang, t } from '../src/i18n.js';

globalThis.localStorage = { getItem: () => null, setItem() {} };
setLang('en');

const SAMPLE = new Uint8Array(await generateSampleDicomBuffer());

for (const level of ['warn', 'error']) {
  const original = console[level];
  console[level] = (...args) => { if (process.env.FILE_IO_TEST_VERBOSE) original(...args); };
}

function setup(adapterOptions = {}) {
  const platform = createInMemoryIoAdapter(adapterOptions);
  const store = new AppStore();
  const toasts = [];
  const fileErrors = [];
  const fileIo = createFileIoController({
    store,
    modals: { openFileError: (failures) => fileErrors.push(...failures) },
    platform,
    showToast: (msg, type) => toasts.push({ msg, type }),
  });
  return { platform, store, fileIo, toasts, fileErrors };
}

function patientName(doc) {
  return doc.datasetNodes.find((n) => n.tag === '00100010');
}

function makeDirty(store, value = 'EDITED^NAME') {
  assert.equal(store.updateNodeValue(patientName(store.doc).id, value), true);
}

async function loadDoc(store, name) {
  const doc = await parseDicomBuffer(SAMPLE.slice().buffer, name);
  store.loadDocument(doc, null, { append: true });
  return doc;
}

// A document the writer refuses: non-ASCII PN without (0008,0005) Specific Character Set.
async function loadUnserializableDoc(store, name) {
  const doc = await loadDoc(store, name);
  doc.datasetNodes = doc.datasetNodes.filter((n) => n.tag !== '00080005');
  store.updateNodeValue(patientName(doc).id, '한글');
  return doc;
}

function zipEntryNames(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const names = [];
  for (let i = 0; i + 46 <= bytes.length; i++) {
    if (view.getUint32(i, true) !== 0x02014b50) continue;
    const nameLen = view.getUint16(i + 28, true);
    names.push(new TextDecoder().decode(bytes.subarray(i + 46, i + 46 + nameLen)));
    i += 45 + nameLen;
  }
  return names;
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

// ---------------------------------------------------------------------------
// Open
// ---------------------------------------------------------------------------

test('openFileDialog loads picker selections with their handles and reports unreadable handles', async () => {
  const { platform, store, fileIo, fileErrors } = setup({ files: { 'scans/a.dcm': SAMPLE, 'scans/b.dcm': SAMPLE } });
  const gone = { kind: 'file', name: 'gone.dcm', async getFile() { throw new Error('revoked'); } };
  platform.queueOpenPicker(['scans/a.dcm', 'scans/b.dcm', gone]);

  await fileIo.openFileDialog();

  assert.equal(platform.pickerCalls.open.length, 1);
  assert.equal(platform.pickerCalls.open[0].multiple, true);
  assert.deepEqual(store.files.map((f) => f.name), ['a.dcm', 'b.dcm']);
  assert.ok(store.files.every((f) => f.fileHandle), 'picker-opened files keep a writable handle');
  assert.equal(platform.fileInputRequests, 0);
  assert.deepEqual(fileErrors.map((f) => f.fileName), ['gone.dcm']);
});

test('openFileDialog treats AbortError as a silent cancel and other picker errors as an <input> fallback', async () => {
  const { platform, store, fileIo, toasts } = setup({ files: { 'x.dcm': SAMPLE } });

  platform.queueOpenPicker(Object.assign(new Error('cancel'), { name: 'AbortError' }));
  await fileIo.openFileDialog();
  assert.equal(platform.fileInputRequests, 0);
  assert.equal(store.files.length, 0);
  assert.equal(toasts.length, 0);

  platform.queueOpenPicker(Object.assign(new Error('blocked'), { name: 'SecurityError' }));
  await fileIo.openFileDialog();
  assert.equal(platform.fileInputRequests, 1);

  await platform.selectInputFiles(['x.dcm']);
  assert.deepEqual(store.files.map((f) => f.name), ['x.dcm']);
  assert.equal(store.files[0].fileHandle, null, '<input> files have no writable handle');
});

test('openFileDialog without picker support uses the <input> fallback and honours append: false', async () => {
  const { platform, store, fileIo } = setup({
    supports: { openPicker: false },
    files: { 'one.dcm': SAMPLE, 'two.dcm': SAMPLE },
  });
  await fileIo.openFileDialog();
  assert.equal(platform.pickerCalls.open.length, 0);
  assert.equal(platform.fileInputRequests, 1);
  await platform.selectInputFiles(['one.dcm']);

  await fileIo.openFileDialog({ append: false });
  await platform.selectInputFiles(['two.dcm']);
  assert.deepEqual(store.files.map((f) => f.name), ['two.dcm']);
});

// ---------------------------------------------------------------------------
// Drag & drop / launchQueue
// ---------------------------------------------------------------------------

test('folder drop reads nested directories recursively, skips OS junk and naturally sorts', async () => {
  const { platform, store, fileIo } = setup({
    readBatchSize: 2,
    files: {
      'study/slice_10.dcm': SAMPLE,
      'study/slice_2.dcm': SAMPLE,
      'study/.DS_Store': 'junk',
      'study/Thumbs.db': 'junk',
      'study/series1/slice_1.dcm': SAMPLE,
      'study/series1/desktop.ini': 'junk',
      'study/slice_1.dcm': SAMPLE,
    },
  });
  assert.ok(fileIo);

  platform.dragEnter();
  assert.equal(platform.overlayVisible, true);
  await platform.drop(['study']);
  assert.equal(platform.overlayVisible, false);

  assert.deepEqual(store.files.map((f) => f.name), [
    'study/series1/slice_1.dcm',
    'study/slice_1.dcm',
    'study/slice_2.dcm',
    'study/slice_10.dcm',
  ]);
});

test('plain file drops append, internal tab drags are ignored, empty drops warn', async () => {
  const { platform, store, fileIo, toasts } = setup({ files: { 'a.dcm': SAMPLE, 'b.dcm': SAMPLE, 'empty/.DS_Store': 'x' } });
  assert.ok(fileIo);
  await loadDoc(store, 'existing.dcm');
  makeDirty(store);

  platform.dragEnter({ internal: true });
  assert.equal(platform.overlayVisible, false);
  await platform.drop(['a.dcm'], { internal: true });
  assert.equal(store.files.length, 1);

  await platform.drop(['b.dcm', 'a.dcm']);
  assert.deepEqual(store.files.map((f) => f.name), ['existing.dcm', 'a.dcm', 'b.dcm']);
  assert.equal(countDocChanges(store.files[0].doc), 1, 'drop appends and keeps unsaved work');

  await platform.drop(['empty']);
  assert.equal(toasts.at(-1).msg, t('toastNoDcmInDrop'));
});

test('launchQueue files load with their handles and unreadable handles are reported', async () => {
  const { platform, store, fileIo, fileErrors } = setup({ files: { 'os/opened.dcm': SAMPLE } });
  assert.ok(fileIo);
  const dirHandle = { kind: 'directory', name: 'folder' };
  const broken = { kind: 'file', name: 'broken.dcm', async getFile() { throw new Error('denied'); } };
  await platform.launch(['os/opened.dcm', dirHandle, broken]);

  assert.deepEqual(store.files.map((f) => f.name), ['opened.dcm']);
  assert.ok(store.files[0].fileHandle);
  assert.deepEqual(fileErrors.map((f) => f.fileName), ['broken.dcm']);
});

// ---------------------------------------------------------------------------
// Single-file save
// ---------------------------------------------------------------------------

test('Save writes in place through the original handle and clears dirty state', async () => {
  const { platform, store, fileIo, toasts } = setup({ files: { 'disk/orig.dcm': SAMPLE } });
  platform.queueOpenPicker(['disk/orig.dcm']);
  await fileIo.openFileDialog();
  await store.switchToFile(store.files[0].id);
  makeDirty(store, 'SAVED^DIRECT');

  await fileIo.saveDocumentDirect();

  assert.equal(platform.pickerCalls.save.length, 0, 'direct save never opens the picker');
  assert.equal(countDocChanges(store.doc), 0);
  const reparsed = await parseDicomBuffer(platform.fs.readFile('disk/orig.dcm').buffer, 'orig.dcm');
  assert.equal(patientName(reparsed).value, 'SAVED^DIRECT');
  assert.equal(toasts.at(-1).type, 'ok');
  assert.equal(platform.downloads.length, 0);
  assert.equal(store.isBusy, false);
});

test('Save As writes to the picked file, adopts its handle and name', async () => {
  const { platform, store, fileIo } = setup();
  await loadDoc(store, 'scan.dcm');
  makeDirty(store);
  platform.queueSavePicker('copy.dcm');

  await fileIo.saveDocumentAs();

  assert.equal(platform.pickerCalls.save[0].suggestedName, 'scan_edited.dcm');
  assert.ok(platform.fs.readFile('copy.dcm').length > 100);
  assert.equal(countDocChanges(store.doc), 0);
  assert.equal(store.getActiveEntry().name, 'copy.dcm');
  assert.equal(store.fileHandle?.name, 'copy.dcm');
});

test('Save As cancel (AbortError) writes nothing and shows no error', async () => {
  const { platform, store, fileIo, toasts } = setup();
  await loadDoc(store, 'scan.dcm');
  makeDirty(store);
  await fileIo.saveDocumentAs(); // empty queue = user cancel
  assert.equal(platform.pickerCalls.save.length, 1);
  assert.equal(platform.downloads.length, 0);
  assert.equal(countDocChanges(store.doc), 1);
  assert.ok(!toasts.some((x) => x.type === 'error'));
});

for (const [label, adapterOptions, script] of [
  ['picker unsupported', { supports: { savePicker: false } }, () => {}],
  ['picker SecurityError', {}, (p) => p.queueSavePicker(Object.assign(new Error('blocked'), { name: 'SecurityError' }))],
]) {
  test(`Save As download fallback (${label}) keeps dirty state and detaches the source handle`, async () => {
    const { platform, store, fileIo, toasts } = setup({ ...adapterOptions, files: { 'src/orig.dcm': SAMPLE } });
    platform.queueOpenPicker(['src/orig.dcm']);
    await fileIo.openFileDialog();
    await store.switchToFile(store.files[0].id);
    makeDirty(store);
    script(platform);

    await fileIo.saveDocumentAs();

    assert.deepEqual(platform.downloads.map((d) => [d.name, d.mimeType]), [['orig_edited.dcm', 'application/dicom']]);
    assert.equal(countDocChanges(store.doc), 1, 'download completion is unconfirmed, so dirty stays');
    assert.equal(store.fileHandle, null, 'next Save must not silently overwrite the source');
    assert.deepEqual(platform.fs.readFile('src/orig.dcm'), SAMPLE, 'source file untouched');
    assert.ok(toasts.some((x) => x.msg === t('toastDownloadUnconfirmed')));
  });
}

test('a failed write to the picked file falls back to download and keeps dirty state', async () => {
  const { platform, store, fileIo, toasts } = setup({ files: { 'locked.dcm': 'old' } });
  platform.fs.setFault('locked.dcm', 'failWrite', new Error('Permission denied'));
  await loadDoc(store, 'scan.dcm');
  makeDirty(store);
  platform.queueSavePicker('locked.dcm');

  await fileIo.saveDocumentAs();

  assert.equal(new TextDecoder().decode(platform.fs.readFile('locked.dcm')), 'old');
  assert.equal(platform.downloads.length, 1);
  assert.equal(countDocChanges(store.doc), 1);
  assert.ok(toasts.some((x) => x.type === 'warn' && x.msg.includes('Permission denied')));
});

test('serialization failure aborts before the save picker opens', async () => {
  const { platform, store, fileIo, toasts } = setup();
  await loadUnserializableDoc(store, 'bad.dcm');
  await fileIo.saveDocumentAs();
  assert.equal(platform.pickerCalls.save.length, 0);
  assert.ok(toasts.some((x) => x.type === 'error'));
  assert.equal(store.isBusy, false);
});

// ---------------------------------------------------------------------------
// Batch save
// ---------------------------------------------------------------------------

test('ZIP batch save assigns collision-free paths and isolates per-file failures', async () => {
  const { platform, store, fileIo, toasts } = setup();
  await loadDoc(store, 'series/slice.dcm');
  await loadDoc(store, 'SERIES/Slice.dcm');
  await loadUnserializableDoc(store, 'bad.dcm');
  await loadDoc(store, 'series/slice.dcm');
  makeDirty(store);

  const res = await fileIo.saveAllAsZip();

  assert.deepEqual(res.written, ['series/slice.dcm', 'SERIES/Slice.dcm', 'series/slice.dcm']);
  assert.deepEqual(res.failures.map((f) => f.name), ['bad.dcm']);
  assert.equal(platform.downloads.length, 1);
  const zip = platform.downloads[0];
  assert.equal(zip.mimeType, 'application/zip');
  assert.deepEqual(zipEntryNames(zip.bytes), ['series/slice.dcm', 'SERIES/Slice_2.dcm', 'series/slice_3.dcm']);
  assert.ok(toasts.some((x) => x.type === 'error' && x.msg.includes('bad.dcm')));
  assert.equal(countDocChanges(store.doc), 1, 'batch export never clears dirty state');
  assert.equal(store.isBusy, false);
});

test('folder batch save avoids silent overwrites, nests sub-folders and isolates write failures', async () => {
  const { platform, store, fileIo, toasts } = setup({
    files: { 'out/a.dcm': 'keep-me', 'out/locked.dcm': 'locked' },
  });
  platform.fs.setFault('out/locked.dcm', 'failWrite', new Error('read-only'));
  await loadDoc(store, 'a.dcm');
  await loadDoc(store, 'a.dcm');
  await loadDoc(store, 'nested/dir/b.dcm');
  await loadDoc(store, 'locked.dcm');
  await loadUnserializableDoc(store, 'bad.dcm');

  // Every prompt is answered by its text, so the test does not depend on whether bad.dcm also
  // triggers the invalid-value prompt.
  const overwriteText = t('confirmFolderOverwrite', { name: '\u0000' }).split('\u0000')[0];
  const answerOverwrite = (overwrite) => (msg) => (msg.startsWith(overwriteText) ? overwrite : true);

  // Decline overwrite: existing out/a.dcm is preserved and the next free name is used.
  platform.queueDirectoryPicker('out');
  platform.setConfirmDefault(answerOverwrite(false));
  let res = await fileIo.saveAllToFolder();
  assert.equal(new TextDecoder().decode(platform.fs.readFile('out/a.dcm')), 'keep-me');
  assert.deepEqual(res.written, ['a.dcm', 'a.dcm', 'nested/dir/b.dcm', 'locked.dcm']);
  assert.deepEqual(res.failures.map((f) => f.name), ['bad.dcm']);
  assert.deepEqual(platform.fs.listFiles('out'), [
    'a.dcm', 'a_2.dcm', 'a_3.dcm', 'locked.dcm', 'locked_2.dcm', 'nested/dir/b.dcm',
  ]);
  assert.equal(platform.confirms.filter((m) => m.startsWith(overwriteText)).length, 1, 'overwrite is asked once per batch');

  // Accept overwrite: the locked target fails alone; the rest are written.
  platform.queueDirectoryPicker('out');
  platform.setConfirmDefault(answerOverwrite(true));
  res = await fileIo.saveAllToFolder();
  assert.ok(platform.fs.readFile('out/a.dcm').length > 100);
  assert.deepEqual(res.failures.map((f) => f.name).sort(), ['bad.dcm', 'locked.dcm']);
  assert.equal(new TextDecoder().decode(platform.fs.readFile('out/locked.dcm')), 'locked');
  assert.ok(toasts.some((x) => x.type === 'error' && x.msg.includes('read-only')));
  assert.equal(store.isBusy, false);
});

test('folder batch save is a no-op without directory picker support and silent on cancel', async () => {
  const unsupported = setup({ supports: { directoryPicker: false } });
  await loadDoc(unsupported.store, 'a.dcm');
  assert.equal(await unsupported.fileIo.saveAllToFolder(), undefined);
  assert.equal(unsupported.platform.pickerCalls.directory.length, 0);

  const cancelled = setup();
  await loadDoc(cancelled.store, 'a.dcm');
  assert.equal(await cancelled.fileIo.saveAllToFolder(), undefined);
  assert.equal(cancelled.platform.pickerCalls.directory.length, 1);
  assert.ok(!cancelled.toasts.some((x) => x.type === 'error'));
});

// ---------------------------------------------------------------------------
// Close confirmations & busy lock
// ---------------------------------------------------------------------------

test('confirmAndCloseFile asks only for dirty files and honours the answer', async () => {
  const { platform, store, fileIo } = setup({ confirmDefault: false });
  await loadDoc(store, 'clean.dcm');
  await loadDoc(store, 'dirty.dcm');
  makeDirty(store);
  const [clean, dirty] = store.files;

  assert.equal(await fileIo.confirmAndCloseFile(clean.id), true);
  assert.equal(platform.confirms.length, 0, 'clean files close without a prompt');

  assert.equal(await fileIo.confirmAndCloseFile(dirty.id), false);
  assert.deepEqual(platform.confirms, [t('confirmCloseFileDirty', { name: 'dirty.dcm' })]);
  assert.deepEqual(store.files.map((f) => f.name), ['dirty.dcm']);

  platform.queueConfirm(true);
  assert.equal(await fileIo.confirmAndCloseFile(dirty.id), true);
  assert.equal(store.files.length, 0);
  assert.equal(await fileIo.confirmAndCloseFile('missing'), false);
});

test('confirmAndCloseFiles prompts once with the dirty count and closes all or none', async () => {
  const { platform, store, fileIo } = setup();
  for (const name of ['a.dcm', 'b.dcm', 'c.dcm']) {
    await loadDoc(store, name);
    if (name !== 'b.dcm') makeDirty(store);
  }
  const ids = store.files.map((f) => f.id);

  platform.queueConfirm(false);
  assert.equal(await fileIo.confirmAndCloseFiles(ids), false);
  assert.deepEqual(platform.confirms, [t('confirmCloseMultiDirty', { count: 2 })]);
  assert.equal(store.files.length, 3);

  platform.queueConfirm(true);
  assert.equal(await fileIo.confirmAndCloseFiles(ids.slice(1)), true);
  assert.deepEqual(store.files.map((f) => f.name), ['a.dcm']);
  assert.equal(await fileIo.confirmAndCloseFiles([]), false);
});

test('store.isBusy is the single save lock: it blocks saves, closes and edits until the save settles', async () => {
  const { platform, store, fileIo } = setup();
  await loadDoc(store, 'other.dcm');
  await loadDoc(store, 'scan.dcm');
  makeDirty(store);
  const busyEvents = [];
  store.subscribe((reason) => { if (reason === 'busy' || reason === 'save') busyEvents.push([reason, store.isBusy]); });

  const gate = deferred();
  platform.queueSavePicker(async () => { await gate.promise; return 'out.dcm'; });
  const pending = fileIo.saveDocumentAs();
  await new Promise((r) => setImmediate(r));

  assert.equal(store.isBusy, true);
  assert.equal(fileIo.isBusy(), true, 'compat accessor mirrors store.isBusy');
  assert.equal(await fileIo.saveDocumentAs(), undefined);
  assert.equal(await fileIo.saveAllAsZip(), undefined);
  assert.equal(platform.pickerCalls.save.length, 1, 'concurrent saves never reach the picker');
  assert.equal(platform.downloads.length, 0);
  assert.equal(await fileIo.confirmAndCloseFile(store.files[0].id), false);
  assert.equal(await fileIo.confirmAndCloseFiles(store.files.map((f) => f.id)), false);
  assert.equal(store.files.length, 2);
  assert.equal(store.updateNodeValue(patientName(store.doc).id, 'DURING^SAVE'), false);

  gate.resolve();
  await pending;
  assert.equal(store.isBusy, false);
  assert.equal(countDocChanges(store.doc), 0);
  assert.deepEqual(busyEvents, [['busy', true], ['busy', false], ['save', false]]);
});

test('a failing busy listener cannot leave the store locked', async () => {
  const { platform, store, fileIo } = setup();
  await loadDoc(store, 'scan.dcm');
  makeDirty(store);
  let throwOnBusy = true;
  store.subscribe((reason) => { if (reason === 'busy' && throwOnBusy) throw new Error('render failed'); });
  platform.queueSavePicker('out.dcm');
  await fileIo.saveDocumentAs();
  assert.equal(store.isBusy, false);
  assert.equal(platform.fs.exists('out.dcm'), false, 'the save aborted before reaching the picker');
  throwOnBusy = false;
  await fileIo.saveDocumentAs();
  assert.ok(platform.fs.exists('out.dcm'), 'the next save is not locked out');
  assert.equal(countDocChanges(store.doc), 0);
});
