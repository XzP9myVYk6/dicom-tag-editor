import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync, gzipSync, inflateRawSync } from 'node:zlib';
import { decodeDicomText, encodeDicomString } from '../src/dicom/charset.js';
import { formatDicomJson } from '../src/dicom/dcmdump.js';
import { decodeJpegLossless } from '../src/dicom/jpegLossless.js';
import { parseDicomBuffer } from '../src/dicom/parser.js';
import { ANONYMIZE_PRESET_TAGS, ANONYMIZE_PROFILES, getPhiTagInfo, isPhiNode, shiftDicomDateValue } from '../src/dicom/phiSpec.js';
import { decodePixelFrame, extractPixelMeta, renderFrameToCanvas } from '../src/dicom/pixelRenderer.js';
import { runDicomQaCheck } from '../src/dicom/qaChecker.js';
import { generateSampleDicomBuffer } from '../src/dicom/sampleGenerator.js';
import { extractSrDocument, formatSrMarkdown } from '../src/dicom/srParser.js';
import { isWellKnownDicomUid } from '../src/dicom/uid.js';
import { validateVrValue, VR_32BIT_LENGTH } from '../src/dicom/vrSpec.js';
import { encodeBinaryNumeric, encodeNodePreviewBytes, writeDicomDocument, writeDicomDocumentWithLayout } from '../src/dicom/writer.js';
import { PixelPanel } from '../src/ui/pixelPanel.js';
import { buildZipArchive } from '../src/utils/zipWriter.js';

globalThis.localStorage = { getItem: () => null, setItem() {} };

const EXPLICIT_LE = '1.2.840.10008.1.2.1';
const EXPLICIT_BE = '1.2.840.10008.1.2.2';
const IMPLICIT_LE = '1.2.840.10008.1.2';
const DEFLATED = '1.2.840.10008.1.2.1.99';
const CT = '1.2.840.10008.5.1.4.1.1.2';
const DIR = '1.2.840.10008.1.3.10';
const hex = (value) => Buffer.from(value.replaceAll(' ', ''), 'hex');
const join = (...chunks) => Buffer.concat(chunks.flat());
const parse = (bytes, options) => parseDicomBuffer(Uint8Array.from(bytes).buffer, 'test.dcm', options);
const find = (nodes, tag) => nodes.find((node) => node.tag === tag);

function numberBytes(...values) {
  const bytes = Buffer.alloc(values.length * 2);
  values.forEach((value, i) => bytes.writeUInt16LE(value & 0xffff, i * 2));
  return bytes;
}

function ul(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
}

function element(tag, vr, value = Buffer.alloc(0), { littleEndian = true, implicit = false, length, longVr = false } = {}) {
  let bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  if (typeof value === 'string' && bytes.length % 2) bytes = join(bytes, Buffer.from([vr === 'UI' ? 0 : 32]));
  const wide = !implicit && (longVr || VR_32BIT_LENGTH.has(vr));
  const header = Buffer.alloc(wide ? 12 : 8);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  view.setUint16(0, parseInt(tag.slice(0, 4), 16), littleEndian);
  view.setUint16(2, parseInt(tag.slice(4), 16), littleEndian);
  if (!implicit) header.write(vr, 4, 2, 'ascii');
  if (wide || implicit) view.setUint32(wide ? 8 : 4, length ?? bytes.length, littleEndian);
  else view.setUint16(6, length ?? bytes.length, littleEndian);
  return join(header, bytes);
}

function item(bytes, length) {
  return element('FFFEE000', 'na', bytes, { implicit: true, length });
}

const sequenceEnd = hex('fe ff dd e0 00 00 00 00');
const itemEnd = hex('fe ff 0d e0 00 00 00 00');

function part10(dataset, { syntax = EXPLICIT_LE, sopClass = CT, preamble = Buffer.alloc(128), extraMeta = [] } = {}) {
  const meta = join(
    element('00020001', 'OB', hex('00 01')),
    element('00020002', 'UI', sopClass),
    element('00020003', 'UI', '2.25.1'),
    element('00020010', 'UI', syntax),
    element('00020012', 'UI', '2.25.2'),
    extraMeta
  );
  return join(preamble, Buffer.from('DICM'), element('00020000', 'UL', ul(meta.length)), meta, dataset);
}

function valueNode(tag, value, vr = 'US') {
  return { tag, value: String(value), vr, status: 'unchanged' };
}

function sequenceNode(tag, ...items) {
  return { tag, vr: 'SQ', isSequence: true, status: 'unchanged', items: items.map((children) => ({ children })) };
}

function frameMeta(overrides) {
  return { rows: 1, cols: 2, bitsAllocated: 8, bitsStored: 8, highBit: 7, samplesPerPixel: 1,
    photometric: 'MONOCHROME2', littleEndian: true, pixelRepresentation: 0, ...overrides };
}

function canvasMock() {
  let image;
  return {
    get pixels() { return [...image.data]; },
    getContext: () => ({
      createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
      putImageData: (value) => { image = value; },
    }),
  };
}

test('partial PHI profiles identify nested sequences and select direct identifiers for removal', () => {
  for (const tag of ['00101002', '00420011', '00102155', '04000561', 'FFFAFFFA']) {
    assert.ok(getPhiTagInfo(tag));
    assert.equal(ANONYMIZE_PRESET_TAGS.find((entry) => entry.tag === tag)?.action, 'remove');
  }
  const sequence = sequenceNode('00101002', [valueNode('00100020', 'identifying', 'LO')]);
  assert.equal(isPhiNode(sequence), true);
  assert.equal(isPhiNode({ ...sequence, status: 'deleted' }), false);
  const qa = runDicomQaCheck({ datasetNodes: [sequence] });
  assert.equal(qa.phiCount, 2);
  for (const { methodText } of Object.values(ANONYMIZE_PROFILES)) {
    assert.ok(methodText.includes('partial'));
    assert.ok(methodText.length <= 64);
    assert.equal(validateVrValue('LO', methodText).valid, true);
    assert.doesNotMatch(methodText, /Safe Harbor|Basic Application Level Confidentiality Profile/);
  }
  assert.equal(ANONYMIZE_PROFILES.basic.stripPrivate, true);
  assert.equal(ANONYMIZE_PROFILES.basic.regenerateUids, true);
  assert.equal(isWellKnownDicomUid(EXPLICIT_LE), true);
  assert.equal(isWellKnownDicomUid('1.2.840.100080.1'), false);
  assert.equal(isWellKnownDicomUid('2.25.1'), false);
});

test('de-identified Part 10 export clears the preamble and exactly the contracted File Meta tags', async () => {
  const strip = [
    element('00020016', 'AE', 'SOURCE'), element('00020017', 'AE', 'SENDER'), element('00020018', 'AE', 'RECEIVER'),
    element('00020026', 'UR', 'dicom://device'), element('00020027', 'UR', 'dicom://sender'),
    element('00020028', 'UR', 'dicom://receiver'), element('00020100', 'UI', '2.25.3'), element('00020102', 'OB', hex('de ad')),
  ];
  const original = part10(element('00100010', 'PN', 'ANONYMOUS'), {
    preamble: Buffer.alloc(128, 0x5a),
    extraMeta: [element('00020013', 'SH', 'KEEP'), ...strip],
  });
  const doc = await parse(original);
  assert.deepEqual(Buffer.from(await writeDicomDocument(doc)), original);
  doc.deidentified = true;
  const written = await writeDicomDocument(doc);
  assert.deepEqual(written.subarray(0, 128), new Uint8Array(128));
  const reopened = await parse(written);
  assert.deepEqual(reopened.metaNodes.map((node) => node.tag), [
    '00020000', '00020001', '00020002', '00020003', '00020010', '00020012', '00020013',
  ]);
  const metaLength = find(reopened.metaNodes, '00020000').value;
  assert.equal(Number(metaLength), written.length - 144 - element('00100010', 'PN', 'ANONYMOUS').length);
  assert.equal(doc.preamble[0], 0x5a);
});

test('DICOMDIR relocates first, last, next, and lower-level links after size-changing edits', async () => {
  const directory = (first, second) => join(
    element('00041200', 'UL', ul(first)),
    element('00041202', 'UL', ul(second)),
    element('00041220', 'SQ', join(
      item(join(
        element('00041400', 'UL', ul(second)), element('00041420', 'UL', ul(second)),
        element('00041430', 'CS', 'PATIENT'), element('00100010', 'PN', 'A')
      ), 0xffffffff), itemEnd,
      item(join(element('00041400', 'UL', ul(0)), element('00041420', 'UL', ul(0)), element('00041430', 'CS', 'STUDY')))
    ))
  );
  const opts = { sopClass: DIR, extraMeta: [element('00020013', 'SH', 'A')] };
  const blank = await parse(part10(directory(0, 0), opts));
  const [first, second] = find(blank.datasetNodes, '00041220').items;
  const input = part10(directory(first.offset, second.offset), opts);
  const doc = await parse(input);
  assert.deepEqual(Buffer.from(await writeDicomDocument(doc)), input);
  Object.assign(find(doc.metaNodes, '00020013'), { value: 'LONGER_META', status: 'modified' });
  const records = find(doc.datasetNodes, '00041220').items;
  Object.assign(find(records[0].children, '00100010'), { value: 'LONGER^PATIENT', status: 'modified' });
  const reopened = await parse(await writeDicomDocument(doc));
  const [a, b] = find(reopened.datasetNodes, '00041220').items;
  assert.ok(a.offset > first.offset);
  assert.ok(b.offset - a.offset > second.offset - first.offset);
  assert.equal(find(reopened.datasetNodes, '00041200').value, String(a.offset));
  assert.equal(find(reopened.datasetNodes, '00041202').value, String(b.offset));
  assert.equal(find(a.children, '00041400').value, String(b.offset));
  assert.equal(find(a.children, '00041420').value, String(b.offset));
  assert.equal(find(b.children, '00041400').value, '0');
  records.pop();
  await assert.rejects(writeDicomDocument(doc), /does not refer to a retained directory record/);
});

test('gzip, deflate, and recursive SQ enforce resource budgets', async () => {
  let large = element('00191001', 'OB', Buffer.alloc(4096));
  const budget = { maxDecompressedBytes: 1024 };
  for (const bytes of [gzipSync(large), part10(deflateRawSync(large), { syntax: DEFLATED })]) {
    await assert.rejects(parse(bytes, budget), { code: 'RESOURCE_LIMIT', message: /limit/ });
  }
  const valid = await parse(gzipSync(large), { maxDecompressedBytes: large.length });
  assert.equal(valid.wasGzipped, true);
  for (let i = 0; i < 130; i++) large = element('00081115', 'SQ', item(large));
  await assert.rejects(parse(part10(large)), { code: 'RESOURCE_LIMIT', message: /nesting/ });
});

test('writer synchronizes SOP Class and rejects broken required File Meta', async () => {
  const doc = await parse(part10(join(element('00080016', 'UI', CT), element('00080018', 'UI', '2.25.1'))));
  const mr = '1.2.840.10008.5.1.4.1.1.4';
  Object.assign(find(doc.datasetNodes, '00080016'), { value: mr, status: 'modified' });
  const reopened = await parse(await writeDicomDocument(doc));
  assert.equal(find(reopened.metaNodes, '00020002').value, mr);
  for (const tag of ['00020001', '00020012']) {
    const node = find(doc.metaNodes, tag);
    node.status = 'deleted';
    await assert.rejects(writeDicomDocument(doc), /requires/);
    assert.ok(runDicomQaCheck(doc).errors.some((error) => error.code === 'qaMissingTag' && error.tag.endsWith(`${tag.slice(4)})`)));
    node.status = 'unchanged';
  }
});

test('a wrong File Meta group length falls back to the group 0002 boundary and a dataset must follow', async () => {
  const good = part10(element('00100010', 'PN', 'TEST^ONE'));
  const declared = good.readUInt32LE(140);
  const metaTags = ['00020000', '00020001', '00020002', '00020003', '00020010', '00020012'];
  for (const wrong of [declared - element('00020012', 'UI', '2.25.2').length, declared + 8, declared + 4096]) {
    const bytes = Buffer.from(good);
    bytes.writeUInt32LE(wrong, 140);
    const doc = await parse(bytes);
    assert.deepEqual(doc.metaNodes.map((node) => node.tag), metaTags);
    assert.deepEqual(doc.datasetNodes.map((node) => [node.tag, node.value]), [['00100010', 'TEST^ONE']]);
    assert.deepEqual(Buffer.from(await writeDicomDocument(doc)), good);
  }
  await assert.rejects(parse(good.subarray(0, 144 + declared)), { code: 'NO_TAGS' });
});

test('File Meta without preamble is read with its Transfer Syntax and saved as Part 10', async () => {
  const implicitPart10 = part10(join(
    element('00100010', 'PN', 'TEST^ONE', { implicit: true }), element('00280010', 'US', numberBytes(2), { implicit: true })
  ), { syntax: IMPLICIT_LE });
  const doc = await parse(implicitPart10.subarray(132));
  assert.equal(doc.missingPreamble, true);
  assert.equal(doc.hasPart10Header, true);
  assert.equal(doc.transferSyntaxUid, IMPLICIT_LE);
  assert.deepEqual(doc.datasetNodes.map((node) => node.value), ['TEST^ONE', '2']);
  assert.deepEqual(Buffer.from(await writeDicomDocument(doc)), implicitPart10);
});

test('Explicit VR streams tolerate an element switched to Implicit VR', async () => {
  const doc = await parse(part10(join(
    element('00100010', 'PN', 'NAME'), element('00100020', 'LO', 'ID01', { implicit: true }), element('00100030', 'DA', '20240101')
  )));
  assert.deepEqual(doc.datasetNodes.map((node) => [node.vr, node.value]), [['PN', 'NAME'], ['LO', 'ID01'], ['DA', '20240101']]);
  const reopened = await parse(await writeDicomDocument(doc));
  assert.deepEqual(reopened.datasetNodes.map((node) => [node.vr, node.vrSource, node.value]),
    [['PN', 'explicit', 'NAME'], ['LO', 'explicit', 'ID01'], ['DA', 'explicit', '20240101']]);
});

test('writer supplies File Meta Version and Implementation Class UID only when the file never had them', async () => {
  const meta = join(element('00020002', 'UI', CT), element('00020003', 'UI', '2.25.1'), element('00020010', 'UI', EXPLICIT_LE));
  const bytes = join(Buffer.alloc(128), Buffer.from('DICM'), element('00020000', 'UL', ul(meta.length)), meta,
    element('00080016', 'UI', CT), element('00080018', 'UI', '2.25.1'));
  const doc = await parse(bytes);
  const reopened = await parse(await writeDicomDocument(doc));
  assert.deepEqual(Buffer.from(find(reopened.metaNodes, '00020001').rawBytes), hex('00 01'));
  assert.equal(find(reopened.metaNodes, '00020012').value, '1.2.826.0.1.3680043.8.498.1');
  assert.equal(runDicomQaCheck(reopened).errors.filter((error) => error.code === 'qaMissingTag').length, 0);
});

test('raw syntax probing handles short and Big Endian datasets with an explicit override', async () => {
  const be = join(
    element('00080060', 'CS', 'CT', { littleEndian: false }),
    element('00100010', 'PN', 'TEST^ONE', { littleEndian: false })
  );
  const big = await parse(be);
  assert.equal(big.littleEndian, false);
  assert.equal(big.transferSyntaxUid, EXPLICIT_BE);
  assert.equal(find(big.datasetNodes, '00100010').value, 'TEST^ONE');
  assert.deepEqual(Buffer.from(await writeDicomDocument(big)), be);
  const tiny = element('00100010', 'PN', 'NAME');
  assert.equal(tiny.length, 12);
  assert.equal((await parse(tiny)).datasetNodes[0].value, 'NAME');
  const implicit = element('00100010', 'PN', 'NAME', { implicit: true });
  assert.equal((await parse(implicit)).transferSyntaxUid, IMPLICIT_LE);
  assert.equal((await parse(implicit, { transferSyntaxUid: IMPLICIT_LE })).datasetNodes[0].value, 'NAME');
});

test('unrecognized explicit VRs use long headers and round-trip their original VR bytes', async () => {
  for (const littleEndian of [true, false]) {
    const bytes = part10(join(
      element('00081030', 'ZZ', hex('ca fe 10 27'), { littleEndian, longVr: true }),
      element('00100010', 'PN', 'NAME', { littleEndian })
    ), { syntax: littleEndian ? EXPLICIT_LE : EXPLICIT_BE });
    const doc = await parse(bytes);
    assert.equal(doc.datasetNodes[0].vr, 'UN');
    assert.equal(doc.datasetNodes[0].encodedVr, 'ZZ');
    assert.deepEqual(Buffer.from(doc.datasetNodes[0].rawBytes), hex('ca fe 10 27'));
    assert.equal(doc.datasetNodes[1].value, 'NAME');
    assert.deepEqual(Buffer.from(await writeDicomDocument(doc)), bytes);
  }
  const unknownSequence = element('00191001', 'ZZ', join(item(element('00100010', 'PN', 'NAME')), sequenceEnd),
    { longVr: true, length: 0xffffffff });
  const doc = await parse(part10(unknownSequence));
  assert.equal(doc.datasetNodes[0].items[0].children[0].value, 'NAME');
  assert.deepEqual(Buffer.from(await writeDicomDocument(doc)), part10(unknownSequence));
});

test('non-conformant value lengths stay readable without manufacturing padded numeric values', async () => {
  const next = element('00191002', 'LO', 'NEXT');
  const cases = [
    ['PN', 3, join(element('00191001', 'PN', hex('41 41 41 20')), next)],
    ['OB', 3, join(element('00191001', 'OB', hex('41 41 41 00')), next)],
    ['UN', 5, join(element('00191001', 'UN', hex('41 41 41 41 41 00')), next)],
    ['FD', 4, 'same'], ['OF', 6, 'same'], ['OD', 10, 'same'], ['UV', 6, 'same'], ['OL', 6, 'same'],
    ['US', 3, /Invalid Value Length for US/], ['OW', 3, /Invalid Value Length for OW/], ['SL', 5, /Invalid Value Length for SL/],
  ];
  for (const [vr, size, expected] of cases) {
    const bytes = part10(join(element('00191001', vr, Buffer.alloc(size, 0x41)), next));
    const doc = await parse(bytes);
    const [node, after] = doc.datasetNodes;
    assert.equal(node.rawBytes.length, size, vr);
    assert.equal(node.validation.severity === 'ok', false, vr);
    assert.equal(after.value, 'NEXT', vr);
    if (expected instanceof RegExp) await assert.rejects(writeDicomDocument(doc), expected);
    else assert.deepEqual(Buffer.from(await writeDicomDocument(doc)), expected === 'same' ? bytes : part10(expected), vr);
  }
  // A dictionary VR that cannot hold an Implicit VR value is kept as opaque UN.
  const implicit = await parse(element('00189087', 'FD', hex('00 00 80 3f'), { implicit: true }), { transferSyntaxUid: IMPLICIT_LE });
  assert.deepEqual([implicit.datasetNodes[0].vr, implicit.datasetNodes[0].isBinary], ['UN', true]);
  assert.deepEqual(Buffer.from(await writeDicomDocument(implicit)), element('00189087', 'FD', hex('00 00 80 3f'), { implicit: true }));
  const doc = await parse(element('00280010', 'US', numberBytes(1)));
  doc.datasetNodes[0].rawBytes = Uint8Array.of(1, 0, 255);
  await assert.rejects(writeDicomDocument(doc), /Invalid Value Length for US/);
  const paddedOb = await parse(element('00191001', 'OB', hex('ab 00')));
  Object.assign(paddedOb.datasetNodes[0], { rawBytes: Uint8Array.of(0xab), status: 'modified' });
  assert.deepEqual(Buffer.from(await writeDicomDocument(paddedOb)), element('00191001', 'OB', hex('ab 00')));
});

test('implicit VOI LUT uses the modality output sign and alpha descriptors keep unsigned fields', async () => {
  const implicit = (tag, vr, value) => element(tag, vr, value, { implicit: true });
  const ct = await parse(part10(join(
    implicit('00280101', 'US', numberBytes(12)), implicit('00280103', 'US', numberBytes(0)),
    implicit('00281052', 'DS', '-1024'), implicit('00281053', 'DS', '1'),
    implicit('00283010', 'SQ', item(implicit('00283002', 'US', numberBytes(40000, -1024, 16))))
  ), { syntax: IMPLICIT_LE }));
  const desc = find(ct.datasetNodes, '00283010').items[0].children[0];
  assert.deepEqual([desc.vr, desc.value], ['SS', '40000\\-1024\\16']);
  const alpha = join(implicit('00280103', 'US', numberBytes(1)), implicit('00281104', 'US', numberBytes(40000, -1, 8)));
  const alphaDoc = await parse(alpha, { transferSyntaxUid: IMPLICIT_LE });
  assert.deepEqual([alphaDoc.datasetNodes[1].vr, alphaDoc.datasetNodes[1].value], ['SS', '40000\\-1\\8']);
  assert.deepEqual(Buffer.from(encodeBinaryNumeric('40000\\-2\\8', 'SS', true, '00281104')), numberBytes(40000, -2, 8));
});

test('ISO 2022 switches G0/G1 repertoires and respects multibyte delimiter bytes while transcoding', async () => {
  const declaration = 'ISO 2022 IR 6\\ISO 2022 IR 100\\ISO 2022 IR 144\\ISO 2022 IR 87';
  const latinAndCyrillic = hex('41 1b 2d 41 e9 5c 42 1b 2d 4c b0 20');
  const pn = hex('41 3d 1b 24 42 46 7c 4b 5c 1b 28 42 5e 42');
  const bytes = part10(join(
    element('00080005', 'CS', declaration), element('00081030', 'LO', latinAndCyrillic), element('00100010', 'PN', pn)
  ));
  const doc = await parse(bytes);
  assert.deepEqual(doc.datasetNodes.slice(1).map((node) => [node.value, node.charsetError]), [['Aé\\BА', false], ['A=日本^B', false]]);
  assert.deepEqual(Buffer.from(await writeDicomDocument(doc)), bytes);
  Object.assign(doc.datasetNodes[0], { value: 'ISO_IR 192', status: 'modified' });
  const reopened = await parse(await writeDicomDocument(doc));
  assert.deepEqual(reopened.datasetNodes.slice(1).map((node) => node.value), ['Aé\\BА', 'A=日本^B']);
  const lossy = await parse(join(element('00080005', 'CS', 'ISO_IR 6'), element('00100010', 'PN', hex('c3 a9'))));
  Object.assign(lossy.datasetNodes[0], { value: 'ISO_IR 192', status: 'modified' });
  // Undecodable original bytes are not transcoded from their lossy display text; they are kept verbatim.
  const kept = await parse(await writeDicomDocument(lossy));
  assert.deepEqual(Buffer.from(kept.datasetNodes[1].rawBytes), hex('c3 a9'));
  assert.deepEqual([kept.datasetNodes[1].value, kept.datasetNodes[1].charsetError], ['é', false]);
});

test('NUL-padded strings and non-conformant Korean ISO 2022 text decode like earlier releases', async () => {
  const nulPadded = part10(join(element('00080060', 'CS', hex('43 54 00 00')), element('00100020', 'LO', hex('49 44 30 31 20 00'))));
  const doc = await parse(nulPadded);
  assert.deepEqual(doc.datasetNodes.map((node) => [node.value, node.charsetError, node.validation.valid]),
    [['CT', false, true], ['ID01', false, true]]);
  assert.deepEqual(Buffer.from(await writeDicomDocument(doc)), nulPadded);

  const hongGildong = hex('c8 ab 5e b1 e6 b5 bf'); // 홍^길동 in KS X 1001 (EUC-KR)
  const designate = hex('1b 24 29 43');
  for (const [charset, value] of [
    ['ISO 2022 IR 149', join(designate, hongGildong)], // single-valued, no G1 re-designation after "^"
    ['\\ISO 2022 IR 149', join(designate, hongGildong)],
    ['ISO_IR 149', join(designate, hongGildong)], // escape sequence with a non-ISO 2022 term
  ]) {
    const korean = await parse(part10(join(element('00080005', 'CS', charset), element('00100010', 'PN', value))));
    assert.equal(find(korean.datasetNodes, '00100010').value, '홍^길동', charset);
  }
  const conformant = await parse(part10(join(element('00080005', 'CS', '\\ISO 2022 IR 149'),
    element('00100010', 'PN', join(designate, hex('c8 ab 5e'), designate, hex('b1 e6 b5 bf'))))));
  assert.deepEqual([find(conformant.datasetNodes, '00100010').value, find(conformant.datasetNodes, '00100010').charsetError],
    ['홍^길동', false]);
});

test('Private Creators encoded as UN still name their private block', async () => {
  const doc = await parse(part10(join(element('00290010', 'UN', 'SIEMENS CSA HEADER'), element('00291010', 'OB', hex('01 02')))));
  assert.equal(find(doc.datasetNodes, '00291010').keyword, 'Private_SIEMENSCSAHEADER');
});

test('JPEG Lossless accepts zero-bit entropy padding before EOI', () => {
  assert.deepEqual([...decodeJpegLossless(jpegLossless({ entropy: hex('00') })).data], [128]);
});

test('QA accepts valid Latin-1 and repertoire checks reject invalid UR and Private Creator text', async () => {
  const valid = await parse(part10(join(
    element('00080005', 'CS', 'ISO_IR 100'), element('00081030', 'LO', hex('e9 20')), element('00190010', 'LO', 'VALID')
  )));
  assert.ok(!runDicomQaCheck(valid).warnings.some((error) => error.code === 'qaCharsetMismatch'));
  const creator = find(valid.datasetNodes, '00190010');
  assert.equal(creator.rawCharset, undefined);
  Object.assign(creator, { status: 'modified', value: 'Créateur' });
  await assert.rejects(writeDicomDocument(valid), /default character repertoire/);
  assert.equal(decodeDicomText(hex('c3 a9'), 'LO', 'ISO_IR 192', '00190010').charsetError, true);
  assert.equal(validateVrValue('UR', 'https://example.org/漢').valid, false);
  assert.throws(() => encodeDicomString('https://example.org/漢', 'UR', 'ISO_IR 192'), /percent-encoded/);
  assert.equal(Buffer.from(encodeDicomString('https://example.org/%E6%BC%A2', 'UR')).toString(), 'https://example.org/%E6%BC%A2');
});

test('preview bounds dimensions and skips overlays whose masks cannot fit their payload budget', async () => {
  const meta = frameMeta({
    cols: 1, pixelNode: { rawBytes: Uint8Array.of(7) },
    overlays: [{ rows: 65535, cols: 65535, appliesToAllFrames: true, numberOfFrames: 1, dataNode: { rawBytes: Uint8Array.of(1) } }],
  });
  assert.deepEqual((await decodePixelFrame(meta)).overlays, []);
  assert.equal((await decodePixelFrame({ ...meta, rows: 65535, cols: 65535 })).kind, 'unsupported');
  const hugeSof = hex('ff d8 ff c3 00 0b 08 ff ff ff ff 01 01 11 00');
  assert.throws(() => decodeJpegLossless(hugeSof), /dimensions|exceeds/);
});

test('8-bit Big Endian OW pairs stay ordered across odd-sized native frames', async () => {
  const meta = frameMeta({ cols: 1, numberOfFrames: 3, littleEndian: false, pixelNode: { vr: 'OW', rawBytes: Uint8Array.of(20, 10, 0, 30) } });
  for (const [index, expected] of [10, 20, 30].entries()) {
    assert.deepEqual([...(await decodePixelFrame(meta, index)).values], [expected]);
  }
  assert.equal((await decodePixelFrame(meta, 3)).kind, 'unsupported');
  assert.deepEqual([...(await decodePixelFrame({ ...meta, pixelNode: { ...meta.pixelNode, vr: 'OB' } })).values], [20]);
});

test('RGB and YBR use stored sample precision instead of reading unused color bits', async () => {
  const meta = frameMeta({ cols: 1, bitsStored: 7, highBit: 6, samplesPerPixel: 3, photometric: 'RGB',
    pixelNode: { rawBytes: Uint8Array.of(0x80, 0xff, 0x80) } });
  assert.deepEqual([...(await decodePixelFrame(meta)).rgba], [0, 255, 0, 255]);
  const ybr = { ...meta, photometric: 'YBR_FULL', pixelNode: { rawBytes: Uint8Array.of(0xff, 0xc0, 0xc0) } };
  assert.deepEqual([...(await decodePixelFrame(ybr)).rgba], [255, 255, 255, 255]);
});

test('Enhanced CT uses per-frame rescale and renders LINEAR_EXACT and SIGMOID windows', async () => {
  const val = (tag, value) => valueNode(tag, value, 'DS');
  const transform = (intercept) => sequenceNode('00289145', [val('00281052', intercept), val('00281053', 1)]);
  const window = (center, width, voi) => sequenceNode('00289132', [
    val('00281050', center), val('00281051', width), valueNode('00281056', voi, 'CS'),
  ]);
  const meta = extractPixelMeta({ datasetNodes: [
    valueNode('00280010', 1), valueNode('00280011', 1), valueNode('00280008', 2), valueNode('00280100', 8),
    sequenceNode('52009229', [window(0, 0.5, 'LINEAR_EXACT')]),
    sequenceNode('52009230', [transform(-5)], [transform(-12), window(0, 4, 'SIGMOID')]),
    { tag: '7FE00010', rawBytes: Uint8Array.of(5, 10) },
  ] });
  const canvas = canvasMock();
  const frame0 = await decodePixelFrame(meta, 0);
  assert.deepEqual([[...frame0.values], frame0.windowWidth, frame0.voiFunction], [[0], 0.5, 'LINEAR_EXACT']);
  renderFrameToCanvas(canvas, frame0, meta);
  assert.equal(canvas.pixels[0], 128);
  const frame1 = await decodePixelFrame(meta, 1);
  assert.deepEqual([[...frame1.values], frame1.windowWidth, frame1.voiFunction], [[-2], 4, 'SIGMOID']);
  renderFrameToCanvas(canvas, frame1, meta);
  assert.equal(canvas.pixels[0], 30);
});

test('JPEG Baseline MONOCHROME1 uses scalar rescale, windowing, and polarity', async (t) => {
  const bitmap = { width: 2, height: 1, closed: false, close() { this.closed = true; } };
  const originalCanvas = globalThis.OffscreenCanvas;
  const originalBitmap = globalThis.createImageBitmap;
  t.after(() => {
    globalThis.OffscreenCanvas = originalCanvas;
    globalThis.createImageBitmap = originalBitmap;
  });
  globalThis.OffscreenCanvas = class {
    getContext() {
      return { drawImage() {}, getImageData: () => ({ data: Uint8ClampedArray.of(20, 20, 20, 255, 100, 100, 100, 255) }) };
    }
  };
  globalThis.createImageBitmap = async (_, options) => {
    assert.equal(options.colorSpaceConversion, 'none');
    return bitmap;
  };
  const meta = frameMeta({ compressed: true, codec: 'jpeg-baseline', photometric: 'MONOCHROME1', rescaleSlope: 2,
    rescaleIntercept: -40, pixelNode: { fragments: [hex('ff d8 ff d9')] } });
  const decoded = await decodePixelFrame(meta);
  assert.equal(decoded.kind, 'scalar');
  assert.deepEqual([...decoded.values], [0, 160]);
  assert.equal(bitmap.closed, true);
  const canvas = canvasMock();
  renderFrameToCanvas(canvas, decoded, meta, { wc: 80.5, ww: 161 });
  assert.deepEqual(canvas.pixels.filter((_, index) => index % 4 === 0), [255, 0]);
});

function rle(...segments) {
  const header = Buffer.alloc(64);
  header.writeUInt32LE(segments.length);
  let offset = 64;
  for (const [index, segment] of segments.entries()) {
    header.writeUInt32LE(offset, 4 + index * 4);
    offset += segment.length;
  }
  return join(header, segments);
}

test('RLE rejects missing segments, nonincreasing offsets, and truncated runs but tolerates encoder quirks', async () => {
  const decode = (data, overrides) => decodePixelFrame(frameMeta({ compressed: true, codec: 'rle',
    pixelNode: { fragments: [data] }, ...overrides }));
  assert.deepEqual([...(await decode(rle(hex('ff 19')))).values], [25, 25]);
  assert.deepEqual([...(await decode(rle(hex('ff 01'), hex('ff 02')), { bitsAllocated: 16, bitsStored: 16, highBit: 15 })).values], [258, 258]);
  assert.equal((await decode(rle(hex('ff 19')), { bitsAllocated: 16 })).kind, 'unsupported');
  assert.equal((await decode(rle(hex('80 ff')))).kind, 'unsupported');
  // Runs crossing rows or the frame end, odd segment lengths, and trailing bytes are decoded like DCMTK/GDCM.
  assert.deepEqual([...(await decode(rle(hex('fe 19')))).values], [25, 25]);
  assert.deepEqual([...(await decode(rle(hex('ff 07 00')), { rows: 2, cols: 1 })).values], [7, 7]);
  assert.deepEqual([...(await decode(rle(hex('01 03 04 00 09'), hex('ff 05')), { bitsAllocated: 16, bitsStored: 16, highBit: 15 })).values],
    [0x0305, 0x0405]);
  const duplicateOffset = rle(hex('ff 01'), hex('ff 02'));
  duplicateOffset.writeUInt32LE(64, 8);
  assert.equal((await decode(duplicateOffset, { bitsAllocated: 16 })).kind, 'unsupported');
});

function jpegLossless({ width = 1, height = 1, components = 1, category = 0, predictor = 1, point = 0, interval = 0,
  entropy = hex('7f'), eoi = true } = {}) {
  const componentSpecs = Array.from({ length: components }, (_, index) => [index + 1, 0x11, 0]).flat();
  const header = Buffer.from([0xff, 0xc3, 0, 8 + 3 * components, 8, 0, height, 0, width, components, ...componentSpecs]);
  const table = Buffer.from([0xff, 0xc4, 0, 20, 0, 1, ...Array(15).fill(0), category]);
  const scan = Buffer.from([0xff, 0xda, 0, 8, 1, 1, 0, predictor, 0, point]);
  const restart = interval ? Buffer.from([0xff, 0xdd, 0, 4, 0, interval]) : Buffer.alloc(0);
  return join(hex('ff d8'), table, header, restart, scan, entropy, eoi ? hex('ff d9') : Buffer.alloc(0));
}

test('JPEG Lossless validates scan coverage, entropy, restart order, and point transform', () => {
  assert.deepEqual([...decodeJpegLossless(jpegLossless({ point: 2 })).data], [128]);
  assert.throws(() => decodeJpegLossless(jpegLossless({ point: 8 })), /point transform/);
  assert.throws(() => decodeJpegLossless(jpegLossless({ predictor: 4 }), { firstOrderOnly: true }), /predictor/);
  assert.throws(() => decodeJpegLossless(jpegLossless({ category: 15 })), /sample magnitude/);
  assert.throws(() => decodeJpegLossless(jpegLossless({ components: 3 })), /scans for all components/);
  assert.throws(() => decodeJpegLossless(jpegLossless({ eoi: false })), /Missing JPEG marker/);
  const restart = { width: 2, height: 2, interval: 2 };
  assert.deepEqual([...decodeJpegLossless(jpegLossless({ ...restart, entropy: hex('3f ff d0 3f') })).data], [128, 128, 128, 128]);
  assert.throws(() => decodeJpegLossless(jpegLossless({ ...restart, entropy: hex('3f ff d1 3f') })), /RST0/);
  assert.throws(() => decodeJpegLossless(jpegLossless({ ...restart, entropy: hex('3f') })), /RST0/);
});

test('malformed BOTs and odd or missing fragments keep the file editable and fall back for frame lookup', async () => {
  const syntax = '1.2.840.10008.1.2.4.57';
  const enc = (table, ...fragments) => part10(join(
    element('00280008', 'IS', '2'),
    element('7FE00010', 'OB', join(item(table), fragments.map((fragment) => item(fragment)), sequenceEnd), { length: 0xffffffff })
  ), { syntax });
  const fragments = [hex('00 01'), hex('02 03'), hex('04 05')];
  const pixel = (doc) => find(doc.datasetNodes, '7FE00010');
  assert.equal(pixel(await parse(enc(join(ul(0), ul(20)), ...fragments))).validation.severity, 'ok');
  for (const [table, frags] of [
    [join(ul(0), ul(11)), fragments], [join(ul(0), ul(0)), fragments], [join(ul(0)), fragments], [hex('00 00'), fragments],
    [Buffer.alloc(0), []], [join(ul(0), ul(10)), [hex('01'), hex('02 03')]],
  ]) {
    const bytes = enc(table, ...frags);
    const doc = await parse(bytes);
    assert.equal(pixel(doc).fragments.length, frags.length);
    assert.equal(pixel(doc).validation.severity, 'warning');
    assert.deepEqual(Buffer.from(await writeDicomDocument(doc)), bytes);
  }
  const odd = await parse(enc(Buffer.alloc(0), hex('01')));
  assert.deepEqual(pixel(odd).fragments.map((fragment) => [...fragment]), [[1]]);
  const meta = frameMeta({ numberOfFrames: 2, compressed: true, codec: 'jpeg-lossless',
    pixelNode: { basicOffsetTable: join(ul(0), ul(11)), fragments: [jpegLossless(), jpegLossless()] } });
  assert.equal((await decodePixelFrame(meta, 1)).kind, 'scalar');
  const unsplittable = { ...meta, pixelNode: { ...meta.pixelNode, fragments: [jpegLossless(), hex('00 01'), hex('02 03')] } };
  assert.equal((await decodePixelFrame(unsplittable, 1)).kind, 'unsupported');
});

test('DICOM JSON emits ordered PS3.18 attributes, PN groups, nested values and InlineBinary', async () => {
  const be = { littleEndian: false };
  const doc = await parse(part10(join(
    element('00080000', 'UL', hex('00 00 00 00'), be),
    element('00080008', 'CS', 'ORIGINAL\\\\AXIAL', be),
    element('00100010', 'PN', 'Name^Given=Ideographic=', be),
    element('00100020', 'LO', '', be),
    element('60000010', 'US', hex('00 04'), be),
    element('60003000', 'OW', hex('12 34'), be)
  ), { syntax: EXPLICIT_BE }));
  doc.datasetNodes.push(sequenceNode('00081115', [valueNode('00081155', '2.25.1', 'UI')], []));
  const text = formatDicomJson(doc);
  assert.ok(text.indexOf('"00080008"') < text.indexOf('"60000010"'));
  const model = JSON.parse(text);
  assert.equal(model['00020010'], undefined);
  assert.equal(model['00080000'], undefined);
  assert.deepEqual(model['00100010'], { vr: 'PN', Value: [{ Alphabetic: 'Name^Given', Ideographic: 'Ideographic' }] });
  assert.deepEqual(model['00100020'], { vr: 'LO' });
  assert.deepEqual(model['00080008'].Value, ['ORIGINAL', null, 'AXIAL']);
  assert.deepEqual(model['00081115'].Value, [{ '00081155': { vr: 'UI', Value: ['2.25.1'] } }, {}]);
  assert.deepEqual(model['60000010'].Value, [4]);
  assert.deepEqual(Buffer.from(model['60003000'].InlineBinary, 'base64'), hex('34 12'));
});

test('classic ZIP rejects overflowing counts, names and total size before assembling the archive', () => {
  assert.throws(() => buildZipArchive(new Array(65536)), /Too many entries/);
  assert.throws(() => buildZipArchive([{ name: '한'.repeat(22000), data: new Uint8Array() }]), /name exceeds/);
  const shared = new Uint8Array(1024 * 1024);
  assert.throws(() => buildZipArchive(Array.from({ length: 4096 }, (_, index) => ({ name: `${index}.dcm`, data: shared }))), /size limit/);
});

test('ZIP clamps DOS dates, deduplicates normalized names and preserves CRC and UTF-8 flags', () => {
  const entries = [
    { name: 'Étude/파일.DCM', data: Buffer.from('123456789') },
    { name: 'E\u0301TUDE/파일.dcm', data: Uint8Array.of(1) },
  ];
  const archive = Buffer.from(buildZipArchive(entries, { date: new Date(2108, 0, 1) }));
  assert.equal(archive.readUInt16LE(6), 0x0800);
  assert.equal(archive.readUInt16LE(10), 0xbf7d);
  assert.equal(archive.readUInt16LE(12), 0xff9f);
  assert.equal(archive.readUInt32LE(14), 0xcbf43926);
  const second = 30 + archive.readUInt16LE(26) + 9;
  assert.match(archive.toString('utf8', second + 30, second + 30 + archive.readUInt16LE(second + 26)), /파일_2\.dcm$/);
  const cdStart = archive.readUInt32LE(archive.length - 6);
  assert.equal(archive.readUInt16LE(cdStart + 8), 0x0800);
  assert.equal(archive.readUInt16LE(cdStart + 14), 0xff9f);
  const old = Buffer.from(buildZipArchive(entries, { date: new Date(1979, 11, 31) }));
  assert.equal(old.readUInt16LE(10), 0);
  assert.equal(old.readUInt16LE(12), 0x21);
});

test('date validation and shifting preserve early years and report non-shiftable components', () => {
  assert.equal(validateVrValue('DA', '00991231').valid, true);
  assert.equal(shiftDicomDateValue('00991231', 'DA', 1), '01000101');
  assert.equal(shiftDicomDateValue('20240229023500.123+0900', 'DT', 1), '20240301023500.123+0900');
  assert.equal(validateVrValue('DT', '20260230').valid, false);
  assert.equal(validateVrValue('DT', '202601+1401').valid, false);
  assert.equal(validateVrValue('DT', '202601+1400').valid, true);
  const skipped = [];
  const report = (component, reason) => skipped.push([component, reason]);
  assert.equal(shiftDicomDateValue('202601\\20260101\\20161231235960+0000', 'DT', 1, report),
    '202601\\20260102\\20161231235960+0000');
  assert.equal(shiftDicomDateValue('99991231', 'DA', 1, report), '99991231');
  assert.deepEqual(skipped, [['202601', 'partial'], ['20161231235960+0000', 'leap-second'], ['99991231', 'out-of-range']]);
});

test('editing one FL component preserves exact other components, NaN payload, and negative zero', async () => {
  const raw = hex('01 00 80 3f 23 01 c0 7f 00 00 00 80 00 00 00 40');
  const doc = await parse(element('00700022', 'FL', raw));
  const node = doc.datasetNodes[0];
  assert.equal(node.value, '1.0000001\\NaN\\-0\\2');
  assert.equal((await parse(element('00700022', 'FL', hex('cd cc cc 3d')))).datasetNodes[0].value, '0.1');
  assert.equal(node.validation.valid, true);
  Object.assign(node, { value: node.value.replace(/2$/, '3'), status: 'modified' });
  const firstSave = await writeDicomDocument(doc);
  const reopened = await parse(firstSave);
  assert.deepEqual(Buffer.from(reopened.datasetNodes[0].rawBytes.subarray(0, 12)), raw.subarray(0, 12));
  assert.ok(Number.isNaN(new DataView(encodeBinaryNumeric('NaN', 'FD', true).buffer).getFloat64(0, true)));
  assert.throws(() => formatDicomJson(reopened), /non-finite FL/);
  Object.assign(node, { rawBytes: null, originalValue: node.value, status: 'unchanged' });
  assert.deepEqual(await writeDicomDocument(doc), firstSave);
});

test('SR retains absolute temporal coordinates, DT suffixes, and by-reference paths', () => {
  const doc = { datasetNodes: [sequenceNode('0040A730',
    [valueNode('0040A040', 'DATETIME', 'CS'), valueNode('0040A120', '20261127+0900', 'DT')],
    [valueNode('0040A040', 'TCOORD', 'CS'), valueNode('0040A130', 'SEGMENT', 'CS'),
      valueNode('0040A13A', '2026112709+0900\\20261127101500.1+0900', 'DT')],
    [{ ...valueNode('0040DB73', '1\\2', 'UL'), id: 'reference' }, valueNode('0040A010', 'SELECTED FROM', 'CS')]
  )] };
  const sr = extractSrDocument(doc);
  assert.equal(sr.items[0].valueText, '2026-11-27+0900');
  assert.equal(sr.items[1].valueDetail, '2026-11-27 09+0900 · 2026-11-27 10:15:00.1+0900');
  assert.deepEqual([sr.items[2].valueType, sr.items[2].valueText, sr.items[2].jumpNodeId], ['REFERENCE', '1.2', 'reference']);
  assert.match(formatSrMarkdown(sr), /SELECTED FROM REFERENCE: 1\.2/);
});

test('sample supplies mandatory CT acquisition and frame of reference attributes', async () => {
  const sample = await parseDicomBuffer(await generateSampleDicomBuffer());
  for (const tag of ['00200012', '00200052', '00201040']) assert.ok(find(sample.datasetNodes, tag));
  assert.ok(find(sample.datasetNodes, '00200052').value);
  assert.equal(find(sample.datasetNodes, '00201040').value, '');
});

test('pixel QA checks required geometry, bit ranges, and native byte counts', async () => {
  const sample = await parseDicomBuffer(await generateSampleDicomBuffer());
  find(sample.datasetNodes, '00280102').value = '3';
  find(sample.datasetNodes, '00280010').value = '1';
  find(sample.datasetNodes, '00280103').status = 'deleted';
  const qa = runDicomQaCheck(sample);
  assert.ok(qa.errors.some((error) => error.code === 'qaPixelHighBitInvalid'));
  assert.ok(qa.errors.some((error) => error.code === 'qaPixelByteCountInvalid'));
  assert.ok(qa.errors.some((error) => error.tag === '(0028,0103)'));
  find(sample.datasetNodes, '00280101').value = '0';
  assert.ok(runDicomQaCheck(sample).errors.some((error) => error.code === 'qaPixelBitsInvalid'));
});

test('top-level NUL padding is ignored and never becomes a Command Group Length on save', async () => {
  for (const syntax of [EXPLICIT_LE, EXPLICIT_BE, IMPLICIT_LE]) {
    const dataset = element('00100010', 'PN', 'TEST^ONE', {
      littleEndian: syntax !== EXPLICIT_BE, implicit: syntax === IMPLICIT_LE,
    });
    const bytes = part10(dataset, { syntax });
    for (const count of [2, 4, 6, 8, 10, 24]) {
      const padding = Buffer.alloc(count);
      const doc = await parse(join(bytes, padding));
      assert.deepEqual(doc.datasetNodes.map((node) => node.tag), ['00100010']);
      assert.deepEqual(Buffer.from(await writeDicomDocument(doc)), bytes);
      const raw = await parse(join(dataset, padding));
      assert.equal(raw.transferSyntaxUid, syntax);
      assert.deepEqual(raw.datasetNodes.map((node) => node.tag), ['00100010']);
    }
    await assert.rejects(parse(join(bytes, hex('00 00 00 01'))), { code: 'TRUNCATED_HEADER' });
  }

  const bytes = part10(element('00100010', 'PN', 'TEST^ONE'));
  const legacyDoc = await parse(bytes);
  legacyDoc.datasetNodes.push({
    tag: '00000000', group: 0, element: 0, vr: 'UL', status: 'unchanged', rawBytes: Buffer.alloc(0),
  });
  assert.deepEqual(Buffer.from(await writeDicomDocument(legacyDoc)), bytes);

  const commandLength = element('00000000', 'UL', ul(0), { implicit: true });
  const command = await parse(join(commandLength, Buffer.alloc(8)), { transferSyntaxUid: IMPLICIT_LE });
  assert.deepEqual(Buffer.from(await writeDicomDocument(command)), commandLength);
});

test('writer rejects same-level duplicates and allows the same tag in separate items', async () => {
  const patientId = element('00100020', 'LO', 'ID');
  const root = await parse(part10(join(patientId, patientId)));
  await assert.rejects(writeDicomDocument(root), /Duplicate DICOM tag 00100020/);
  root.datasetNodes[1].status = 'deleted';
  assert.deepEqual(Buffer.from(await writeDicomDocument(root)), part10(patientId));

  const sequence = (body) => part10(element('00081115', 'SQ', body));
  const duplicate = await parse(sequence(item(join(patientId, patientId))));
  await assert.rejects(writeDicomDocument(duplicate), /Duplicate DICOM tag 00100020/);
  const separate = sequence(join(item(patientId), item(patientId)));
  assert.deepEqual(Buffer.from(await writeDicomDocument(await parse(separate))), separate);

  const groupLength = element('00080000', 'UL', ul(0));
  await assert.rejects(writeDicomDocument(await parse(part10(join(groupLength, groupLength)))), /Duplicate DICOM tag 00080000/);

  const duplicateMeta = part10(patientId, { extraMeta: [element('00020003', 'UI', '2.25.1')] });
  await assert.rejects(writeDicomDocument(await parse(duplicateMeta)), /Duplicate DICOM tag 00020003/);
});

test('invalid binary numeric edits fail validation and saving while unchanged bytes are preserved', async () => {
  const cases = [
    ['US', '65536'], ['US', 'abc'], ['US', '1.5'], ['SS', '-32769'], ['UL', '4294967296'], ['SL', '2147483648'],
    ['UV', '-1'], ['UV', '18446744073709551616'], ['SV', '-9223372036854775809'],
    ['US', '1\\\\2'], ['US', '1\\'], ['SL', '1\\ \\2'], ['FL', 'abc'], ['FL', '3.5e38'], ['FD', '1e309'],
    ['FL', '1e-46'], ['FD', '1e-325'],
    ['AT', 'not a tag'], ['AT', '(0010,0020'], ['AT', '\\(0010,0020)'],
  ];
  const tag = '00191001';
  assert.equal(encodeBinaryNumeric('1\\\\2', 'US', true, tag).length, 0);
  for (const [vr, value] of cases) {
    const bytes = part10(element(tag, vr));
    const doc = await parse(bytes);
    const node = doc.datasetNodes[0];
    assert.equal(validateVrValue(vr, value, tag).severity, 'error', `${vr} ${value}`);
    node.value = value;
    assert.deepEqual(Buffer.from(await writeDicomDocument(doc)), bytes);
    for (const status of ['modified', 'added']) {
      node.status = status;
      await assert.rejects(writeDicomDocument(doc), new RegExp(`Invalid ${vr} value at 00191001`));
    }
  }

  const doc = await parse(part10(element(tag, 'US', numberBytes(9))));
  Object.assign(doc.datasetNodes[0], { status: 'modified', value: '' });
  assert.equal((await parse(await writeDicomDocument(doc))).datasetNodes[0].rawBytes.length, 0);
});

test('oversize Explicit VR values with 16-bit lengths are rejected', async () => {
  const tag = '00191001';
  const doc = await parse(part10(element(tag, 'US')));
  const node = doc.datasetNodes[0];
  Object.assign(node, { status: 'modified', value: Array(32767).fill('1').join('\\') });
  const output = await parse(await writeDicomDocument(doc));
  assert.deepEqual([output.datasetNodes[0].vr, output.datasetNodes[0].rawLength], ['US', 65534]);
  node.value += '\\1';
  await assert.rejects(writeDicomDocument(doc), /65536.*US.*65535/);

  const implicit = part10(element('00280010', 'US', Buffer.alloc(65536), { implicit: true }), { syntax: IMPLICIT_LE });
  assert.deepEqual(Buffer.from(await writeDicomDocument(await parse(implicit))), implicit);
});

test('sub-unit automatic windows preserve contrast in preview and PNG export', async (t) => {
  const meta = frameMeta({ rescaleSlope: 0.25, rescaleIntercept: 100, pixelNode: { rawBytes: Uint8Array.of(0, 1, 2) }, cols: 3 });
  const decoded = await decodePixelFrame(meta);
  assert.deepEqual([...decoded.values], [100, 100.25, 100.5]);
  assert.equal(decoded.autoWW, 0.5);
  for (const settings of [undefined, { wc: decoded.autoWC, ww: decoded.autoWW }]) {
    const canvas = canvasMock();
    renderFrameToCanvas(canvas, decoded, meta, settings);
    assert.deepEqual(canvas.pixels.filter((_, index) => index % 4 === 0), [0, 128, 255]);
  }

  const tagWindow = { ...meta, windowCenter: 100.5, windowWidth: 1 };
  const canvas = canvasMock();
  renderFrameToCanvas(canvas, await decodePixelFrame(tagWindow), tagWindow);
  assert.deepEqual(canvas.pixels.filter((_, index) => index % 4 === 0), [0, 255, 255]);

  const pngCanvas = canvasMock();
  let pngType;
  pngCanvas.toBlob = (callback, type) => {
    pngType = type;
    callback(new Blob([], { type }));
  };
  const originalDocument = globalThis.document;
  globalThis.document = {
    body: { appendChild() {} },
    createElement: (tag) => tag === 'canvas' ? pngCanvas : { click() {}, remove() {} },
  };
  t.after(() => {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  });
  const doc = { fileName: 'fractional.dcm', datasetNodes: [
    valueNode('00280010', 1), valueNode('00280011', 3), valueNode('00280100', 8),
    valueNode('00281052', 100, 'DS'), valueNode('00281053', 0.25, 'DS'),
    { tag: '7FE00010', rawBytes: meta.pixelNode.rawBytes },
  ] };
  const panel = new PixelPanel({ addEventListener() {} }, { doc, viewMode: 'raw' });
  assert.equal(await panel.exportPng(), true);
  assert.equal(pngType, 'image/png');
  assert.deepEqual(pngCanvas.pixels.filter((_, index) => index % 4 === 0), [0, 128, 255]);
});

test('defined-length items tolerate a final zero-length item delimiter with a warning', async () => {
  const child = element('00100020', 'LO', 'ID');
  const sequence = (body) => part10(element('00081115', 'SQ', body));
  const doc = await parse(sequence(join(item(join(child, itemEnd)), item(child))));
  const [sq] = doc.datasetNodes;
  assert.equal(sq.validation.severity, 'warning');
  assert.match(sq.validation.messages[0], /Item Delimitation/);
  assert.deepEqual(sq.items.map(({ undefinedLength, children }) => [undefinedLength, children[0].value]),
    [[false, 'ID'], [false, 'ID']]);
  assert.deepEqual(Buffer.from(await writeDicomDocument(doc)), sequence(join(item(child), item(child))));

  const nonzeroDelimiter = element('FFFEE00D', 'na', hex('01 02'), { implicit: true });
  for (const bad of [join(itemEnd, child), join(child, nonzeroDelimiter)]) {
    await assert.rejects(parse(sequence(item(bad))), { code: 'UNEXPECTED_ITEM' });
  }
  await assert.rejects(parse(sequence(item(join(child, Buffer.alloc(4))))), { code: 'TRUNCATED_HEADER' });
});

test('writeDicomDocumentWithLayout reports Part 10, future VR, DICOMDIR, and deflated landmarks in one pass', async () => {
  const pixel = element('7FE00010', 'OW', hex('01 02 03 04'));
  const landmarkCase = async (input, dataset) => {
    const doc = await parse(input);
    const { bytes, landmarks } = await writeDicomDocumentWithLayout(doc);
    assert.deepEqual(Buffer.from(bytes), input);
    assert.deepEqual(bytes, await writeDicomDocument(doc));
    assert.equal(landmarks.preambleOffset, 0);
    assert.equal(landmarks.dicmOffset, 128);
    assert.equal(landmarks.mainOffset, input.length - dataset.length);
    return { doc, bytes, landmarks };
  };
  const pixelAt = (bytes, offset) => assert.deepEqual(Buffer.from(bytes.subarray(offset, offset + 4)), hex('e0 7f 10 00'));

  const plain = join(element('00100010', 'PN', 'NAME'), element('00280010', 'US', numberBytes(1)), pixel);
  let result = await landmarkCase(part10(plain), plain);
  assert.equal(result.landmarks.deflated, false);
  assert.equal(result.landmarks.pixelOffset, result.landmarks.mainOffset + plain.length - pixel.length);
  pixelAt(result.bytes, result.landmarks.pixelOffset);

  // A future VR with a 12-byte header whose bytes would misalign an 8-byte-header reader.
  const future = join(element('00100010', 'PN', 'NAME'),
    element('00191001', 'ZZ', hex('fe ff dd e0 e0 7f 10 00'), { longVr: true }), pixel);
  result = await landmarkCase(part10(future), future);
  assert.equal(result.doc.datasetNodes.find((n) => n.tag === '00191001').encodedVr, 'ZZ');
  assert.equal(result.landmarks.pixelOffset, result.landmarks.mainOffset + future.length - pixel.length);
  pixelAt(result.bytes, result.landmarks.pixelOffset);

  // Offsets stay exact after a size-changing edit ahead of Pixel Data.
  Object.assign(find(result.doc.datasetNodes, '00100010'), { value: 'MUCH^LONGER^NAME', status: 'modified' });
  const edited = await writeDicomDocumentWithLayout(result.doc);
  assert.equal(edited.landmarks.pixelOffset, result.landmarks.pixelOffset + 'MUCH^LONGER^NAME'.length - 'NAME'.length);
  pixelAt(edited.bytes, edited.landmarks.pixelOffset);

  const directory = join(
    element('00041200', 'UL', ul(0)), element('00041202', 'UL', ul(0)),
    element('00041220', 'SQ', item(join(element('00041400', 'UL', ul(0)), element('00041420', 'UL', ul(0)),
      element('00041430', 'CS', 'PATIENT'))))
  );
  result = await landmarkCase(part10(directory, { sopClass: DIR }), directory);
  assert.equal(result.landmarks.pixelOffset, null);

  const deflatedInput = part10(deflateRawSync(plain), { syntax: DEFLATED });
  const deflatedDoc = await parse(deflatedInput);
  const deflated = await writeDicomDocumentWithLayout(deflatedDoc);
  assert.equal(deflated.landmarks.deflated, true);
  assert.equal(deflated.landmarks.pixelOffset, null);
  assert.equal(deflated.landmarks.mainOffset, 144 + deflatedInput.readUInt32LE(140));
  assert.deepEqual(inflateRawSync(deflated.bytes.subarray(deflated.landmarks.mainOffset)), plain);
});

test('encodeNodePreviewBytes matches saved charset bytes and padding, and never throws on unencodable text', async () => {
  const text = (value, vr = 'PN', tag = '00100010') => ({ tag, group: parseInt(tag.slice(0, 4), 16),
    element: parseInt(tag.slice(4), 16), vr, value, status: 'modified' });
  const bytesOf = (preview) => Buffer.from(preview.bytes);

  let preview = encodeNodePreviewBytes(text('Zoë'), 'ISO_IR 100');
  assert.deepEqual(bytesOf(preview), hex('5a 6f eb 20'));
  assert.equal(preview.error, null);
  assert.equal(preview.padded, true);
  assert.deepEqual(bytesOf(encodeNodePreviewBytes(text('Zoë'), 'ISO_IR 192')), hex('5a 6f c3 ab'));
  assert.deepEqual(bytesOf(encodeNodePreviewBytes(text('ABC', 'LO', '00081030'), '')), hex('41 42 43 20'));
  assert.deepEqual(bytesOf(encodeNodePreviewBytes(text('1.2.3', 'UI', '00080018'), '')), hex('31 2e 32 2e 33 00'));
  assert.equal(encodeNodePreviewBytes(text('AB', 'LO', '00081030'), '').padded, false);

  assert.deepEqual(bytesOf(encodeNodePreviewBytes(text('1\\513', 'US', '00280010'), '')), hex('01 00 01 02'));
  assert.deepEqual(bytesOf(encodeNodePreviewBytes(text('1\\513', 'US', '00280010'), '', false)), hex('00 01 02 01'));
  assert.deepEqual(bytesOf(encodeNodePreviewBytes(text('-2', 'SL', '00189219'), '')), hex('fe ff ff ff'));
  assert.deepEqual(bytesOf(encodeNodePreviewBytes(text('abc', 'US', '00280010'), '')), Buffer.alloc(0));

  preview = encodeNodePreviewBytes(text('홍길동'), 'ISO_IR 100');
  assert.equal(preview.unencodable, true);
  assert.match(preview.error, /Cannot encode/);
  assert.deepEqual(bytesOf(preview), join(Buffer.from('홍길동', 'utf8'), hex('20')));

  // The preview equals the Value Field the writer actually saves.
  const input = part10(join(element('00080005', 'CS', 'ISO_IR 100'), element('00100010', 'PN', 'A')));
  const doc = await parse(input);
  const name = find(doc.datasetNodes, '00100010');
  Object.assign(name, { value: 'Zoë', status: 'modified' });
  preview = encodeNodePreviewBytes(name, 'ISO_IR 100');
  const saved = Buffer.from(await writeDicomDocument(doc));
  assert.deepEqual(saved.subarray(saved.length - preview.bytes.length), bytesOf(preview));
  assert.equal(saved.readUInt16LE(saved.length - preview.bytes.length - 2), preview.bytes.length);
  assert.deepEqual(bytesOf(encodeNodePreviewBytes(find(doc.datasetNodes, '00080005'), 'ISO_IR 100')), Buffer.from('ISO_IR 100'));
});
