/**
 * DICOM text decoding, including ISO 2022 G0/G1 designation and delimiter resets.
 * Writing supports the default repertoire, UTF-8, and Latin-1.
 */

const SINGLE_BYTE_SETS = [
  ['100', 'A', 'iso-8859-1'],
  ['101', 'B', 'iso-8859-2'],
  ['109', 'C', 'iso-8859-3'],
  ['110', 'D', 'iso-8859-4'],
  ['144', 'L', 'iso-8859-5'],
  ['127', 'G', 'iso-8859-6'],
  ['126', 'F', 'iso-8859-7'],
  ['138', 'H', 'iso-8859-8'],
  ['148', 'M', 'iso-8859-9'],
  ['166', 'T', 'windows-874'],
  ['203', 'b', 'iso-8859-15'],
];

const ASCII = 'ascii';
const JIS_ROMAN = 'jis-roman';
const KATAKANA = 'katakana';
const JIS_208 = 'jis-x-0208';
const JIS_212 = 'jis-x-0212';
/** @type {Map<string, [string, number, string, number]>} */
const ESCAPES = new Map([
  ['(B', ['6', 0, ASCII, 2]],
  ['(J', ['13', 0, JIS_ROMAN, 2]],
  [')I', ['13', 1, KATAKANA, 2]],
  ['$B', ['87', 0, JIS_208, 2]],
  ['$(D', ['159', 0, JIS_212, 3]],
  ['$)C', ['149', 1, 'euc-kr', 3]],
  ['$)A', ['58', 1, 'gbk', 3]],
  ...SINGLE_BYTE_SETS.map(([id, esc, decoder]) => /** @type {[string, [string, number, string, number]]} */ ([`-${esc}`, [id, 1, decoder, 2]])),
]);
const LEGACY_BY_ID = new Map(SINGLE_BYTE_SETS.map(([id, , decoder]) => [id, decoder]));
const EXTENDED_CHARSET_VRS = new Set(['SH', 'LO', 'ST', 'PN', 'LT', 'UT', 'UC']);
const FREE_TEXT_VRS = new Set(['ST', 'LT', 'UT']);
const decoders = new Map();

export function usesSpecificCharacterSet(vr, tag = '') {
  const group = Number.parseInt(tag.slice(0, 4), 16);
  const element = Number.parseInt(tag.slice(4), 16);
  const privateCreator = (group & 1) === 1 && element >= 0x0010 && element <= 0x00ff;
  return EXTENDED_CHARSET_VRS.has(vr) && !privateCreator;
}

function charsetTerms(specificCharacterSet) {
  return (specificCharacterSet || '').split('\\').map((term) => term.trim());
}

function legacyId(term) {
  return /^(?:ISO_IR|ISO 2022 IR) (\d+)$/.exec(term)?.[1] || (term ? null : '6');
}

export function resolveDecoderEncoding(specificCharacterSet) {
  const terms = charsetTerms(specificCharacterSet);
  if (terms.length > 1 || terms[0].startsWith('ISO 2022')) return 'iso-2022';
  const term = terms[0];
  if (term === 'GB18030' || term === 'GBK') return term.toLowerCase();
  const id = legacyId(term);
  if (id === '192') return 'utf-8';
  if (id === '13') return 'jis-x-0201';
  if (id === '149') return 'euc-kr';
  return LEGACY_BY_ID.get(id) ?? (id === '6' ? ASCII : null);
}

function decode(bytes, encoding) {
  let decoder = decoders.get(encoding);
  if (!decoder) {
    decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
    decoders.set(encoding, decoder);
  }
  return decoder.decode(bytes);
}

function decodeIso2022(bytes, vr, terms) {
  const ids = new Set(terms.map(legacyId));
  const first = legacyId(terms[0]);
  if (first !== '6' && first !== '13' && !LEGACY_BY_ID.has(first)) {
    throw new Error('Unsupported initial ISO 2022 repertoire.');
  }
  const initialG0 = first === '13' ? JIS_ROMAN : ASCII;
  const initialG1 = first === '13' ? KATAKANA : LEGACY_BY_ID.get(first);
  let g0 = initialG0;
  let g1 = initialG1;
  const parts = [];

  for (let i = 0; i < bytes.length;) {
    const byte = bytes[i];
    if (byte === 0x1b) {
      const prefix = String.fromCharCode(bytes[i + 1], bytes[i + 2]);
      const key = prefix === '$(' || prefix === '$)' ? prefix + String.fromCharCode(bytes[i + 3]) : prefix;
      const designation = ESCAPES.get(key);
      if (!designation || terms.length < 2 || (designation[0] !== '6' && !ids.has(designation[0]))) {
        throw new Error('Invalid or undeclared ISO 2022 designation.');
      }
      const [, slot, encoding, size] = designation;
      if (slot === 0) g0 = encoding;
      else g1 = encoding;
      i += size + 1;
      continue;
    }

    if (byte < 0x20 || byte === 0x20 || (byte < 0x80 && g0 === initialG0 &&
        ((byte === 0x5c && !FREE_TEXT_VRS.has(vr)) || (vr === 'PN' && (byte === 0x5e || byte === 0x3d))))) {
      parts.push(String.fromCharCode(byte));
      if (byte !== 0x20) {
        g0 = initialG0;
        g1 = initialG1;
      }
      i++;
      continue;
    }

    const encoding = byte < 0x80 ? g0 : g1;
    if (!encoding || byte === 0x7f || (byte >= 0x80 && byte < 0xa0)) {
      throw new Error('Byte outside the active character repertoire.');
    }
    if (encoding === ASCII || encoding === JIS_ROMAN) {
      const start = i++;
      while (i < bytes.length && bytes[i] >= 0x20 && bytes[i] < 0x7f &&
          (FREE_TEXT_VRS.has(vr) || bytes[i] !== 0x5c) &&
          (vr !== 'PN' || (bytes[i] !== 0x5e && bytes[i] !== 0x3d))) i++;
      let text = decode(bytes.subarray(start, i), 'utf-8');
      // Keep the VM separator as "\"; 05/12 is a Yen sign in Roman free text.
      if (encoding === JIS_ROMAN) text = text.replace(/~/g, '\u203e').replace(/\\/g, '\u00a5');
      parts.push(text);
    } else if (encoding === KATAKANA) {
      if (byte < 0xa1 || byte > 0xdf) throw new Error('Invalid JIS X 0201 Katakana byte.');
      parts.push(String.fromCharCode(0xff61 + byte - 0xa1));
      i++;
    } else if (encoding === JIS_208 || encoding === JIS_212 || encoding === 'euc-kr' || encoding === 'gbk') {
      const trail = bytes[i + 1];
      const japanese = byte < 0x80;
      const min = japanese ? 0x21 : 0xa1;
      const max = japanese ? 0x7e : 0xfe;
      if (byte < min || byte > max || trail === undefined || trail < min || trail > max) {
        throw new Error('Incomplete or invalid ISO 2022 character.');
      }
      const pair = japanese ? [byte | 0x80, trail | 0x80] : [byte, trail];
      if (encoding === JIS_212) pair.unshift(0x8f);
      parts.push(decode(Uint8Array.from(pair), japanese ? 'euc-jp' : encoding));
      i += 2;
    } else {
      const start = i++;
      while (i < bytes.length && bytes[i] >= 0xa0) i++;
      parts.push(decode(bytes.subarray(start, i), encoding));
    }
  }
  return parts.join('');
}

function hasInvalidControls(value, vr) {
  return FREE_TEXT_VRS.has(vr)
    ? /[\x00-\x08\x0B\x0E-\x1F\x7F-\x9F]/.test(value)
    : /[\x00-\x1F\x7F-\x9F]/.test(value);
}

export function isValidDicomUri(value) {
  return /^(?:[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=-]|%[0-9a-fA-F]{2})*$/.test(value.replace(/ +$/, ''));
}

function stripEscapeSequences(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x1b) {
      let j = i + 1;
      while (j < bytes.length && bytes[j] >= 0x20 && bytes[j] <= 0x2f) j++;
      if (j > i + 1 && j < bytes.length && bytes[j] >= 0x30 && bytes[j] <= 0x7e) {
        i = j;
        continue;
      }
    }
    out.push(bytes[i]);
  }
  return Uint8Array.from(out);
}

/**
 * Best-effort decoding for text that violates its declared repertoire (e.g. a single-valued
 * "ISO 2022 IR 149", or Korean/Japanese text that is not re-designated after "^"/"="). Honour the
 * declared character set like earlier releases did instead of reinterpreting the bytes as UTF-8.
 */
function lenientDecode(slice, encoding, terms) {
  const ids = terms.map(legacyId);
  let label = null;
  let input = slice;
  if (ids.includes('87') || ids.includes('159')) {
    label = 'iso-2022-jp';
  } else {
    if (ids.includes('149')) label = 'euc-kr';
    else if (ids.includes('58')) label = 'gbk';
    else if (ids.includes('13')) label = 'shift_jis';
    else if (encoding && encoding !== ASCII && encoding !== 'iso-2022') label = encoding;
    else label = ids.map((id) => LEGACY_BY_ID.get(id)).find(Boolean) || 'utf-8';
    input = stripEscapeSequences(slice);
  }
  try {
    return new TextDecoder(label, { ignoreBOM: true }).decode(input);
  } catch {
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(slice);
  }
}

/**
 * How text with non-ASCII bytes is shown when the dataset declares no extended character set
 * (no (0008,0005), or only ISO_IR 6). Such files are non-conformant but common: many devices write
 * console or HIS text in a local encoding without declaring it.
 *  - 'auto': strict UTF-8, else strict EUC-KR (KS X 1001 pairs that decode to Hangul/Hanja), else none
 *  - 'euc-kr' / 'latin1': strict UTF-8, else read the bytes in that encoding
 *  - 'none': no guess (the bytes are shown as undecodable)
 * A guess only changes what is displayed; untouched values keep their original bytes on save.
 */
export const UNDECLARED_CHARSET_MODES = ['auto', 'euc-kr', 'latin1', 'none'];
export const GUESSED_CHARSET_LABELS = { 'utf-8': 'UTF-8', 'euc-kr': 'EUC-KR', latin1: 'Latin-1' };
let undeclaredCharsetMode = 'auto';

export function getUndeclaredCharsetMode() {
  return undeclaredCharsetMode;
}

export function setUndeclaredCharsetMode(mode) {
  if (UNDECLARED_CHARSET_MODES.includes(mode)) undeclaredCharsetMode = mode;
}

// Only the KS X 1001 (EUC-KR proper) code space: both bytes 0xA1-0xFE. The CP949/UHC extension is
// excluded because it also accepts Latin-1 letters followed by ASCII (e.g. "é" + "t").
function isKsX1001Shaped(bytes) {
  let pairs = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte < 0x80) continue;
    const trail = bytes[i + 1];
    if (byte < 0xa1 || byte > 0xfe || trail === undefined || trail < 0xa1 || trail > 0xfe) return false;
    pairs++;
    i++;
  }
  return pairs > 0;
}

// Hangul syllables and compatibility jamo, CJK ideographs (Hanja), fullwidth forms and the common
// KS X 1001 punctuation; anything else from a "Korean" decode suggests the bytes were not EUC-KR.
const KOREAN_TEXT = /^[\x00-\x7f\u3000-\u303f\u3131-\u318e\uac00-\ud7a3\u4e00-\u9fff\uf900-\ufaff\uff01-\uff5e\u00b7]*$/u;

function guessUndeclaredText(slice, vr) {
  const mode = undeclaredCharsetMode;
  if (mode === 'none') return null;
  const tryDecode = (encoding, fatal) => {
    try {
      const value = fatal ? decode(slice, encoding) : new TextDecoder(encoding, { ignoreBOM: true }).decode(slice);
      return hasInvalidControls(value, vr) ? null : value;
    } catch {
      return null;
    }
  };
  // Valid UTF-8 is unambiguous in practice (legacy multibyte text almost never forms it), so it wins
  // in every mode; the chosen encoding is the fallback for everything else.
  const utf8 = tryDecode('utf-8', true);
  if (utf8 !== null) return { value: utf8, charset: 'utf-8' };
  if (mode === 'euc-kr' || mode === 'latin1') {
    const value = tryDecode(mode === 'latin1' ? 'windows-1252' : 'euc-kr', false);
    return value === null ? null : { value, charset: mode };
  }
  if (isKsX1001Shaped(slice)) {
    const korean = tryDecode('euc-kr', true);
    if (korean !== null && KOREAN_TEXT.test(korean)) return { value: korean, charset: 'euc-kr' };
  }
  return null;
}

/**
 * @returns {{ value: string, charsetError: boolean, guessedCharset?: string }} `guessedCharset` is set
 *   when undeclared non-ASCII text was shown through a guess ('utf-8', 'euc-kr' or 'latin1').
 */
export function decodeDicomText(bytes, vr, specificCharacterSet, tag = '') {
  if (!bytes?.length) return { value: '', charsetError: false };
  // Trailing NULs are UI padding per PS3.5, but many writers also NUL-pad other string VRs.
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  const slice = bytes.subarray(0, end);
  const terms = usesSpecificCharacterSet(vr, tag) ? charsetTerms(specificCharacterSet) : [''];
  const encoding = resolveDecoderEncoding(terms.join('\\'));
  let value;
  let charsetError = false;
  try {
    if (encoding === ASCII) {
      if (slice.some((byte) => byte > 0x7f)) throw new Error('Byte outside the default repertoire.');
      value = decode(slice, 'utf-8');
    } else if (encoding === 'iso-2022' || encoding === 'jis-x-0201') {
      value = decodeIso2022(slice, vr, terms);
    } else {
      if (!encoding || (LEGACY_BY_ID.has(legacyId(terms[0])) && slice.some((b) => b >= 0x80 && b < 0xa0))) {
        throw new Error('Unsupported or invalid character repertoire.');
      }
      value = decode(slice, encoding);
    }
    charsetError = hasInvalidControls(value, vr);
    if (charsetError && slice.includes(0x1b)) value = lenientDecode(slice, encoding, terms);
  } catch {
    charsetError = true;
    value = lenientDecode(slice, encoding, terms);
    if (encoding === ASCII && terms[0] !== undefined && usesSpecificCharacterSet(vr, tag)) {
      const guess = guessUndeclaredText(slice, vr);
      if (guess) {
        value = FREE_TEXT_VRS.has(vr) ? guess.value : guess.value.replace(/ +$/, '');
        return { value, charsetError, guessedCharset: guess.charset };
      }
    }
  }
  if (!FREE_TEXT_VRS.has(vr)) value = value.replace(/ +$/, '');
  return { value, charsetError };
}

/**
 * Whether a text element still carries original bytes that could not be decoded with its
 * SpecificCharacterSet (e.g. EUC-KR or UTF-8 bytes in a file with no (0008,0005)) and has not been
 * edited. Such bytes are written back unchanged even if the dataset's character set changes.
 * @param {object} node
 * @returns {boolean}
 */
export function keepsUndecodableRawText(node) {
  return Boolean(node?.charsetError) && node.rawBytes instanceof Uint8Array && !node.isBinary &&
    node.value === node.originalValue;
}

export function decodeDicomString(bytes, vr, specificCharacterSet, tag = '') {
  return decodeDicomText(bytes, vr, specificCharacterSet, tag).value;
}

/** Return the reason an edited value cannot be encoded, without allocating its bytes. */
export function dicomStringEncodingError(value, vr, specificCharacterSet = '', tag = '') {
  const str = value ?? '';
  if (hasInvalidControls(str, vr) || /[\uD800-\uDFFF]/u.test(str)) return `Invalid character for VR ${vr}.`;
  if (vr === 'UR' && !isValidDicomUri(str)) return 'URI characters outside RFC 3986 must be percent-encoded.';
  const usesCharset = usesSpecificCharacterSet(vr, tag);
  if (usesCharset && legacyId(charsetTerms(specificCharacterSet)[0]) === '13' &&
      (str.includes('~') || (FREE_TEXT_VRS.has(vr) && str.includes('\\')))) {
    return 'Cannot encode this text with SpecificCharacterSet ISO-IR 13 without changing its meaning.';
  }
  if (!hasNonAscii(str)) return null;
  if (!usesCharset) return `VR ${vr} requires the DICOM default character repertoire.`;
  const charset = specificCharacterSet.trim();
  if (charset === 'ISO_IR 192' || (isLatin1Charset(charset) && !hasNonLatin1(str))) return null;
  return `Cannot encode text with SpecificCharacterSet ${charset || '(default)'}. Set it to ISO_IR 192 (UTF-8) to save Unicode text.`;
}

function isLatin1Charset(charset) {
  return charset === 'ISO_IR 100' || charset === 'ISO 2022 IR 100';
}

export function encodeDicomString(value, vr, specificCharacterSet = '', tag = '') {
  const str = value ?? '';
  const error = dicomStringEncodingError(str, vr, specificCharacterSet, tag);
  if (error) throw new Error(error);
  if (isLatin1Charset(specificCharacterSet.trim()) && hasNonAscii(str)) {
    return Uint8Array.from(str, (char) => char.charCodeAt(0));
  }
  return new TextEncoder().encode(str);
}

export function hasNonAscii(str) {
  return /[^\x00-\x7F]/.test(str || '');
}

export function hasNonLatin1(str) {
  return /[^\x00-\xFF]/.test(str || '');
}

export function isUtf8Charset(specificCharacterSet) {
  return charsetTerms(specificCharacterSet).includes('ISO_IR 192');
}
