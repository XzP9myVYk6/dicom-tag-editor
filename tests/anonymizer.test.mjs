import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ANONYMIZE_PROFILES,
  DEIDENTIFIED_META_TAGS,
  applyAnonymizationToSessions,
  inspectAnonymizationTargets,
  planAnonymizationForDocument,
  previewAnonymization,
} from '../src/dicom/anonymizer.js';
import { lookupTag } from '../src/dicom/dictionary.js';
import { parseDicomBuffer } from '../src/dicom/parser.js';
import { generateSampleDicomBuffer } from '../src/dicom/sampleGenerator.js';
import { writeDicomDocument } from '../src/dicom/writer.js';

function attribute(tag, vr, value, extra = {}) {
  return {
    tag, vr, value,
    group: parseInt(tag.slice(0, 4), 16),
    element: parseInt(tag.slice(4), 16),
    originalValue: value,
    status: 'unchanged',
    ...extra,
  };
}

function document(fileName, ...datasetNodes) {
  return { fileName, datasetNodes, metaNodes: [], hasPart10Header: false };
}

function session(doc) {
  return {
    doc,
    undoStack: [],
    executeCommand(command) {
      command.redo();
      this.undoStack.push(command);
    },
  };
}

const nameRule = { tag: '00100010', replacement: 'ANON' };

test('inspect finds live nested, sequence and binary targets and ignores deleted subtrees', () => {
  const name = attribute('0040A123', 'UN', '[Binary UN: 8 B]', { isBinary: true });
  const deletedItem = attribute('00100020', 'LO', 'hidden');
  const deleted = attribute('0040A078', 'SQ', '', {
    status: 'deleted', isSequence: true, items: [{ children: [deletedItem] }],
  });
  const live = attribute('0040A730', 'SQ', '', {
    isSequence: true, items: [{ children: [name] }],
  });
  const targets = inspectAnonymizationTargets(document('nested.dcm', deleted, live));
  assert.equal(targets.get(live.tag).isSequence, true);
  assert.equal(targets.get(name.tag).value, name.value);
  assert.equal(targets.get(name.tag).status, 'unchanged');
  assert.equal(targets.get(name.tag).isBinary, true);
  assert.equal(targets.has(deleted.tag), false);
  assert.equal(targets.has(deletedItem.tag), false);
});

test('a profile supplies default rules and options and explicit overrides are respected', () => {
  const name = attribute('00100010', 'PN', 'Patient');
  const desc = attribute('00081030', 'LO', 'Study description');
  const privateTag = attribute('00091001', 'LO', 'Private', { isPrivate: true });
  const date = attribute('00080020', 'DA', '20240101');
  const study = document('profiles.dcm', name, desc, privateTag, date);
  const target = session(study);
  const opts = { profile: 'hipaa', stripPrivate: false, dateShiftDays: 1 };
  const basic = previewAnonymization(study, undefined, { profile: 'basic' });
  assert.equal(basic.privateDeletes, 1);
  assert.equal(basic.dateShifts, 0);
  assert.equal(name.value, 'Patient');
  assert.equal(desc.value, 'Study description');

  const preview = previewAnonymization(study, undefined, opts);
  assert.deepEqual(applyAnonymizationToSessions(target, undefined, opts), preview);
  assert.equal(preview.affectedFiles, 1);
  assert.equal(target.undoStack.length, 1);
  assert.equal(name.value, 'ANONYMOUS');
  assert.equal(desc.value, '');
  assert.equal(privateTag.status, 'unchanged');
  assert.equal(date.value, '20240102');
  assert.equal(study.datasetNodes.find((node) => node.tag === '00120063').value, ANONYMIZE_PROFILES.hipaa.methodText);

  target.undoStack.pop().undo();
  assert.equal(name.value, 'Patient');
  assert.equal(desc.value, 'Study description');
  assert.equal(date.value, '20240101');
  assert.equal(study.datasetNodes.some((node) => node.tag === '00120062'), false);
});

test('a plan is read-only until its command re-encodes UN text and Undo restores the bytes', async () => {
  const bytes = await generateSampleDicomBuffer();
  const original = await parseDicomBuffer(bytes, 'original.dcm');
  const originalName = original.datasetNodes.find((node) => node.tag === nameRule.tag);
  Object.assign(originalName, { vr: 'UN', isBinary: true });
  const doc = await parseDicomBuffer(await writeDicomDocument(original), 'explicit-un.dcm');
  const name = doc.datasetNodes.find((node) => node.tag === nameRule.tag);
  const rawBytes = name.rawBytes;
  const { command, ...summary } = planAnonymizationForDocument(doc, [nameRule]);
  assert.deepEqual(summary, previewAnonymization(doc, [nameRule]));
  assert.equal(name.vr, 'UN');
  assert.equal(name.rawBytes, rawBytes);

  command.redo();
  assert.equal(name.vr, 'PN');
  assert.equal(name.isBinary, false);
  assert.equal(name.rawBytes, null);
  const reopened = await parseDicomBuffer(await writeDicomDocument(doc), 'reopened.dcm');
  const reopenedName = reopened.datasetNodes.find((node) => node.tag === nameRule.tag);
  assert.equal(reopenedName.vr, 'PN');
  assert.equal(reopenedName.value, 'ANON');

  command.undo();
  assert.equal(name.vr, 'UN');
  assert.equal(name.isBinary, true);
  assert.equal(name.rawBytes, rawBytes);
  assert.equal(name.status, 'unchanged');
});

test('batch preview and apply share UID mapping across files and report every date skip', () => {
  const external = '2.25.7';
  const sop = attribute('00080018', 'UI', external);
  const ref = attribute('00081155', 'UI', external + '\\1.2.840.10008.1.2.1');
  const sopClass = attribute('00080016', 'UI', '2.25.8', { keyword: 'SOPClassUID' });
  const invalidDate = attribute('00080020', 'DA', '20240230');
  const validDate = attribute('00080021', 'DA', '20240229');
  const first = session(document('sop.dcm', sop, sopClass, invalidDate));
  const second = session(document('ref.dcm', ref, validDate));
  const opts = { regenerateUids: true, shiftDates: true, dateShiftDays: 1 };

  const preview = previewAnonymization([first.doc, second.doc], [], opts);
  assert.equal(preview.changeCount, 3);
  assert.equal(preview.affectedFiles, 2);
  assert.equal(preview.uidChanges, 2);
  assert.equal(preview.dateShifts, 1);
  assert.equal(preview.dateSkips, 1);
  assert.equal(sop.value, external);
  assert.equal(first.undoStack.length, 0);

  const uidMap = new Map([[external, '2.25.99']]);
  const plan = planAnonymizationForDocument(first.doc, [], opts, uidMap);
  plan.command.redo();
  assert.equal(sop.value, '2.25.99');
  plan.command.undo();

  assert.deepEqual(applyAnonymizationToSessions([first, second], [], opts), preview);
  assert.notEqual(sop.value, external);
  assert.equal(ref.value.split('\\')[0], sop.value);
  assert.equal(ref.value.split('\\')[1], '1.2.840.10008.1.2.1');
  assert.equal(sopClass.value, '2.25.8');
  assert.equal(validDate.value, '20240301');
  assert.equal(invalidDate.value, '20240230');
  assert.deepEqual([first.undoStack.length, second.undoStack.length], [1, 1]);
});

test('unsafe binary PHI blocks marking its file while safe changes and other files proceed', () => {
  const opaqueName = attribute('00100010', 'OB', '[Binary OB: 8 B]', { isBinary: true });
  const safeName = attribute('00100010', 'PN', 'Patient');
  const patientId = attribute('00100020', 'LO', 'ID');
  const unsafe = session(document('unsafe.dcm', opaqueName, patientId));
  const safe = session(document('safe.dcm', safeName));
  const broken = { fileName: 'missing.dcm', doc: null };
  const rules = [nameRule, { tag: patientId.tag, action: 'empty' }];
  const opts = { markDeidentified: true };

  const preview = previewAnonymization([unsafe.doc, safe.doc], rules, opts);
  const { perFileErrors, ...result } = applyAnonymizationToSessions([unsafe, broken, safe], rules, opts);
  const { perFileErrors: previewErrors, ...predicted } = preview;
  assert.deepEqual(result, predicted);
  assert.deepEqual(previewErrors, []);
  assert.equal(perFileErrors.length, 1);
  assert.equal(perFileErrors[0].fileName, 'missing.dcm');
  assert.equal(result.unsafePhiFiles, 1);
  assert.deepEqual(result.unsafePhiTags, [opaqueName.tag]);
  assert.equal(result.deidentifiedBlocked, true);
  assert.equal(opaqueName.value, '[Binary OB: 8 B]');
  assert.equal(patientId.value, '');
  assert.equal(unsafe.doc.datasetNodes.some((node) => node.tag === '00120062'), false);
  assert.equal(safeName.value, 'ANON');
  assert.equal(safe.doc.datasetNodes.find((node) => node.tag === '00120062').value, 'YES');
});

test('the planner and Part 10 writer remove exactly the shared File Meta targets', async () => {
  const bytes = await generateSampleDicomBuffer();
  const sample = await parseDicomBuffer(bytes, 'meta.dcm');
  for (const tag of DEIDENTIFIED_META_TAGS) {
    if (sample.metaNodes.some((node) => node.tag === tag)) continue;
    const node = attribute(tag, undefined, '', { isMeta: true, status: 'added' });
    node.vr = lookupTag(node.group, node.element).vr;
    if (node.vr === 'OB') Object.assign(node, { isBinary: true, rawBytes: new Uint8Array([1, 2]) });
    sample.metaNodes.push(node);
  }
  sample.preamble[0] = 42;
  const original = await parseDicomBuffer(await writeDicomDocument(sample), 'meta.dcm');
  const initialTags = original.metaNodes.map((node) => node.tag);
  for (const tag of DEIDENTIFIED_META_TAGS) assert.ok(initialTags.includes(tag));
  const target = session(original);
  const result = applyAnonymizationToSessions(target, [], { markDeidentified: true });
  assert.deepEqual(original.metaNodes.filter((node) => node.status === 'deleted').map((node) => node.tag),
    initialTags.filter((tag) => DEIDENTIFIED_META_TAGS.has(tag)));
  assert.equal(result.affectedFiles, 1);

  // Serialize a document with only the export flag set so the writer must filter the tags itself.
  const flagged = await parseDicomBuffer(await writeDicomDocument(sample), 'flagged.dcm');
  flagged.deidentified = true;
  const saved = await writeDicomDocument(flagged);
  const reopened = await parseDicomBuffer(saved, 'saved.dcm');
  assert.deepEqual(reopened.metaNodes.map((node) => node.tag), initialTags.filter((tag) => !DEIDENTIFIED_META_TAGS.has(tag)));
  assert.equal(saved[0], 0);
  assert.equal(original.preamble[0], 42);
});
