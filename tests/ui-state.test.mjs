import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseDicomBuffer } from '../src/dicom/parser.js';
import { DICOMDIR_SOP_CLASS, DicomDocumentSession, countDocInvalid, listDocInvalid } from '../src/dicom/documentSession.js';
import { runDicomQaCheck } from '../src/dicom/qaChecker.js';
import { generateSampleDicomBuffer } from '../src/dicom/sampleGenerator.js';
import { writeDicomDocument } from '../src/dicom/writer.js';
import { AppStore, canEditNodeValue, countDocChanges, getReadOnlyTagMessage, isMediaStorageSopClassSynced } from '../src/state/store.js';
import { buildCompareRows } from '../src/ui/compareView.js';
import { ModalManager } from '../src/ui/modals.js';
import { PixelPanel } from '../src/ui/pixelPanel.js';
import { RawView } from '../src/ui/rawView.js';
import { TreeView } from '../src/ui/treeView.js';
import { createFileIoController } from '../src/io/fileIo.js';
import { stripDicomBaseName } from '../src/utils/uiHelpers.js';
import { setLang, t } from '../src/i18n.js';

globalThis.localStorage = { getItem: () => null, setItem() {} };

const patientName = (doc) => doc.datasetNodes.find((n) => n.tag === '00100010');

test('typing starts a fresh undo group after save and after navigating history', async (t) => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'typing.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  const pn = patientName(doc);
  const clock = t.mock.method(Date, 'now', () => 1000);
  const type = (value) => store.updateNodeValue(pn.id, value, { coalesce: true });

  type('A');
  store.markSaved(doc, store.getDocumentRevision(doc));
  type('AB');
  store.undo();
  assert.equal(pn.value, 'A');
  assert.equal(countDocChanges(doc), 0);

  store.redo();
  type('ABC');
  store.undo();
  assert.equal(pn.value, 'AB');

  clock.mock.mockImplementation(() => 1800);
  type('ABCD');
  clock.mock.mockImplementation(() => 2600);
  type('ABCDE');
  store.undo();
  assert.equal(pn.value, 'ABCD');
});

test('redo of Revert preserves its original target after saving the undone state', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'revert.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  const pn = patientName(doc);
  const original = pn.value;
  store.updateNodeValue(pn.id, 'EDITED');
  store.revertNode(pn.id);
  store.undo();
  store.markSaved(doc, store.getDocumentRevision(doc));
  store.redo();
  assert.equal(pn.value, original);
  assert.equal(countDocChanges(doc), 1);
});

test('redo of Revert still removes a newly added tag after saving with the tag present', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'revert_added.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  const { node } = store.addTag({ group: 0x0010, element: 0x21b0, vr: 'LT', value: 'NOTE' });
  store.revertNode(node.id);
  store.undo();
  store.markSaved(doc, store.getDocumentRevision(doc));
  store.redo();
  assert.equal(node.status, 'deleted');
  assert.equal(countDocChanges(doc), 1);
  store.undo();
  assert.equal(node.status, 'unchanged');
  assert.equal(countDocChanges(doc), 0);
});

test('redo of sequence Revert detects item changes against the most recent save', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'revert_sq.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  const sq = doc.datasetNodes.find((n) => n.tag === '00081115');
  const originalCount = sq.items.length;
  store.addSequenceItem(sq.id);
  store.revertNode(sq.id);
  store.undo();
  store.markSaved(doc, store.getDocumentRevision(doc));
  store.redo();
  assert.equal(sq.items.length, originalCount);
  assert.equal(sq.status, 'modified');
  store.undo();
  assert.equal(countDocChanges(doc), 0);
});

test('lazy parsing applies the default cap to sequence expansion just like a pre-parsed document', async () => {
  const buffer = await generateSampleDicomBuffer();
  const store = new AppStore();
  await store.loadFileItems([{ name: 'lazy.dcm', arrayBuffer: buffer }]);
  const sq = store.doc.datasetNodes.find((n) => n.tag === '00081115');
  assert.equal(store.expandedIds.has(sq.id), true);
  assert.equal(store.expandedIds.has(sq.items[0].id), true);
});

test('both batch editors clear busy state when the opening notification throws', async () => {
  const store = new AppStore();
  store.subscribe((reason) => {
    if (reason === 'files') throw new Error('render failed');
  });
  await assert.rejects(store.applyAnonymizationAllFiles([]), /render failed/);
  assert.equal(store.isBusy, false);
  await assert.rejects(store.batchEditAcrossFiles({ group: 0x0010, element: 0x0010 }), /render failed/);
  assert.equal(store.isBusy, false);
});

test('batch edits discard redo in the active file', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'batch_redo.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  store.updateNodeValue(patientName(doc).id, 'OLD EDIT');
  store.undo();
  await store.batchEditAcrossFiles({ group: 0x0010, element: 0x0010, vr: 'PN', value: 'BATCH', mode: 'set' });
  assert.equal(store.canRedo(), false);

  store.undo();
  await store.applyAnonymizationAllFiles([{ tag: '00100010', replacement: 'ANON' }]);
  assert.equal(store.canRedo(), false);
});

test('markSaved preserves undo/redo history for edits, deletes, and added tags', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'sample.dcm');
  const store = new AppStore();
  store.loadDocument(doc);

  const pn = patientName(doc);
  const origPn = pn.value;
  store.updateNodeValue(pn.id, 'EDITED^ONE');
  store.toggleDeleteNode(doc.datasetNodes.find((n) => n.tag === '00104000').id);
  const addedRes = store.addTag({ group: 0x0010, element: 0x21b0, vr: 'LT', value: 'NOTE' });
  assert.equal(addedRes.duplicate, false);

  assert.equal(store.markSaved(doc, store.getDocumentRevision(doc)), true);
  assert.equal(countDocChanges(doc), 0);
  assert.equal(store.canUndo(), true);

  // Undo added tag -> marked deleted (file dirty again)
  store.undo();
  assert.equal(addedRes.node.status, 'deleted');
  assert.equal(countDocChanges(doc), 1);

  // Undo deleted tag -> re-inserted into datasetNodes as added
  store.undo();
  const restoredComment = doc.datasetNodes.find((n) => n.tag === '00104000');
  assert.ok(restoredComment);
  assert.equal(restoredComment.status, 'added');

  // Undo edited tag -> value reverted and marked modified against saved baseline
  store.undo();
  assert.equal(pn.value, origPn);
  assert.equal(pn.status, 'modified');

  // Redo all three -> back to clean saved state
  store.redo();
  store.redo();
  store.redo();
  assert.equal(pn.value, 'EDITED^ONE');
  assert.equal(doc.datasetNodes.find((n) => n.tag === '00104000'), undefined);
  assert.equal(addedRes.node.status, 'unchanged');
  assert.equal(countDocChanges(doc), 0);
});

test('undoing an added or cleared SOPInstanceUID restores read-only MediaStorageSOPInstanceUID', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'sop_undo.dcm');
  // Remove (0008,0018) before loading so we start with Part 10 (0002,0003) and absent (0008,0018)
  const metaSop = doc.metaNodes.find((n) => n.tag === '00020003');
  const origMetaUid = metaSop.value;
  doc.datasetNodes = doc.datasetNodes.filter((n) => n.tag !== '00080018');

  const store = new AppStore();
  store.loadDocument(doc);
  store.addTag({ group: 0x0008, element: 0x0018, vr: 'UI', value: '2.25.7777' });
  assert.equal(metaSop.value, '2.25.7777');
  assert.equal(metaSop.status, 'modified');

  store.undo();
  assert.equal(metaSop.value, origMetaUid);
  assert.equal(metaSop.status, 'unchanged');
  assert.equal(countDocChanges(doc), 0);
});

test('undoing a SOPInstanceUID edit restores an originally mismatched File Meta UID', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'meta_mismatch.dcm');
  const metaSop = doc.metaNodes.find((n) => n.tag === '00020003');
  metaSop.value = metaSop.originalValue = '2.25.10';
  const store = new AppStore();
  store.loadDocument(doc);
  const root = doc.datasetNodes.find((n) => n.tag === '00080018');

  store.updateNodeValue(root.id, '2.25.11');
  assert.equal(metaSop.value, '2.25.11');
  store.undo();
  assert.equal(metaSop.value, '2.25.10');
  assert.equal(countDocChanges(doc), 0);
});

test('pending-delete Sequence blocks child edits/additions and excludes children from counts', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'del_sq.dcm');
  const store = new AppStore();
  store.loadDocument(doc);

  const sq = doc.datasetNodes.find((n) => n.tag === '00081115');
  const childSq = sq.items[0].children.find((n) => n.tag === '0008114A');
  const leaf = childSq.items[0].children.find((n) => n.tag === '00081155');
  const origLeaf = leaf.value;

  // Introduce a VR error on leaf, then mark parent SQ for deletion
  store.updateNodeValue(leaf.id, 'BAD_UID_CHARS!');
  assert.equal(store.getStatsAndDiff().invalid, 1);

  store.toggleDeleteNode(sq.id);
  assert.equal(sq.status, 'deleted');

  const leafInfo = store.findNodeInfo(leaf.id);
  assert.equal(leafInfo.ancestorDeleted, true);
  assert.equal(canEditNodeValue(leaf, leafInfo), false);
  assert.equal(store.updateNodeValue(leaf.id, '2.25.1'), false);
  assert.equal(leaf.value, 'BAD_UID_CHARS!');

  const addRes = store.addTag({
    group: 0x0010,
    element: 0x4000,
    vr: 'LT',
    value: 'blocked',
    targetList: sq.items[0].children,
    targetSection: 'main',
  });
  assert.equal(addRes.invalidLocation, 'deletedSeqEditErr');

  // Deleted SQ's children are excluded from change/invalid/diff counts
  assert.equal(countDocChanges(doc), 1);
  const stats = store.getStatsAndDiff();
  assert.equal(stats.invalid, 0);
  assert.equal(stats.diffs.length, 1);
  assert.equal(stats.diffs[0].node, sq);

  // Restoring SQ re-enables editing
  store.toggleDeleteNode(sq.id);
  assert.equal(store.findNodeInfo(leaf.id).ancestorDeleted, false);
  assert.equal(store.updateNodeValue(leaf.id, origLeaf), true);
});

test('undo coalescing merges rapid typing and default SQ expansion is capped', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'coalesce.dcm');
  // Add a large 60-item sequence to verify default expansion cap
  const bigItems = Array.from({ length: 60 }, (_, i) => ({ id: `big_item_${i}`, children: [] }));
  doc.datasetNodes.push({
    id: 'big_sq',
    group: 0x5200,
    element: 0x9230,
    tag: '52009230',
    formattedTag: '(5200,9230)',
    keyword: 'PerFrameFunctionalGroupsSequence',
    name: 'Per-Frame Functional Groups Sequence',
    vr: 'SQ',
    isSequence: true,
    isBinary: false,
    items: bigItems,
    status: 'unchanged',
    value: '',
    originalValue: '',
  });

  const store = new AppStore();
  store.loadDocument(doc);
  assert.equal(store.expandedIds.has('big_sq'), false);
  assert.equal(store.expandedIds.has('big_item_0'), false);

  const pn = patientName(doc);
  const orig = pn.value;
  store.updateNodeValue(pn.id, 'A', { coalesce: true });
  store.updateNodeValue(pn.id, 'AB', { coalesce: true });
  store.updateNodeValue(pn.id, 'ABC', { coalesce: true });
  assert.equal(store.undoStack.length, 1);
  assert.equal(pn.value, 'ABC');

  store.undo();
  assert.equal(pn.value, orig);
  store.redo();
  assert.equal(pn.value, 'ABC');
});

test('anonymization contracts: doc.deidentified, recursive action replace/empty/remove, shared UID map, word-boundary methodText, deleted root reuse', async () => {
  const bytes = await generateSampleDicomBuffer();
  const docA = await parseDicomBuffer(bytes, 'a.dcm');
  const docB = await parseDicomBuffer(bytes, 'b.dcm');

  // Nest a PatientName inside SQ on docA to verify recursive preset application
  const sqItem = docA.datasetNodes.find((n) => n.tag === '00081115').items[0];
  const nestedPn = {
    id: 'nested_pn',
    group: 0x0010,
    element: 0x0010,
    tag: '00100010',
    formattedTag: '(0010,0010)',
    keyword: 'PatientName',
    name: 'Patient Name',
    vr: 'PN',
    isSequence: false,
    isBinary: false,
    value: 'NESTED^PATIENT',
    originalValue: 'NESTED^PATIENT',
    status: 'unchanged',
  };
  sqItem.children.push(nestedPn);

  const store = new AppStore();
  store.loadDocument(docA);
  // Add & delete (0012,0062) + add a private tag to verify Finding 18
  store.addTag({ group: 0x0012, element: 0x0062, vr: 'CS', value: 'NO' });
  const existingDeid = docA.datasetNodes.find((n) => n.tag === '00120062');
  assert.equal(store.markSaved(docA, store.getDocumentRevision(docA)), true);
  store.toggleDeleteNode(existingDeid.id);
  store.addTag({ group: 0x0009, element: 0x1099, vr: 'LO', value: 'ADDED_PRIV' });

  store.loadDocument(docB, null, { append: true });
  const refUidB = docB.datasetNodes
    .find((n) => n.tag === '00081115').items[0].children
    .find((n) => n.tag === '0008114A').items[0].children
    .find((n) => n.tag === '00081155');
  const origExternalRef = refUidB.value;
  const origSopClass = docA.datasetNodes.find((n) => n.tag === '00080016').value;
  assert.ok(origSopClass.startsWith('1.2.840.10008.'));

  const longMethod = 'PS3.15 Partial De-identification Profile With Extended Options Exceeding Sixty Four Characters';
  const rules = [
    { tag: '00100010', action: 'replace', replacement: 'ANON' },
    { tag: '00100020', action: 'empty', replacement: 'IGNORED' },
    { tag: '00104000', action: 'remove', replacement: '' },
  ];

  const res = await store.applyAnonymizationAllFiles(rules, {
    markDeidentified: true,
    methodText: longMethod,
    stripPrivate: true,
    regenerateUids: true,
  });
  assert.equal(res.affectedFiles, 2);

  // Contract 1: doc.deidentified set to true
  assert.equal(docA.deidentified, true);
  assert.equal(docB.deidentified, true);

  // Contract 2: recursive replace/empty/remove
  assert.equal(patientName(docA).value, 'ANON');
  assert.equal(nestedPn.value, 'ANON');
  assert.equal(docA.datasetNodes.find((n) => n.tag === '00100020').value, '');
  assert.equal(docA.datasetNodes.find((n) => n.tag === '00104000').status, 'deleted');

  // Contract 3: word-boundary truncation <= 64 chars (no mid-word cut)
  const methodVal = docA.datasetNodes.find((n) => n.tag === '00120063').value;
  assert.ok(methodVal.length <= 64);
  assert.equal(methodVal, 'PS3.15 Partial De-identification Profile With Extended Options');

  // Contract 4: instance/reference UIDs are remapped via one shared map; SOP classes are untouched.
  assert.equal(docA.datasetNodes.find((n) => n.tag === '00080016').value, origSopClass);
  assert.equal(docA.metaNodes.find((n) => n.tag === '00020002').value, origSopClass);
  assert.notEqual(refUidB.value, origExternalRef);
  assert.equal(
    docA.datasetNodes.find((n) => n.tag === '0020000D').value,
    docB.datasetNodes.find((n) => n.tag === '0020000D').value
  );

  // Finding 18: no duplicate (0012,0062) and added private tag spliced out (not left 'deleted')
  assert.equal(docA.datasetNodes.filter((n) => n.tag === '00120062').length, 1);
  assert.equal(docA.datasetNodes.find((n) => n.tag === '00120062').value, 'YES');
  assert.equal(docA.datasetNodes.find((n) => n.tag === '00091099'), undefined);

  // Undo restores doc.deidentified and nested/removed tags
  await store.switchToFile(store.files[0].id);
  store.undo();
  assert.equal(docA.deidentified, false);
  assert.equal(nestedPn.value, 'NESTED^PATIENT');
  assert.equal(docA.datasetNodes.find((n) => n.tag === '00104000').status, 'unchanged');
  assert.ok(docA.datasetNodes.find((n) => n.tag === '00091099'));
});

test('anonymization can change the Part 10 export alone and reports skipped dates', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'already_marked.dcm');
  doc.preamble[0] = 42;
  const store = new AppStore();
  store.loadDocument(doc);
  store.addTag({ group: 0x0012, element: 0x0062, vr: 'CS', value: 'YES' });
  const date = doc.datasetNodes.find((n) => n.tag === '00080020');
  const makeDatesUnshiftable = (nodes) => {
    for (const node of nodes) {
      if (node.vr === 'DA' || node.vr === 'DT') {
        store.updateNodeValue(node.id, node === date ? '20240230' : '');
      }
      for (const item of node.items || []) makeDatesUnshiftable(item.children);
    }
  };
  makeDatesUnshiftable(doc.datasetNodes);
  store.markSaved(doc, store.getDocumentRevision(doc));
  const opts = { markDeidentified: true, shiftDates: true, dateShiftDays: 1 };

  const res = await store.applyAnonymizationAllFiles([], opts);
  assert.equal(res.dateSkips, 1);
  assert.equal(doc.deidentified, true);
  assert.equal((await writeDicomDocument(doc))[0], 0);
  assert.ok(countDocChanges(doc) > 0);
  store.markSaved(doc, store.getDocumentRevision(doc));
  store.undo();
  assert.ok(countDocChanges(doc) > 0);
  assert.equal((await writeDicomDocument(doc))[0], 42);
  store.redo();
  assert.equal(countDocChanges(doc), 0);
});

test('anonymization removes identifying File Meta and preserves nonstandard SOP class UIDs', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'private_class.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  const privateClass = '1.2.826.0.1.3680043.999.1';
  const sopClass = doc.datasetNodes.find((n) => n.tag === '00080016');
  const metaClass = doc.metaNodes.find((n) => n.tag === '00020002');
  const metaImplementation = doc.metaNodes.find((n) => n.tag === '00020012');
  const originalImplementation = metaImplementation.value;
  store.updateNodeValue(sopClass.id, privateClass);
  store.updateNodeValue(metaClass.id, privateClass);
  const { node: sourceAe } = store.addTag({ group: 0x0002, element: 0x0016, vr: 'AE', value: 'ORIGINAL_AE' });
  store.markSaved(doc, store.getDocumentRevision(doc));

  store.applyAnonymization([], { regenerateUids: true });
  assert.equal(sopClass.value, privateClass);
  assert.equal(metaClass.value, privateClass);
  assert.equal(metaImplementation.value, originalImplementation);
  assert.equal(sourceAe.status, 'deleted');
  store.undo();
  assert.equal(sourceAe.status, 'unchanged');
});

test('ensureUtf8Charset restores deleted (0008,0005) and sets ISO_IR 192 in one atomic undo step', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'utf8.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  const cs = doc.datasetNodes.find((n) => n.tag === '00080005');
  store.updateNodeValue(cs.id, 'ISO_IR 100');
  store.markSaved(doc, store.getDocumentRevision(doc));
  store.toggleDeleteNode(cs.id);
  const stackBefore = store.undoStack.length;

  store.ensureUtf8Charset();
  assert.equal(store.undoStack.length, stackBefore + 1);
  assert.equal(cs.status, 'modified');
  assert.equal(cs.value, 'ISO_IR 192');

  store.undo();
  assert.equal(cs.status, 'deleted');
  assert.equal(cs.value, 'ISO_IR 100');
});

test('removeFile returns fallbackErrors when remaining lazy files fail to parse', async () => {
  const goodBuf = await generateSampleDicomBuffer();
  const corruptBuf = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]).buffer;
  const store = new AppStore();
  await store.loadFileItems([
    { name: 'good.dcm', arrayBuffer: goodBuf.slice(0) },
    { name: 'bad.dcm', arrayBuffer: corruptBuf },
  ]);

  const res = await store.removeFile(store.files[0].id);
  assert.equal(res.fallbackErrors.length, 1);
  assert.equal(res.fallbackErrors[0].fileName, 'bad.dcm');
  assert.equal(store.doc, null);
});

test('buildCompareRows preserves duplicate tags and does not double-count ancestor context in hiddenEqualMatches', async () => {
  const bytes = await generateSampleDicomBuffer();
  const a = await parseDicomBuffer(bytes, 'a.dcm');
  const b = await parseDicomBuffer(bytes, 'b.dcm');

  // 1) Ancestor SQ (0008,1115) matches search query '(0008,1115)', while a nested leaf differs
  const leafB = b.datasetNodes
    .find((n) => n.tag === '00081115').items[0].children
    .find((n) => n.tag === '0008114A').items[0].children
    .find((n) => n.tag === '00081155');
  leafB.value = '2.25.123456789';

  const res = buildCompareRows(a, b, { diffOnly: true, searchQuery: '(0008,1115)' });
  assert.ok(res.rows.some((r) => r.a?.tag === '(0008,1115)' && r.isContext === true));
  // Equal ancestor SQs (0008,1115) & (0008,114A) are shown as context, so hiddenEqualMatches counts only hidden equal leaves
  assert.equal(res.rows.filter((r) => r.isContext).length, 2);
  assert.equal(res.hiddenEqualMatches, 2);

  // 2) Duplicate private tags at same level are both preserved
  const mkDup = (val) => ({
    id: `dup_${val}`,
    group: 0x0009,
    element: 0x1055,
    tag: '00091055',
    formattedTag: '(0009,1055)',
    keyword: 'PrivateTag',
    name: 'Private Tag',
    vr: 'LO',
    isSequence: false,
    isBinary: false,
    value: val,
    status: 'unchanged',
  });
  a.datasetNodes.push(mkDup('FIRST'), mkDup('SECOND'));
  b.datasetNodes.push(mkDup('FIRST'), mkDup('CHANGED_SECOND'));
  const dupRes = buildCompareRows(a, b, { diffOnly: true });
  const dupRows = dupRes.rows.filter((r) => r.a?.tag === '(0009,1055)');
  assert.equal(dupRows.length, 1);
  assert.equal(dupRows[0].a.value, 'SECOND');
  assert.equal(dupRows[0].b.value, 'CHANGED_SECOND');
});

test('buildCompareRows keeps a sequence and its descendants before the next duplicate tag', () => {
  const sequence = {
    tag: '00081115', formattedTag: '(0008,1115)', vr: 'SQ', isSequence: true,
    items: [{ children: [{ tag: '0020000E', formattedTag: '(0020,000E)', vr: 'UI', value: '2.25.1' }] }],
  };
  const duplicate = { ...sequence, items: [] };
  const doc = { datasetNodes: [sequence, duplicate] };
  const { rows } = buildCompareRows(doc, doc, { diffOnly: false });
  assert.deepEqual(rows.map((row) => row.a.value), ['1 item(s)', '2.25.1', '0 item(s)']);
});

test('Raw View search debounce cannot overwrite Hex when switching formats', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const elements = new Map();
  function element(selector) {
    if (!elements.has(selector)) {
      const el = new EventTarget();
      el.classList = { toggle() {} };
      elements.set(selector, el);
    }
    return elements.get(selector);
  }
  const hexButton = element('hex-btn');
  hexButton.dataset = { rawFmt: 'hex' };
  const raw = new RawView({
    querySelector: element,
    querySelectorAll: () => [hexButton],
  }, { doc: {} });
  const renderText = t.mock.method(raw, '_renderTextContent', () => {});
  const renderHex = t.mock.method(raw, '_renderHexContent', () => {});
  raw._bindEvents();
  const search = element('#raw-search-input');
  search.value = 'patient';
  search.dispatchEvent(new Event('input'));
  hexButton.dispatchEvent(new Event('click'));
  t.mock.timers.tick(120);
  assert.equal(renderHex.mock.callCount(), 1);
  assert.equal(renderText.mock.callCount(), 0);
});

test('a modal traps programmatic focus, ignores IME Escape and restores the opener', (t) => {
  const doc = new EventTarget();
  const win = new EventTarget();
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalHTMLElement = Object.getOwnPropertyDescriptor(globalThis, 'HTMLElement');
  class Element {
    isConnected = true;
    tabIndex = 0;
    focus() {
      doc.activeElement = this;
      const event = new Event('focusin');
      Object.defineProperty(event, 'target', { value: this });
      doc.dispatchEvent(event);
    }
    matches() { return false; }
    closest() { return null; }
    getClientRects() { return [{}]; }
  }
  Object.assign(globalThis, { window: win, document: doc, HTMLElement: Element });
  t.after(() => {
    for (const [key, original] of Object.entries({
      window: originalWindow, document: originalDocument, HTMLElement: originalHTMLElement,
    })) {
      if (original) Object.defineProperty(globalThis, key, original);
      else delete globalThis[key];
    }
  });
  const opener = new Element();
  const inside = new Element();
  let hidden = true;
  const root = {
    addEventListener() {},
    classList: { contains: () => hidden, add: () => { hidden = true; }, remove: () => { hidden = false; } },
    querySelector: () => null,
    querySelectorAll: () => [inside],
    contains: (el) => el === inside,
  };
  const modal = new ModalManager(root, {});
  opener.focus();
  modal._showModal();
  assert.equal(doc.activeElement, inside);
  opener.focus();
  assert.equal(doc.activeElement, inside);
  const pressEscape = (isComposing) => win.dispatchEvent(Object.assign(
    new Event('keydown', { cancelable: true }), { key: 'Escape', isComposing },
  ));
  pressEscape(true);
  assert.equal(hidden, false);
  pressEscape(false);
  assert.equal(hidden, true);
  assert.equal(doc.activeElement, opener);
});

test('PixelPanel releases decoded bitmap on collapse/pruneStaleDoc and preserves DOM across frame steps', async (t) => {
  let closedCount = 0;
  let innerHtmlWrites = 0;
  const mockCanvas = {
    style: {},
    clientWidth: 100,
    clientHeight: 100,
    addEventListener() {},
    getContext: () => ({
      createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData() {},
      save() {},
      restore() {},
      drawImage() {},
    }),
  };
  const mockFrameSlider = { value: '0', max: '1', addEventListener() {} };
  const container = {
    _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(v) { innerHtmlWrites++; this._html = v; },
    addEventListener() {},
    classList: { add() {}, remove() {}, toggle() {} },
    querySelector(sel) {
      if (sel === '#pixel-canvas') return innerHtmlWrites > 0 ? mockCanvas : null;
      if (sel === '#pixel-frame') return mockFrameSlider;
      return null;
    },
    querySelectorAll: () => [],
  };

  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevCreateBitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { innerWidth: 1200 } });
  Object.defineProperty(globalThis, 'createImageBitmap', {
    configurable: true,
    writable: true,
    value: async () => ({ width: 2, height: 2, close() { closedCount++; } }),
  });
  t.after(() => {
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else delete globalThis.window;
    if (prevCreateBitmap) Object.defineProperty(globalThis, 'createImageBitmap', prevCreateBitmap);
    else delete globalThis.createImageBitmap;
  });

  const makeMultiFrameDoc = (name) => ({
    fileName: name,
    transferSyntaxInfo: { compressed: true, codec: 'jpeg-baseline' },
    datasetNodes: [
      { tag: '00280002', value: '3', status: 'unchanged' },
      { tag: '00280004', value: 'RGB', status: 'unchanged' },
      { tag: '00280008', value: '2', status: 'unchanged' },
      { tag: '00280010', value: '2', status: 'unchanged' },
      { tag: '00280011', value: '2', status: 'unchanged' },
      {
        tag: '7FE00010',
        encapsulated: true,
        fragments: [Uint8Array.of(0xff, 0xd8, 0xff, 0xd9), Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)],
        status: 'unchanged',
      },
    ],
  });

  const doc1 = makeMultiFrameDoc('f1.dcm');
  const doc2 = makeMultiFrameDoc('f2.dcm');
  const store = {
    viewMode: 'tree',
    showPixelPanel: true,
    doc: doc1,
    files: [{ doc: doc1 }, { doc: doc2 }],
    pixelVersion: 1,
  };
  const panel = new PixelPanel(container, store);
  await panel.sync(true);
  const writesAfterFirst = innerHtmlWrites;

  // Frame step must update in place without rebuilding innerHTML (keeps frame slider intact!)
  panel._frameIndex = 1;
  await panel._loadAndDrawFrame();
  assert.equal(innerHtmlWrites, writesAfterFirst);
  assert.equal(closedCount, 1);

  // Switching to doc2 resets _frameIndex to 0 and _invert to false
  panel._invert = true;
  store.doc = doc2;
  store.pixelVersion++;
  await panel.sync();
  assert.equal(panel._frameIndex, 0);
  assert.equal(panel._invert, false);

  // Closing doc2 and pruning releases bitmap and doc reference
  store.files = [{ doc: doc1 }];
  store.doc = doc1;
  panel.pruneStaleDoc();
  assert.equal(panel._decoded, null);
  assert.equal(panel._previewDoc, null);
  assert.ok(closedCount >= 3);

  // Collapsing panel also releases decoded buffer
  await panel.sync(true);
  assert.ok(panel._decoded);
  store.showPixelPanel = false;
  await panel.sync();
  assert.equal(panel._decoded, null);
  assert.equal(panel._previewDoc, null);

  // A decode already in progress must not repopulate a collapsed panel.
  store.showPixelPanel = true;
  const pending = panel.sync(true);
  store.showPixelPanel = false;
  await panel.sync();
  const closesBeforePending = closedCount;
  await pending;
  assert.equal(closedCount, closesBeforePending + 1);
  assert.equal(panel._decoded, null);
});

test('PixelPanel applies Enhanced per-frame windows and keeps frame controls after a failed decode', async (t) => {
  globalThis.window = { innerWidth: 1200 };
  t.after(() => { delete globalThis.window; });
  const ctx = {
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData() {},
  };
  const canvas = { style: {}, getContext: () => ctx };
  const container = {
    innerHTML: '',
    addEventListener() {},
    classList: { add() {}, remove() {}, toggle() {} },
    querySelector: (sel) => sel === '#pixel-canvas' ? canvas : null,
    querySelectorAll: () => [],
  };
  const tag = (tag, value) => ({ tag, value, status: 'unchanged' });
  const seq = (hex, groups) => ({ ...tag(hex, ''), items: groups.map((children) => ({ children })) });
  const voi = (wc, ww) => seq('00289132', [[tag('00281050', wc), tag('00281051', ww)]]);
  const doc = {
    datasetNodes: [
      tag('00280004', 'MONOCHROME2'), tag('00280008', '3'), tag('00280010', '1'),
      tag('00280011', '2'), tag('00280100', '8'), tag('00280101', '8'), tag('00280102', '7'),
      seq('52009230', [[voi('12.5', '20')], [voi('50.5', '80')], []]),
      { ...tag('7FE00010', ''), rawBytes: Uint8Array.of(0, 24, 1, 99) },
    ],
  };
  const panel = new PixelPanel(container, { doc, showPixelPanel: true, pixelVersion: 1 });
  await panel.sync(true);
  assert.equal(panel._wc, 12.5);
  panel._frameIndex = 1;
  await panel._loadAndDrawFrame();
  assert.equal(panel._wc, 50.5);
  assert.equal(panel._ww, 80);
  panel._frameIndex = 2;
  await panel._loadAndDrawFrame();
  assert.equal(panel._decoded.kind, 'unsupported');
  assert.match(container.innerHTML, /id="pixel-frame"/);
});

test('saveAllToFolder avoids silent overwrite on existing files, saveAllAsZip preserves dirty/undo, and saveFileEntry serializes before picker', async (t) => {
  const bytes = await generateSampleDicomBuffer();
  const doc1 = await parseDicomBuffer(bytes, 'slice.dcm');
  const store = new AppStore();
  store.loadDocument(doc1);
  store.updateNodeValue(patientName(doc1).id, 'EDITED^PATIENT');

  const writtenFiles = new Map();
  // Pre-populate destination directory with an existing slice.dcm
  writtenFiles.set('slice.dcm', new Uint8Array([9, 9, 9]));

  let confirmCalls = 0;
  let confirmAnswer = false;
  let pickerCalls = 0;
  let pickedSaveHandle = null;
  let throwDuringBusyNotification = false;
  const mockDirHandle = {
    name: 'out_dir',
    async getDirectoryHandle() { return mockDirHandle; },
    async getFileHandle(name, opts = {}) {
      if (!opts.create && !writtenFiles.has(name)) {
        const err = new Error('Not found');
        err.name = 'NotFoundError';
        throw err;
      }
      return {
        name,
        async createWritable() {
          let buf = null;
          return {
            async write(data) { buf = data; },
            async close() { writtenFiles.set(name, buf); },
            async abort() {},
          };
        },
      };
    },
  };

  const fakeWin = {
    isSecureContext: true,
    confirm: () => { confirmCalls++; return confirmAnswer; },
    showDirectoryPicker: async () => mockDirHandle,
    showSaveFilePicker: async () => { pickerCalls++; return pickedSaveHandle; },
    addEventListener() {},
  };
  const fakeDoc = {
    body: { appendChild() {} },
    createElement: () => ({ click() {}, remove() {} }),
  };

  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakeWin });
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: fakeDoc });
  t.mock.method(URL, 'createObjectURL', () => 'blob:test');
  t.mock.method(URL, 'revokeObjectURL', () => {});
  t.mock.method(console, 'error', () => {});
  t.after(() => {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
  });

  const fileIo = createFileIoController({
    store,
    modals: { openFileError() {} },
    fileInput: { addEventListener() {} },
    dragOverlay: { classList: { add() {}, remove() {} } },
    showToast() {},
    onBusyChange() { if (throwDuringBusyNotification) throw new Error('render failed'); },
  });

  // 1) saveAllAsZip must NOT clear dirty state or undo stack
  await fileIo.saveAllAsZip();
  assert.equal(countDocChanges(doc1), 1);
  assert.equal(store.canUndo(), true);

  // 2) saveAllToFolder when user cancels overwrite -> writes unused slice_2.dcm, preserves original slice.dcm
  confirmAnswer = false;
  await fileIo.saveAllToFolder();
  assert.equal(confirmCalls, 1);
  assert.deepEqual(Array.from(writtenFiles.get('slice.dcm')), [9, 9, 9]);
  assert.ok(writtenFiles.has('slice_2.dcm'));
  assert.equal(countDocChanges(doc1), 1);

  // More instances of the same source name must continue the suffix sequence.
  const doc2 = await parseDicomBuffer(bytes, 'slice.dcm');
  store.loadDocument(doc2, null, { append: true });
  writtenFiles.set('slice_2.dcm', Uint8Array.of(2));
  await fileIo.saveAllToFolder();
  assert.ok(writtenFiles.has('slice_3.dcm'));
  assert.ok(writtenFiles.has('slice_4.dcm'));
  assert.deepEqual(Array.from(writtenFiles.get('slice_2.dcm')), [2]);

  // 3) saveAllToFolder when user confirms overwrite -> overwrites existing slice.dcm
  confirmCalls = 0;
  confirmAnswer = true;
  await fileIo.saveAllToFolder();
  assert.equal(confirmCalls, 1);
  assert.ok(writtenFiles.get('slice.dcm').length > 100);
  assert.equal(countDocChanges(doc1), 1);

  // 4) A failed write to a chosen file falls back to download but keeps dirty state.
  await store.switchToFile(store.files[0].id);
  pickedSaveHandle = {
    name: 'target.dcm',
    async createWritable() { throw new Error('Permission denied'); },
  };
  await fileIo.saveDocumentAs();
  assert.equal(pickerCalls, 1);
  assert.equal(countDocChanges(doc1), 1);

  // 5) A renderer exception at the start of saving cannot lock future saves.
  throwDuringBusyNotification = true;
  await fileIo.saveDocumentAs();
  assert.equal(fileIo.isBusy(), false);
  throwDuringBusyNotification = false;

  // 6) saveFileEntry serializes before opening showSaveFilePicker
  const docBad = await parseDicomBuffer(bytes, 'bad_charset.dcm');
  store.loadDocument(docBad);
  // Remove SpecificCharacterSet (0008,0005) and put non-ASCII value so writeDicomDocument rejects
  docBad.datasetNodes = docBad.datasetNodes.filter((n) => n.tag !== '00080005');
  store.updateNodeValue(patientName(docBad).id, '한글');
  pickerCalls = 0;
  await fileIo.saveDocumentAs();
  assert.equal(pickerCalls, 0);
});

test('service worker precaches every source module and tracks skipWaiting through the message event', async () => {
  const urls = [];
  const events = new Map();
  const skipWaiting = Promise.resolve();
  const base = new URL('../', import.meta.url);
  runInNewContext(readFileSync(new URL('sw.js', base), 'utf8'), {
    self: {
      addEventListener: (name, listener) => events.set(name, listener),
      skipWaiting: () => skipWaiting,
    },
    caches: { open: async () => ({ add: async (req) => urls.push(req.url) }) },
    Request: class { constructor(url) { this.url = url; } },
  });
  let installed;
  events.get('install')({ waitUntil: (promise) => { installed = promise; } });
  await installed;
  const modules = readdirSync(new URL('src/', base), { recursive: true })
    .filter((path) => path.endsWith('.js')).map((path) => `./src/${path.replaceAll('\\', '/')}`).sort();
  assert.deepEqual(urls.filter((url) => url.endsWith('.js')).sort(), modules);
  let activation;
  events.get('message')({ data: { type: 'SKIP_WAITING' }, waitUntil: (promise) => { activation = promise; } });
  assert.equal(activation, skipWaiting);
});

test('stripDicomBaseName handles .dcm, .dicom, .dcm.gz, Windows/POSIX paths, and i18n removes HIPAA Safe Harbor claim', () => {
  assert.equal(stripDicomBaseName('folder/study.dcm'), 'study');
  assert.equal(stripDicomBaseName('folder\\study.dicom'), 'study');
  assert.equal(stripDicomBaseName('a/b/brain.dcm.gz'), 'brain');
  assert.equal(stripDicomBaseName('a/b/brain.dicom.gz'), 'brain');
  assert.equal(stripDicomBaseName('a/b/plain.gz'), 'plain');

  setLang('en');
  assert.equal(t('modalAnonProfHipaa').includes('HIPAA Safe Harbor'), false);
  assert.ok(t('deletedSeqEditErr') !== 'deletedSeqEditErr');
  assert.ok(t('toastSavedAs', { name: 'a$&_{bytes}.dcm', bytes: 42 }).includes('a$&_{bytes}.dcm'));
  setLang('ko');
  assert.equal(t('modalAnonProfHipaa').includes('HIPAA Safe Harbor'), false);
  assert.ok(t('deletedSeqEditErr') !== 'deletedSeqEditErr');
});

test('Korean and English have the same translation keys', () => {
  const source = readFileSync(new URL('../src/i18n.js', import.meta.url), 'utf8');
  const dictionaries = runInNewContext(`${source.replace(/^export /gm, '')}\n MESSAGES`);
  assert.deepEqual(Object.keys(dictionaries.ko).sort(), Object.keys(dictionaries.en).sort());
});

test('editing SOP Class UID mirrors into Media Storage SOP Class UID and undo restores it', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'cls.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  const meta = doc.metaNodes.find((n) => n.tag === '00020002');
  const cls = doc.datasetNodes.find((n) => n.tag === '00080016');
  const before = meta.value;
  store.updateNodeValue(cls.id, '1.2.840.10008.5.1.4.1.1.4');
  assert.equal(meta.value, '1.2.840.10008.5.1.4.1.1.4');
  store.undo();
  assert.equal(meta.value, before);
  assert.equal(meta.status, 'unchanged');

  store.redo();
  const saved = await parseDicomBuffer(await writeDicomDocument(doc), 'cls.dcm');
  assert.equal(saved.metaNodes.find((n) => n.tag === '00020002').value.trim(), meta.value.trim());
  store.markSaved(doc, store.getDocumentRevision(doc));
  assert.equal(meta.status, 'unchanged');
  assert.equal(meta.value, '1.2.840.10008.5.1.4.1.1.4');
});

test('auto window keeps fractional values for small modality ranges', async () => {
  const { extractPixelMeta, decodePixelFrame } = await import('../src/dicom/pixelRenderer.js');
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'small.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  const slope = doc.datasetNodes.find((n) => n.tag === '00281053');
  const intercept = doc.datasetNodes.find((n) => n.tag === '00281052');
  store.updateNodeValue(slope.id, '0.00001');
  if (intercept) store.updateNodeValue(intercept.id, '0');
  const decoded = await decodePixelFrame(extractPixelMeta(doc), 0);
  assert.equal(decoded.kind, 'scalar');
  const span = decoded.max - decoded.min;
  assert.ok(span > 0 && span < 1, `span ${span}`);
  assert.ok(Math.abs(decoded.autoWW - span) < 1e-9);
  assert.ok(Math.abs(decoded.autoWC - (decoded.min + span / 2)) < 1e-9);
});

// ---------------------------------------------------------------------------
// Audit fixes: state / anonymization / modals / file I/O
// ---------------------------------------------------------------------------

// Minimal HTML-to-element fake: enough of the DOM for ModalManager's anonymize/diff modals.
function createFakeModalRoot() {
  const toCamel = (name) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const makeEl = (tag, attrs) => {
    const classes = new Set(String(attrs.class || '').split(/\s+/).filter(Boolean));
    const listeners = new Map();
    const dataset = {};
    for (const [k, v] of Object.entries(attrs)) if (k.startsWith('data-')) dataset[toCamel(k.slice(5))] = v;
    return {
      tagName: tag.toUpperCase(),
      attrs,
      dataset,
      id: attrs.id || '',
      checked: 'checked' in attrs,
      disabled: 'disabled' in attrs,
      value: attrs.value ?? '',
      textContent: '',
      scrollTop: 0,
      classList: {
        contains: (c) => classes.has(c),
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, on) => ((on ?? !classes.has(c)) ? classes.add(c) : classes.delete(c)),
      },
      hasAttribute: (n) => n in attrs,
      setAttribute: (n, v) => { attrs[n] = v; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type) { for (const fn of listeners.get(type) || []) fn({ target: this }); },
      click() { this.dispatch('click'); },
      focus() {},
    };
  };
  const matches = (el, sel) => {
    if (sel.startsWith('#')) return el.attrs.id === sel.slice(1);
    if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
    const m = sel.match(/^\[([\w-]+)(?:="([^"]*)")?\]$/);
    if (!m) return false;
    return m[1] in el.attrs && (m[2] === undefined || el.attrs[m[1]] === m[2]);
  };
  let elements = [];
  let html = '';
  const rootClasses = new Set(['hidden']);
  const root = {
    get innerHTML() { return html; },
    set innerHTML(v) {
      html = v;
      elements = [];
      for (const [, tag, rawAttrs] of v.matchAll(/<([a-zA-Z]+)([^>]*)>/g)) {
        const attrs = {};
        for (const [, k, val] of rawAttrs.matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) attrs[k] = val ?? '';
        elements.push(makeEl(tag, attrs));
      }
    },
    classList: {
      contains: (c) => rootClasses.has(c),
      add: (c) => rootClasses.add(c),
      remove: (c) => rootClasses.delete(c),
    },
    addEventListener() {},
    querySelector: (sel) => elements.find((el) => matches(el, sel)) || null,
    querySelectorAll: (sel) => elements.filter((el) => matches(el, sel)),
  };
  return root;
}

function openModalManager(store, callbacks = {}) {
  const root = createFakeModalRoot();
  const modal = new ModalManager(root, store, callbacks);
  modal._showModal = () => root.classList.remove('hidden');
  modal.close = () => { root.classList.add('hidden'); };
  return { root, modal };
}

// Re-encode a dataset tag as Explicit UN on disk (opaque binary) and reopen it.
async function docWithExplicitUn(tags, name = 'un.dcm') {
  const base = await parseDicomBuffer(await generateSampleDicomBuffer(), name);
  for (const tag of tags) {
    const node = base.datasetNodes.find((n) => n.tag === tag);
    node.vr = 'UN';
    node.isBinary = true;
  }
  return parseDicomBuffer(await writeDicomDocument(base), name);
}

test('anonymization re-encodes Explicit UN standard PHI tags with their text dictionary VR', async () => {
  const doc = await docWithExplicitUn(['00100010', '00100030']);
  const pn = patientName(doc);
  const birth = doc.datasetNodes.find((n) => n.tag === '00100030');
  assert.equal(pn.vr, 'UN');
  assert.equal(pn.isBinary, true);
  const originalRaw = pn.rawBytes;

  const store = new AppStore();
  store.loadDocument(doc);
  const rules = [
    { tag: '00100010', action: 'replace', replacement: 'ANONYMOUS' },
    { tag: '00100030', action: 'empty', replacement: '' },
  ];
  const preview = store.previewAnonymization(rules, { markDeidentified: true, methodText: 'Basic' });
  assert.ok(preview.tagChanges >= 2, `preview counts UN PHI tags (${preview.tagChanges})`);
  assert.deepEqual(preview.unsafePhiTags, []);

  const result = store.applyAnonymization(rules, { markDeidentified: true, methodText: 'Basic' });
  assert.deepEqual(result, preview);
  assert.equal(pn.vr, 'PN');
  assert.equal(pn.isBinary, false);
  assert.equal(pn.value, 'ANONYMOUS');
  assert.equal(birth.vr, 'DA');
  assert.equal(birth.value, '');
  assert.equal(doc.datasetNodes.find((n) => n.tag === '00120062')?.value, 'YES');

  const reopened = await parseDicomBuffer(await writeDicomDocument(doc), 'un.dcm');
  const reopenedPn = patientName(reopened);
  assert.equal(reopenedPn.vr, 'PN');
  assert.equal(reopenedPn.value, 'ANONYMOUS');

  store.undo();
  assert.equal(pn.vr, 'UN');
  assert.equal(pn.isBinary, true);
  assert.equal(pn.rawBytes, originalRaw);
  assert.equal(pn.status, 'unchanged');
  const restored = await parseDicomBuffer(await writeDicomDocument(doc), 'un.dcm');
  assert.deepEqual(Array.from(patientName(restored).rawBytes), Array.from(originalRaw));
});

test('anonymization reports unhandled binary PHI tags and refuses PatientIdentityRemoved=YES', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'unsafe.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  const pn = patientName(doc);
  // A targeted PHI tag held as an opaque non-UN binary VR cannot be re-encoded safely.
  Object.assign(pn, { vr: 'OB', isBinary: true, value: '[Binary OB: 8 B]', originalValue: '[Binary OB: 8 B]' });
  const rules = [{ tag: '00100010', action: 'replace', replacement: 'ANONYMOUS' }];
  const opts = { markDeidentified: true, methodText: 'Basic' };

  const preview = store.previewAnonymization(rules, opts);
  assert.deepEqual(preview.unsafePhiTags, [pn.formattedTag]);
  assert.equal(preview.deidentifiedBlocked, true);

  const singleResult = store.applyAnonymization(rules, opts);
  assert.deepEqual(singleResult, preview);
  assert.equal(singleResult.deidentifiedBlocked, true);
  assert.equal(doc.datasetNodes.some((n) => n.tag === '00120062' && n.status !== 'deleted'), false);
  assert.equal(pn.value, '[Binary OB: 8 B]');

  const other = await parseDicomBuffer(await generateSampleDicomBuffer(), 'other.dcm');
  store.loadDocument(other, null, { append: true });
  const res = await store.applyAnonymizationAllFiles(rules, opts);
  assert.equal(res.unsafePhiFiles, 1);
  assert.deepEqual(res.unsafePhiTags, [pn.formattedTag]);
  assert.equal(other.datasetNodes.find((n) => n.tag === '00120062')?.value, 'YES');
});

test('all-files anonymization preview lazily parses files and reports the same failures as apply', async () => {
  const bytes = await generateSampleDicomBuffer();
  const store = new AppStore();
  await store.loadFileItems([
    { name: 'first.dcm', arrayBuffer: bytes },
    { name: 'second.dcm', arrayBuffer: bytes.slice(0) },
    { name: 'broken.dcm', arrayBuffer: new ArrayBuffer(0) },
  ]);
  assert.equal(store.files[1].doc, null);
  const rules = [{ tag: '00100010', replacement: 'ANON' }];
  const preview = await store.previewAnonymizationAllFiles(rules);
  assert.equal(preview.affectedFiles, 2);
  assert.deepEqual(preview.perFileErrors.map(({ fileName }) => fileName), ['broken.dcm']);
  assert.equal(store.files[1].session.undoStack.length, 0);
  assert.notEqual(patientName(store.files[1].doc).value, 'ANON');

  const applied = await store.applyAnonymizationAllFiles(rules);
  assert.deepEqual(applied, preview);
  assert.equal(patientName(store.files[1].doc).value, 'ANON');
  assert.equal(store.files[1].session.undoStack.length, 1);
});

test('anonymize modal shows unsafe PHI, starts with exact Basic options, and warns when Private tags are kept', async (tc) => {
  setLang('en');
  installFakeBrowser(tc);
  const doc = await docWithExplicitUn(['00100010']);
  const store = new AppStore();
  store.loadDocument(doc);
  const { root, modal } = openModalManager(store);
  modal.openAnonymize();

  const optionState = () => ({
    markDeid: root.querySelector('#anon-mark-deid').checked,
    strip: root.querySelector('#anon-strip-private').checked,
    regen: root.querySelector('#anon-regen-uid').checked,
    shift: root.querySelector('#anon-shift-dates').checked,
    days: root.querySelector('#anon-date-days').value,
    checks: root.querySelectorAll('[data-anon-check]').map((cb) => cb.checked),
  });
  const initial = optionState();
  assert.equal(initial.strip, true);
  assert.equal(initial.regen, true);
  root.querySelector('[data-anon-profile="basic"]').click();
  assert.deepEqual(optionState(), initial);

  // The UN-encoded PatientName shows its placeholder instead of "missing".
  assert.match(root.innerHTML, /\[Binary UN:/);
  assert.equal(root.querySelector('#anon-private-warn').classList.contains('hidden'), true);
  assert.equal(root.querySelector('#anon-unsafe-phi').classList.contains('hidden'), true);

  root.querySelector('[data-anon-profile="teaching"]').click();
  assert.equal(root.querySelector('#anon-strip-private').checked, false);
  assert.equal(root.querySelector('#anon-private-warn').classList.contains('hidden'), false);
  assert.equal(t('modalAnonPrivateKeptWarn').includes('PHI'), true);

  // An opaque OB PatientName is surfaced in the preview as unhandled.
  const pn = patientName(doc);
  Object.assign(pn, { vr: 'OB', value: '[Binary OB: 8 B]', originalValue: '[Binary OB: 8 B]' });
  modal.openAnonymize();
  const unsafe = root.querySelector('#anon-unsafe-phi');
  assert.equal(unsafe.classList.contains('hidden'), false);
  assert.match(root.querySelector('#anon-unsafe-phi-text').textContent, /\(0010,0010\)/);
});

test('deleted tag cannot be restored next to a same-tag node added with another VR (store and Diff modal)', async (tc) => {
  setLang('en');
  installFakeBrowser(tc);
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'dup.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  const pn = patientName(doc);
  store.toggleDeleteNode(pn.id);
  const { node: added } = store.addTag({ group: 0x0010, element: 0x0010, vr: 'LO', value: 'OTHER' });
  assert.notEqual(added, pn);
  const activeCount = () => doc.datasetNodes.filter((n) => n.tag === '00100010' && n.status !== 'deleted').length;
  assert.equal(activeCount(), 1);

  assert.deepEqual(store.revertNode(pn.id), { blocked: 'duplicate' });
  assert.deepEqual(store.toggleDeleteNode(pn.id), { blocked: 'duplicate' });
  assert.equal(pn.status, 'deleted');
  assert.equal(activeCount(), 1);

  const toasts = [];
  const { root, modal } = openModalManager(store, { onToast: (msg, type) => toasts.push([msg, type]) });
  modal.openDiff();
  const revertBtn = root.querySelector(`[data-diff-revert="${pn.id}"]`);
  assert.ok(revertBtn);
  assert.equal(revertBtn.disabled, true);
  revertBtn.click();
  assert.equal(pn.status, 'deleted');
  assert.equal(activeCount(), 1);
  assert.equal(toasts.length, 1);
  assert.match(toasts[0][0], /\(0010,0010\)/);

  // Once the replacement is gone the original deletion can be undone again.
  store.revertNode(added.id);
  assert.equal(store.revertNode(pn.id), undefined);
  assert.equal(pn.status, 'unchanged');
  assert.equal(activeCount(), 1);
});

test('(0002,0002) is read-only while synced from (0008,0016) and stays editable for DICOMDIR', async () => {
  setLang('en');
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'ro.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  const ct = store.getActiveEntry().session;
  const meta = doc.metaNodes.find((n) => n.tag === '00020002');
  const dicomDir = {
    hasPart10Header: true,
    metaNodes: [{ ...meta, value: DICOMDIR_SOP_CLASS, originalValue: DICOMDIR_SOP_CLASS }],
    datasetNodes: [],
  };
  const directory = new DicomDocumentSession(dicomDir);
  const dirMeta = dicomDir.metaNodes[0];
  assert.equal(getReadOnlyTagMessage(meta.tag, ct.doc), 'mediaStorageSopClassReadOnly');
  assert.equal(getReadOnlyTagMessage(dirMeta.tag, directory.doc), null);
  assert.equal(getReadOnlyTagMessage(meta.tag, null), null);
  assert.ok(t('mediaStorageSopClassReadOnly').includes('(0008,0016)'));
  assert.equal(canEditNodeValue(dirMeta, null, directory.doc), true);
  assert.equal(canEditNodeValue(meta, null, ct.doc), false);
  assert.equal(ct.updateNodeValue(meta.id, '1.2.3'), false);
  assert.equal(directory.updateNodeValue(dirMeta.id, '1.2.3'), true);
  ct.toggleDeleteNode(meta.id);
  assert.equal(meta.status, 'unchanged');

  // Without a dataset SOP Class UID the writer keeps (0002,0002), so it stays editable.
  const cls = doc.datasetNodes.find((n) => n.tag === '00080016');
  store.toggleDeleteNode(cls.id);
  assert.equal(isMediaStorageSopClassSynced(doc), false);
  assert.equal(getReadOnlyTagMessage('00020002', doc), null);
  store.undo();
  assert.equal(isMediaStorageSopClassSynced(doc), true);

  assert.equal(getReadOnlyTagMessage('00020002', dicomDir), null);
});

test('a session reports synced SOP UID rows and preserves the saved baseline through undo and redo', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'session.dcm');
  const session = new DicomDocumentSession(doc);
  const cls = doc.datasetNodes.find((node) => node.tag === '00080016');
  const mainUid = doc.datasetNodes.find((node) => node.tag === '00080018');
  const metaClass = doc.metaNodes.find((node) => node.tag === '00020002');
  const metaUid = doc.metaNodes.find((node) => node.tag === '00020003');
  const originalClass = metaClass.value;
  const initialRevision = session.revision;

  assert.equal(session.updateNodeValue(cls.id, '1.2.840.10008.5.1.4.1.1.4', { coalesce: true }), true);
  assert.deepEqual(new Set(session.lastAffectedIds), new Set([cls.id, metaClass.id]));
  assert.equal(metaClass.value, cls.value);
  assert.equal(session.markSaved(initialRevision), false);
  assert.equal(session.markSaved(session.revision), true);
  assert.equal(countDocChanges(doc), 0);

  session.undo();
  assert.equal(metaClass.value, originalClass);
  assert.equal(metaClass.status, 'modified');
  session.redo();
  assert.equal(metaClass.value, cls.value);
  assert.equal(countDocChanges(doc), 0);

  assert.equal(session.updateNodeValue(mainUid.id, '2.25.123456'), true);
  assert.deepEqual(new Set(session.lastAffectedIds), new Set([mainUid.id, metaUid.id]));
  assert.equal(metaUid.value, mainUid.value);
});

test('undoing an added dataset SOP Class UID restores the manually edited File Meta UID', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'class-without-dataset-uid.dcm');
  doc.datasetNodes = doc.datasetNodes.filter((node) => node.tag !== '00080016');
  const session = new DicomDocumentSession(doc);
  const meta = doc.metaNodes.find((node) => node.tag === '00020002');
  const manualValue = '1.2.3';
  const datasetValue = '1.2.4';
  assert.equal(session.updateNodeValue(meta.id, manualValue), true);
  session.addTag({ group: 0x0008, element: 0x0016, vr: 'UI', value: datasetValue });
  assert.equal(meta.value, datasetValue);
  session.undo();
  assert.equal(meta.value, manualValue);
  assert.equal(meta.status, 'modified');
  session.redo();
  assert.equal(meta.value, datasetValue);
});

test('the live tree patch updates the edited SOP Class row and the synced File Meta row', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'patched.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  const cls = doc.datasetNodes.find((node) => node.tag === '00080016');
  const meta = doc.metaNodes.find((node) => node.tag === '00020002');
  const ids = [cls.id, meta.id];
  const tree = Object.create(TreeView.prototype);
  tree.store = store;
  tree.visibleRows = [cls, meta].map((node) => ({ kind: 'tag', id: node.id, node, depth: 1 }));
  const elementsById = new Map(ids.map((id) => {
    const classList = { add() {}, remove() {}, toggle() {} };
    const val = { classList, querySelector: () => null };
    const cells = { '.col-name': {}, '.col-vm': {}, '.col-len': {}, '.col-val': val };
    return [id, { classList, querySelector: (selector) => cells[selector] }];
  }));
  tree._getRowElement = (id) => elementsById.get(id);

  const value = '1.2.840.10008.5.1.4.1.1.4';
  store.updateNodeValue(cls.id, value, { coalesce: true });
  assert.equal(tree.tryPatchEditedNode(store.lastEditedNodeId), true);
  for (const element of elementsById.values()) {
    assert.ok(element.querySelector('.col-val').innerHTML.includes(value));
  }
});

test('QA and workspace stats count active PHI sequences and exclude their deleted branches', async () => {
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'phi-sq.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  const baseline = runDicomQaCheck(doc).phiCount;
  const { node: sq } = store.addTag({ group: 0x0010, element: 0x1002, vr: 'SQ' });
  const { node: child } = store.addTag({
    group: 0x0010, element: 0x0010, vr: 'PN', value: 'PHI^EXAMPLE', targetList: sq.items[0].children,
  });
  const count = () => {
    const stats = store.getStatsAndDiff();
    assert.equal(stats.phiCount, runDicomQaCheck(doc).phiCount);
    assert.equal(stats.invalid, countDocInvalid(doc));
    return stats.phiCount;
  };
  assert.equal(count(), baseline + 2);
  const tree = Object.create(TreeView.prototype);
  assert.equal(tree._matchesFilterMode(sq, 'phi'), true);
  store.markSaved(doc, store.getDocumentRevision(doc));
  store.toggleDeleteNode(sq.id);
  assert.equal(child.status, 'unchanged');
  assert.equal(count(), baseline);
  assert.deepEqual(tree._filterTree([sq], [], 'phi'), []);
});

test('file removal keeps the surviving session, including state written while it was inactive', async () => {
  const buffer = await generateSampleDicomBuffer();
  const docs = await Promise.all(['a.dcm', 'b.dcm', 'c.dcm'].map((name) => parseDicomBuffer(buffer.slice(0), name)));
  const store = new AppStore();
  for (const doc of docs) store.loadDocument(doc, null, { append: true });
  const [a, b, c] = store.files;
  const name = patientName(b.doc);
  b.session.updateNodeValue(name.id, 'B^EDITED');
  b.session.selectedId = name.id;
  b.session.expandedIds = new Set(['__main__']);

  assert.deepEqual(await store.removeFile(c.id), { fallbackErrors: [] });
  assert.equal(store.getActiveEntry(), b);
  assert.equal(store.selectedId, name.id);
  assert.equal(store.expandedIds, b.session.expandedIds);
  assert.equal(store.undoStack, b.session.undoStack);
  assert.deepEqual(await store.removeFiles([a.id]), { fallbackErrors: [] });
  store.undo();
  assert.equal(name.status, 'unchanged');
  assert.equal(store.redoStack, b.session.redoStack);
  await store.removeFiles([b.id]);
  assert.equal(store.doc, null);
  assert.equal(store.canUndo(), false);
});

test('UID regeneration keeps standard/external reference OIDs such as CodingSchemeUID and MappingResourceUID', async () => {
  const { isPreservedUidNode } = await import('../src/state/store.js');
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'oid.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  const coding = store.addTag({ group: 0x0008, element: 0x010c, vr: 'UI', value: '2.16.840.1.113883.6.96' }).node;
  const mapping = store.addTag({ group: 0x0008, element: 0x0118, vr: 'UI', value: '2.16.840.1.113883.3.1937' }).node;
  const study = doc.datasetNodes.find((n) => n.tag === '0020000D');
  const studyBefore = study.value;
  store.applyAnonymization([], { regenerateUids: true });
  assert.equal(coding.value, '2.16.840.1.113883.6.96');
  assert.equal(mapping.value, '2.16.840.1.113883.3.1937');
  assert.notEqual(study.value, studyBefore);
  assert.equal(isPreservedUidNode({ tag: '00080117', keyword: 'ContextUID' }), true);
  assert.equal(isPreservedUidNode({ tag: '00081155', keyword: 'ReferencedSOPInstanceUID' }), false);
});

function installFakeBrowser(t, winProps = {}) {
  const downloads = [];
  const fakeWin = { isSecureContext: true, confirm: () => true, addEventListener() {}, ...winProps };
  const fakeDoc = {
    body: { appendChild() {} },
    addEventListener() {},
    createElement: () => {
      const a = { click() { downloads.push(a.download); }, remove() {} };
      return a;
    },
  };
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakeWin });
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: fakeDoc });
  t.mock.method(URL, 'createObjectURL', () => 'blob:test');
  t.mock.method(URL, 'revokeObjectURL', () => {});
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  t.after(() => {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
  });
  return { fakeWin, downloads };
}

function makeFileIo(store, toasts = []) {
  return createFileIoController({
    store,
    modals: { openFileError() {} },
    fileInput: { addEventListener() {} },
    dragOverlay: { classList: { add() {}, remove() {} } },
    showToast: (msg, type) => toasts.push([msg, type]),
  });
}

function fakeFileHandle(name, sink) {
  return {
    name,
    async createWritable() {
      return { async write(data) { sink.push(data); }, async close() {}, async abort() {} };
    },
  };
}

for (const [label, winProps] of [
  ['picker unsupported', {}],
  ['picker SecurityError', {
    showSaveFilePicker: async () => { throw Object.assign(new Error('blocked'), { name: 'SecurityError' }); },
  }],
]) {
  test(`Save As download fallback (${label}) keeps dirty state and detaches the original handle`, async (tc) => {
    setLang('en');
    const { downloads } = installFakeBrowser(tc, winProps);
    const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'orig.dcm');
    const store = new AppStore();
    const originalWrites = [];
    store.loadDocument(doc, fakeFileHandle('orig.dcm', originalWrites));
    store.updateNodeValue(patientName(doc).id, 'EDITED');
    const toasts = [];
    const fileIo = makeFileIo(store, toasts);

    await fileIo.saveDocumentAs();
    assert.deepEqual(downloads, ['orig_edited.dcm']);
    assert.equal(countDocChanges(doc), 1);
    assert.equal(store.canUndo(), true);
    assert.equal(store.fileHandle, null);
    assert.equal(store.getActiveEntry().fileHandle, null);
    assert.ok(toasts.some(([msg]) => msg === t('toastDownloadUnconfirmed')));

    // The next Save no longer targets the original file.
    await fileIo.saveDocumentDirect();
    assert.equal(originalWrites.length, 0);
    assert.equal(downloads.length, 2);
    assert.equal(countDocChanges(doc), 1);
  });
}

test('Save As picker offers .dcm (default) and .dicom extensions', async (t) => {
  const { SAVE_PICKER_TYPES } = await import('../src/io/fileIo.js');
  let pickerOpts = null;
  const written = [];
  installFakeBrowser(t, {
    showSaveFilePicker: async (opts) => { pickerOpts = opts; return fakeFileHandle('picked.dicom', written); },
  });
  const doc = await parseDicomBuffer(await generateSampleDicomBuffer(), 'ext.dcm');
  const store = new AppStore();
  store.loadDocument(doc);
  store.updateNodeValue(patientName(doc).id, 'EDITED');
  await makeFileIo(store).saveDocumentAs();
  assert.equal(pickerOpts.suggestedName, 'ext_edited.dcm');
  assert.deepEqual(pickerOpts.types, SAVE_PICKER_TYPES);
  assert.deepEqual(SAVE_PICKER_TYPES[0].accept['application/dicom'], ['.dcm', '.dicom']);
  assert.equal(written.length, 1);
  assert.equal(countDocChanges(doc), 0);
  assert.equal(store.getActiveEntry().name, 'picked.dicom');
});

async function storeWithOneBrokenFile() {
  const bytes = await generateSampleDicomBuffer();
  const store = new AppStore();
  const good = await parseDicomBuffer(bytes, 'good.dcm');
  store.loadDocument(good);
  const bad = await parseDicomBuffer(bytes, 'bad.dcm');
  store.loadDocument(bad, null, { append: true });
  // Non-ASCII text without SpecificCharacterSet makes this one file fail to serialize.
  bad.datasetNodes = bad.datasetNodes.filter((n) => n.tag !== '00080005');
  store.updateNodeValue(patientName(bad).id, '한글');
  const good2 = await parseDicomBuffer(bytes, 'good2.dcm');
  store.loadDocument(good2, null, { append: true });
  return store;
}

test('ZIP batch save keeps going past a failing file and reports successes and failures with reasons', async (t) => {
  setLang('en');
  const { downloads } = installFakeBrowser(t);
  const store = await storeWithOneBrokenFile();
  const toasts = [];
  const res = await makeFileIo(store, toasts).saveAllAsZip();
  assert.deepEqual(res.written, ['good.dcm', 'good2.dcm']);
  assert.equal(res.failures.length, 1);
  assert.equal(res.failures[0].name, 'bad.dcm');
  assert.ok(res.failures[0].reason.length > 0);
  assert.deepEqual(downloads, ['dicom_edited_batch.zip']);
  const failToast = toasts.find(([, type]) => type === 'error');
  assert.ok(failToast && failToast[0].includes('bad.dcm') && failToast[0].includes(res.failures[0].reason));
  assert.ok(toasts.some(([msg, type]) => type === 'ok' && msg.includes('2')));
});

test('folder batch save isolates per-file serialization and write failures', async (t) => {
  setLang('en');
  const written = new Map();
  const dirHandle = {
    name: 'out',
    async getDirectoryHandle() { return dirHandle; },
    async getFileHandle(name, opts = {}) {
      if (!opts.create) throw Object.assign(new Error('nf'), { name: 'NotFoundError' });
      return {
        name,
        async createWritable() {
          if (name === 'good2.dcm') throw new Error('Disk full');
          let buf = null;
          return { async write(d) { buf = d; }, async close() { written.set(name, buf); }, async abort() {} };
        },
      };
    },
  };
  installFakeBrowser(t, { showDirectoryPicker: async () => dirHandle });
  const store = await storeWithOneBrokenFile();
  const toasts = [];
  const res = await makeFileIo(store, toasts).saveAllToFolder();
  assert.deepEqual(res.written, ['good.dcm']);
  assert.deepEqual(res.failures.map((f) => f.name), ['bad.dcm', 'good2.dcm']);
  assert.equal(res.failures[1].reason, 'Disk full');
  assert.deepEqual([...written.keys()], ['good.dcm']);
  const failToast = toasts.find(([, type]) => type === 'error');
  assert.ok(failToast[0].includes('2') && failToast[0].includes('Disk full'));
  assert.ok(toasts.some(([msg, type]) => type === 'ok' && msg.includes('"out"')));
});

test('revealNode expands only the section and ancestors of a nested tag', async () => {
  const store = new AppStore();
  store.loadDocument(await parseDicomBuffer(await generateSampleDicomBuffer(), 'reveal.dcm'));
  const sq = store.doc.datasetNodes.find((n) => n.tag === '00081115');
  const item = sq.items[0];
  const leaf = item.children[0];
  store.collapseAll();
  assert.deepEqual([...store.expandedIds], ['__main__']);

  let treeEvents = 0;
  store.subscribe((type) => { if (type === 'tree') treeEvents++; });
  store.revealNode(leaf.id);
  assert.deepEqual([...store.expandedIds].sort(), ['__main__', item.id, sq.id].sort());
  assert.equal(treeEvents, 1);

  store.revealNode('missing-node');
  assert.equal(treeEvents, 1);
});

test('save lists each VR violation with its sequence path and only writes after "Save anyway"', async (t) => {
  const store = new AppStore();
  store.loadDocument(await parseDicomBuffer(await generateSampleDicomBuffer(), 'invalid.dcm'));
  const sq = store.doc.datasetNodes.find((n) => n.tag === '00081115');
  const nested = sq.items[0].children.find((n) => n.vr === 'UI');
  const birth = store.doc.datasetNodes.find((n) => n.tag === '00100030');
  store.updateNodeValue(birth.id, '19x0');
  store.updateNodeValue(nested.id, 'not a uid');

  const issues = listDocInvalid(store.doc);
  assert.deepEqual(issues.map((i) => [i.path, i.tag, i.value]), [
    ['(0008,1115)[1] › ', nested.formattedTag, 'not a uid'],
    ['', '(0010,0030)', '19x0'],
  ]);
  assert.ok(issues.every((i) => i.messages.length > 0));

  const asked = [];
  let answer = false;
  let pickerCalls = 0;
  const fakeWin = {
    isSecureContext: true,
    confirm: () => { throw new Error('the count-only confirm must not be used'); },
    showSaveFilePicker: async () => { pickerCalls++; const err = new Error('cancel'); err.name = 'AbortError'; throw err; },
    addEventListener() {},
  };
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakeWin });
  t.after(() => {
    if (prevWin) Object.defineProperty(globalThis, 'window', prevWin);
    else delete globalThis.window;
  });
  const fileIo = createFileIoController({
    store,
    modals: { openFileError() {}, confirmInvalidSave: async (groups) => { asked.push(groups); return answer; } },
    fileInput: { addEventListener() {} },
    dragOverlay: { classList: { add() {}, remove() {} } },
    showToast() {},
  });

  await fileIo.saveDocumentAs();
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].map((g) => [g.fileName, g.active, g.issues.length]), [['invalid.dcm', true, 2]]);
  assert.equal(pickerCalls, 0);

  answer = true;
  await fileIo.saveDocumentAs();
  assert.equal(pickerCalls, 1);
});
