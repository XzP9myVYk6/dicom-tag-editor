/**
 * Tiny Explicit VR Little Endian Part 10 writer for browser tests (synthetic data only).
 */
const enc = new TextEncoder();
const LONG_VRS = new Set(['OB', 'OW', 'SQ', 'UN', 'UT', 'UC', 'UR', 'OF', 'OD', 'OL', 'OV']);

function element(group, elem, vr, value) {
  const long = LONG_VRS.has(vr);
  const header = new DataView(new ArrayBuffer(long ? 12 : 8));
  header.setUint16(0, group, true);
  header.setUint16(2, elem, true);
  header.setUint8(4, vr.charCodeAt(0));
  header.setUint8(5, vr.charCodeAt(1));
  if (long) header.setUint32(8, value === null ? 0xffffffff : value.length, true);
  else header.setUint16(6, value.length, true);
  return value === null ? [new Uint8Array(header.buffer)] : [new Uint8Array(header.buffer), value];
}

function text(value, pad = 0x20) {
  const bytes = enc.encode(value);
  if (bytes.length % 2 === 0) return bytes;
  const out = new Uint8Array(bytes.length + 1);
  out.set(bytes);
  out[bytes.length] = pad;
  return out;
}

const uid = (value) => text(value, 0x00);
const us = (n) => new Uint8Array([n & 255, n >> 8]);

function delimiter(group, elem, length = 0) {
  const view = new DataView(new ArrayBuffer(8));
  view.setUint16(0, group, true);
  view.setUint16(2, elem, true);
  view.setUint32(4, length, true);
  return new Uint8Array(view.buffer);
}

function part10(transferSyntaxUid, datasetChunks) {
  const meta = [
    ...element(0x0002, 0x0001, 'OB', new Uint8Array([0, 1])),
    ...element(0x0002, 0x0002, 'UI', uid('1.2.840.10008.5.1.4.1.1.2')),
    ...element(0x0002, 0x0003, 'UI', uid('1.2.826.0.1.3680043.8.498.1')),
    ...element(0x0002, 0x0010, 'UI', uid(transferSyntaxUid)),
    ...element(0x0002, 0x0012, 'UI', uid('1.2.826.0.1.3680043.8.498')),
  ];
  const metaLength = meta.reduce((sum, c) => sum + c.length, 0);
  const groupLength = new Uint8Array(4);
  new DataView(groupLength.buffer).setUint32(0, metaLength, true);
  const chunks = [new Uint8Array(128), enc.encode('DICM'), ...element(0x0002, 0x0000, 'UL', groupLength), ...meta, ...datasetChunks];
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return Buffer.from(out.buffer);
}

function commonHeader() {
  return [
    ...element(0x0008, 0x0016, 'UI', uid('1.2.840.10008.5.1.4.1.1.2')),
    ...element(0x0008, 0x0018, 'UI', uid('1.2.826.0.1.3680043.8.498.1')),
    ...element(0x0008, 0x0060, 'CS', text('CT')),
    ...element(0x0010, 0x0010, 'PN', text('E2E^SYNTHETIC')),
  ];
}

/** Enhanced multi-frame style file: one per-frame functional group item per frame (9 tags each). */
export function largeFunctionalGroupsFile(frames) {
  const chunks = [...commonHeader(), ...element(0x0028, 0x0008, 'IS', text(String(frames)))];
  chunks.push(...element(0x5200, 0x9230, 'SQ', null));
  for (let i = 0; i < frames; i++) {
    chunks.push(delimiter(0xfffe, 0xe000, 0xffffffff));
    for (let k = 0; k < 8; k++) chunks.push(...element(0x0020, 0x9000 + k * 2, 'LO', text(`value ${i}_${k}`)));
    chunks.push(...element(0x0020, 0x0032, 'DS', text(`${i}\\${i}\\${i}`)));
    chunks.push(delimiter(0xfffe, 0xe00d));
  }
  chunks.push(delimiter(0xfffe, 0xe0dd));
  return part10('1.2.840.10008.1.2.1', chunks);
}

/** Single-frame encapsulated file wrapping one compressed codestream. */
export function encapsulatedFile(transferSyntaxUid, codestream, { rows, cols, bits, signed, samples = 1, photometric = 'MONOCHROME2' }) {
  const fragment = codestream.length % 2 ? Buffer.concat([codestream, Buffer.from([0])]) : codestream;
  const chunks = [
    ...commonHeader(),
    ...element(0x0028, 0x0002, 'US', us(samples)),
    ...element(0x0028, 0x0004, 'CS', text(photometric)),
    ...element(0x0028, 0x0010, 'US', us(rows)),
    ...element(0x0028, 0x0011, 'US', us(cols)),
    ...element(0x0028, 0x0100, 'US', us(bits)),
    ...element(0x0028, 0x0101, 'US', us(bits)),
    ...element(0x0028, 0x0102, 'US', us(bits - 1)),
    ...element(0x0028, 0x0103, 'US', us(signed ? 1 : 0)),
    ...element(0x7fe0, 0x0010, 'OB', null),
    delimiter(0xfffe, 0xe000, 0),
    delimiter(0xfffe, 0xe000, fragment.length),
    new Uint8Array(fragment),
    delimiter(0xfffe, 0xe0dd),
  ];
  return part10(transferSyntaxUid, chunks);
}

/** No (0008,0005), with the patient name written in EUC-KR bytes (홍^길동), as some devices do. */
export function undeclaredEucKrFile() {
  const eucKr = Uint8Array.from([0xc8, 0xab, 0x5e, 0xb1, 0xe6, 0xb5, 0xbf, 0x20]);
  return part10('1.2.840.10008.1.2.1', [
    ...element(0x0008, 0x0016, 'UI', uid('1.2.840.10008.5.1.4.1.1.7')),
    ...element(0x0008, 0x0018, 'UI', uid('1.2.826.0.1.3680043.8.498.1')),
    ...element(0x0008, 0x0060, 'CS', text('OT')),
    ...element(0x0010, 0x0010, 'PN', eucKr),
    ...element(0x0010, 0x0020, 'LO', text('ID1')),
  ]);
}
