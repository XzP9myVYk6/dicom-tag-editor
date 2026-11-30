import assert from 'node:assert/strict';
import test from 'node:test';
import {
  filterDocumentTree,
  isFiltering,
  matchesFilterMode,
  matchesTagQuery,
  projectVisibleRows,
  tokenizeQuery,
} from '../src/dicom/tagQuery.js';

let nextId = 0;
const fmt = (tag) => `(${tag.slice(0, 4)},${tag.slice(4)})`;

function el(tag, { keyword = 'Kw', name = keyword, vr = 'LO', value = '', status = 'unchanged', ...rest } = {}) {
  return {
    id: `n${++nextId}`, tag, formattedTag: fmt(tag), keyword, name, vr, value, status,
    isSequence: false, isBinary: false, isPrivate: false, isMeta: tag.startsWith('0002'), ...rest,
  };
}

function seq(tag, itemsChildren, opts = {}) {
  const items = itemsChildren.map((children) => ({ id: `i${++nextId}`, children }));
  return el(tag, { vr: 'SQ', ...opts, isSequence: true, items });
}

/**
 * meta:  (0002,0010) TransferSyntaxUID
 * main:  (0008,0060) Modality=MR
 *        (0010,0010) PatientName=DOE^JANE
 *        (0008,1115) ReferencedSeriesSequence
 *            item0: (0020,0013) InstanceNumber=42
 *                   (0008,1140) ReferencedImageSequence
 *                       item0: (0008,1150) ReferencedSOPClassUID=9.9.9 [modified]
 *            item1: (0008,0060) Modality=CT
 *        (0010,1002) OtherPatientIDsSequence
 *            item0: (0010,0020) PatientID=PID-7
 *        (0009,0010) private creator
 */
function makeDoc() {
  const ts = el('00020010', { keyword: 'TransferSyntaxUID', vr: 'UI', value: '1.2.840.10008.1.2.1' });
  const modality = el('00080060', { keyword: 'Modality', vr: 'CS', value: 'MR' });
  const patientName = el('00100010', { keyword: 'PatientName', name: "Patient's Name", vr: 'PN', value: 'DOE^JANE' });
  const refSop = el('00081150', { keyword: 'ReferencedSOPClassUID', vr: 'UI', value: '9.9.9', status: 'modified' });
  const refImage = seq('00081140', [[refSop]], { keyword: 'ReferencedImageSequence' });
  const seriesUid = el('00200013', { keyword: 'InstanceNumber', vr: 'IS', value: '42' });
  const innerModality = el('00080060', { keyword: 'Modality', vr: 'CS', value: 'CT' });
  const refSeries = seq('00081115', [[seriesUid, refImage], [innerModality]], { keyword: 'ReferencedSeriesSequence' });
  const patientId = el('00100020', { keyword: 'PatientID', vr: 'LO', value: 'PID-7' });
  const otherIds = seq('00101002', [[patientId]], { keyword: 'OtherPatientIDsSequence' });
  const priv = el('00090010', { keyword: 'PrivateCreator', vr: 'LO', value: 'ACME', isPrivate: true });
  const doc = {
    hasPart10Header: true,
    metaNodes: [ts],
    datasetNodes: [modality, patientName, refSeries, otherIds, priv],
  };
  return { doc, ts, modality, patientName, refSop, refImage, seriesUid, innerModality, refSeries, patientId, otherIds, priv };
}

const shape = (rows) => rows.map((r) => `${r.depth}:${r.kind}:${r.kind === 'tag' ? r.node.keyword : r.kind === 'item' ? r.itemIndex : r.sectionType}`);
const ids = (entries) => entries.map((e) => e.node.id);

test('tokenizeQuery lowercases and splits on whitespace', () => {
  assert.deepEqual(tokenizeQuery('  Patient   NAME\t(0010,0010) '), ['patient', 'name', '(0010,0010)']);
  assert.deepEqual(tokenizeQuery(''), []);
  assert.deepEqual(tokenizeQuery(null), []);
  assert.equal(isFiltering({ tokens: [], mode: 'all' }), false);
  assert.equal(isFiltering({ tokens: ['x'], mode: 'all' }), true);
  assert.equal(isFiltering({ tokens: [], mode: 'phi' }), true);
});

test('matchesTagQuery: tag hex, (gggg,eeee), keyword, name, value, VR, case-insensitive, all tokens required', () => {
  const { patientName, refSeries, priv } = makeDoc();
  for (const q of ['00100010', '0010', '(0010,0010)', '0010,0010', 'patientname', 'PATIENT', "patient's", 'doe^jane', 'pn', 'patient doe']) {
    assert.equal(matchesTagQuery(patientName, tokenizeQuery(q)), true, q);
  }
  for (const q of ['patient smith', '(0010,0020)', 'xyz']) {
    assert.equal(matchesTagQuery(patientName, tokenizeQuery(q)), false, q);
  }
  // Raw string queries are tokenized; empty query matches everything.
  assert.equal(matchesTagQuery(patientName, 'Jane doe'), true);
  assert.equal(matchesTagQuery(patientName, ''), true);
  // Sequence "values" are not searchable text; private nodes match like any other.
  assert.equal(matchesTagQuery({ ...refSeries, value: '2 item(s)' }, 'item(s)'), false);
  assert.equal(matchesTagQuery(refSeries, 'sq referencedseries'), true);
  assert.equal(matchesTagQuery(priv, 'acme 0009'), true);
  // Binary values are excluded from the haystack.
  assert.equal(matchesTagQuery(el('7FE00010', { vr: 'OW', value: 'secret', isBinary: true }), 'secret'), false);
});

test('matchesTagQuery accepts Compare-flattened entries (formatted tag + path)', () => {
  const entry = {
    tag: '(0008,1155)', path: '(0008,1115)[#0] › (0008,1140)[#0] › (0008,1155)',
    keyword: 'ReferencedSOPInstanceUID', name: 'Referenced SOP Instance UID', vr: 'UI', value: '9.9.9', isBinary: false,
  };
  assert.equal(matchesTagQuery(entry, '00081155'), true);
  assert.equal(matchesTagQuery(entry, '(0008,1140)'), true, 'ancestor tag in path');
  assert.equal(matchesTagQuery(entry, 'sop 9.9.9'), true);
  assert.equal(matchesTagQuery(null, 'x'), false);
});

test('matchesFilterMode covers each mode', () => {
  const { patientName, modality, refSop, refSeries, priv, ts } = makeDoc();
  assert.equal(matchesFilterMode(refSop, 'modified'), true);
  assert.equal(matchesFilterMode(modality, 'modified'), false);
  assert.equal(matchesFilterMode(patientName, 'phi'), true);
  assert.equal(matchesFilterMode({ ...patientName, value: '  ' }, 'phi'), false, 'empty PHI is not active');
  assert.equal(matchesFilterMode(refSeries, 'sequence'), true);
  assert.equal(matchesFilterMode(priv, 'private'), true);
  assert.equal(matchesFilterMode(ts, 'meta'), true);
  assert.equal(matchesFilterMode({ ...modality, validation: { valid: false } }, 'invalid'), true);
  assert.equal(matchesFilterMode({ ...modality, status: 'deleted', validation: { valid: false } }, 'invalid'), false);
});

test('filterDocumentTree keeps ancestor SQ/item paths for nested matches and force-expands them', () => {
  const { doc, refSeries, refImage, refSop } = makeDoc();
  const entries = filterDocumentTree(doc.datasetNodes, { tokens: tokenizeQuery('9.9.9') });
  assert.deepEqual(ids(entries), [refSeries.id]);
  const [top] = entries;
  assert.equal(top.forceExpand, true);
  assert.deepEqual(top.filteredItems.map((f) => f.index), [0], 'only the item with a hit survives');
  const inner = top.filteredItems[0].children;
  assert.deepEqual(ids(inner), [refImage.id]);
  assert.deepEqual(ids(inner[0].filteredItems[0].children), [refSop.id]);
});

test('filterDocumentTree modified-only keeps just changed leaves and their ancestors', () => {
  const { doc, refSeries, refSop } = makeDoc();
  const entries = filterDocumentTree(doc.datasetNodes, { mode: 'modified' });
  assert.deepEqual(ids(entries), [refSeries.id]);
  const leaf = entries[0].filteredItems[0].children[0].filteredItems[0].children;
  assert.deepEqual(ids(leaf), [refSop.id]);
});

test('filterDocumentTree PHI-only includes PHI sequences and drops deleted subtrees', () => {
  const { doc, patientName, otherIds, patientId } = makeDoc();
  let entries = filterDocumentTree(doc.datasetNodes, { mode: 'phi' });
  assert.deepEqual(ids(entries), [patientName.id, otherIds.id]);
  assert.deepEqual(ids(entries[1].filteredItems[0].children), [patientId.id]);

  otherIds.status = 'deleted';
  entries = filterDocumentTree(doc.datasetNodes, { mode: 'phi' });
  assert.deepEqual(ids(entries), [patientName.id], 'deleted PHI sequence and its active children are gone');

  otherIds.status = 'unchanged';
  patientId.status = 'deleted';
  entries = filterDocumentTree(doc.datasetNodes, { mode: 'phi' });
  assert.deepEqual(ids(entries), [patientName.id, otherIds.id], 'the PHI SQ itself still matches');
  assert.deepEqual(entries[1].filteredItems, [], 'deleted child is not listed');
});

test('filterDocumentTree with no filter keeps every item of a sequence, even empty ones', () => {
  const empty = seq('00081115', [[]], { keyword: 'Empty' });
  const [entry] = filterDocumentTree([empty]);
  assert.equal(entry.filteredItems.length, 1);
  assert.equal(entry.forceExpand, false);
  assert.deepEqual(filterDocumentTree([empty], { tokens: ['empty'] })[0].filteredItems, [], 'search drops empty items');
});

test('projectVisibleRows: collapsed by default, expandedIds opens sections/sequences/items in order', () => {
  const { doc, refSeries } = makeDoc();
  assert.deepEqual(projectVisibleRows(null), []);
  assert.deepEqual(shape(projectVisibleRows(doc)), ['0:section:meta', '0:section:main']);

  const item0 = refSeries.items[0].id;
  const rows = projectVisibleRows(doc, {
    expandedIds: new Set(['__main__', refSeries.id, item0]),
    sectionLabels: { main: 'Main Dataset' },
  });
  assert.deepEqual(shape(rows), [
    '0:section:meta',
    '0:section:main',
    '1:tag:Modality',
    '1:tag:PatientName',
    '1:tag:ReferencedSeriesSequence',
    '2:item:0',
    '3:tag:InstanceNumber',
    '3:tag:ReferencedImageSequence',
    '2:item:1',
    '1:tag:OtherPatientIDsSequence',
    '1:tag:PrivateCreator',
  ]);
  const main = rows.find((r) => r.id === '__main__');
  assert.equal(main.label, 'Main Dataset');
  assert.equal(main.count, 5);
  assert.equal(rows.find((r) => r.id === '__meta__').label, 'meta', 'falls back to section type');
  const itemRow = rows.find((r) => r.id === item0);
  assert.equal(itemRow.parentId, refSeries.id);
  assert.equal(itemRow.parentSeq, refSeries);
  assert.equal(itemRow.childCount, 2);
  assert.equal(rows.find((r) => r.kind === 'tag' && r.node.keyword === 'InstanceNumber').parentId, item0);
  assert.equal(rows.find((r) => r.kind === 'tag' && r.node.keyword === 'ReferencedImageSequence').isExpanded, false);
});

test('projectVisibleRows auto-expands filter hits and honors filterExpansion overrides', () => {
  const { doc, refSeries, refImage } = makeDoc();
  const expected = [
    '0:section:main',
    '1:tag:ReferencedSeriesSequence',
    '2:item:0',
    '3:tag:ReferencedImageSequence',
    '4:item:0',
    '5:tag:ReferencedSOPClassUID',
  ];
  assert.deepEqual(shape(projectVisibleRows(doc, { query: '(0008,1150)' })), expected, 'meta hidden: no hit, query active');

  // expandedIds is ignored for nodes with an explicit filterExpansion entry while filtering.
  const collapsed = projectVisibleRows(doc, {
    query: '(0008,1150)',
    expandedIds: new Set([refImage.id]),
    filterExpansion: new Map([[refImage.id, false]]),
  });
  assert.deepEqual(shape(collapsed), expected.slice(0, 4));
  assert.equal(collapsed[3].hasChildren, true);
  assert.equal(collapsed[3].isExpanded, false);

  const sectionClosed = projectVisibleRows(doc, { query: '(0008,1150)', filterExpansion: new Map([['__main__', false]]) });
  assert.deepEqual(shape(sectionClosed), ['0:section:main']);

  // filterExpansion is ignored when not filtering.
  const plain = projectVisibleRows(doc, { filterExpansion: new Map([['__main__', true], [refSeries.id, true]]) });
  assert.deepEqual(shape(plain), ['0:section:meta', '0:section:main']);
});

test('projectVisibleRows section visibility per mode', () => {
  const { doc } = makeDoc();
  assert.deepEqual(shape(projectVisibleRows(doc, { mode: 'meta' })), ['0:section:meta', '1:tag:TransferSyntaxUID']);
  assert.deepEqual(shape(projectVisibleRows(doc, { query: 'nothing-matches' })), []);
  assert.deepEqual(shape(projectVisibleRows(doc, { mode: 'private' })), ['0:section:main', '1:tag:PrivateCreator']);
  // Without a Part 10 header there is no meta section.
  assert.deepEqual(shape(projectVisibleRows({ ...doc, hasPart10Header: false })), ['0:section:main']);
  // PHI mode auto-expands PHI sequences down to their PHI children.
  assert.deepEqual(shape(projectVisibleRows(doc, { mode: 'phi' })), [
    '0:section:main',
    '1:tag:PatientName',
    '1:tag:OtherPatientIDsSequence',
    '2:item:0',
    '3:tag:PatientID',
  ]);
});
