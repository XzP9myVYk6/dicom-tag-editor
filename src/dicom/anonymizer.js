import { isValidDicomDateTime, parseDicomCalendarDate } from './calendar.js';
import { formatTag, lookupTag } from './dictionary.js';
import { getReadOnlyTagMessage, isMediaStorageSopClassSynced } from './documentSession.js';
import { genNodeId } from './parser.js';
import { generateDicomUid, isWellKnownDicomUid } from './uid.js';
import { validateVrValue } from './vrSpec.js';

/**
 * DICOM PS3.15 Annex E (Table E.1-1) PHI / Confidentiality tag metadata,
 * anonymization profile presets (Basic / HIPAA / Teaching), and UTC Date Shifting helpers.
 */

/**
 * Core PHI & identifying DICOM tags mapped to PS3.15 Table E.1-1 Basic Profile action codes:
 *  - 'Z': Replace with zero-length value (or dummy)
 *  - 'D': Replace with non-zero dummy value
 *  - 'X': Remove
 *  - 'U': Replace with new UID
 *  - 'Z/D': Replace with zero-length or dummy
 *  - 'X/Z': Remove or zero-length
 */
const COMMON_REMOVALS = [
  ['00101002', 'OtherPatientIDsSequence', 'patient'],
  ['00102150', 'CountryOfResidence', 'patient'],
  ['00102152', 'RegionOfResidence', 'patient'],
  ['00102154', 'PatientTelephoneNumbers', 'patient'],
  ['00102155', 'PatientTelecomInformation', 'patient'],
  ['00102297', 'ResponsiblePerson', 'patient'],
  ['00102299', 'ResponsibleOrganization', 'patient'],
  ['00380010', 'AdmissionID', 'order'],
  ['00080096', 'ReferringPhysicianIdentificationSequence', 'staff'],
  ['0008009D', 'ConsultingPhysicianIdentificationSequence', 'staff'],
  ['00081049', 'PhysiciansOfRecordIdentificationSequence', 'staff'],
  ['00081052', 'PerformingPhysicianIdentificationSequence', 'staff'],
  ['00081062', 'PhysiciansReadingStudyIdentificationSequence', 'staff'],
  ['00081072', 'OperatorIdentificationSequence', 'staff'],
  ['0040A078', 'AuthorObserverSequence', 'staff'],
  ['0040A07C', 'CustodialOrganizationSequence', 'institution'],
  ['00880200', 'IconImageSequence', 'clinical'],
  ['04000561', 'OriginalAttributesSequence', 'clinical'],
  ['FFFAFFFA', 'DigitalSignaturesSequence', 'clinical'],
  ['FFFCFFFC', 'DataSetTrailingPadding', 'clinical'],
];

export const PHI_TAG_MAP = {
  // Patient Identity
  '00100010': { label: 'PatientName', action: 'Z', category: 'patient', replacement: 'ANONYMOUS' },
  '00100020': { label: 'PatientID', action: 'Z', category: 'patient', replacement: 'ANON-0000' },
  '00100021': { label: 'IssuerOfPatientID', action: 'X', category: 'patient', replacement: '' },
  '00100030': { label: 'PatientBirthDate', action: 'Z', category: 'patient', replacement: '' },
  '00100032': { label: 'PatientBirthTime', action: 'X', category: 'patient', replacement: '' },
  '00100040': { label: 'PatientSex', action: 'Z', category: 'patient', replacement: '' },
  '00101000': { label: 'OtherPatientIDs', action: 'X', category: 'patient', replacement: '' },
  '00101001': { label: 'OtherPatientNames', action: 'X', category: 'patient', replacement: '' },
  '00101005': { label: 'PatientBirthName', action: 'X', category: 'patient', replacement: '' },
  '00101010': { label: 'PatientAge', action: 'X', category: 'patient', replacement: '' },
  '00101020': { label: 'PatientSize', action: 'X', category: 'patient', replacement: '' },
  '00101030': { label: 'PatientWeight', action: 'X', category: 'patient', replacement: '' },
  '00101040': { label: 'PatientAddress', action: 'X', category: 'patient', replacement: '' },
  '00101060': { label: 'PatientMotherBirthName', action: 'X', category: 'patient', replacement: '' },
  '00102160': { label: 'EthnicGroup', action: 'X', category: 'patient', replacement: '' },
  '00102180': { label: 'Occupation', action: 'X', category: 'patient', replacement: '' },
  '001021B0': { label: 'AdditionalPatientHistory', action: 'X', category: 'patient', replacement: '' },
  '00104000': { label: 'PatientComments', action: 'X', category: 'patient', replacement: '' },

  // Institution & Location
  '00080080': { label: 'InstitutionName', action: 'X/Z/D', category: 'institution', replacement: 'ANONYMIZED' },
  '00080081': { label: 'InstitutionAddress', action: 'X', category: 'institution', replacement: '' },
  '00080082': { label: 'InstitutionCodeSequence', action: 'X/Z/D', category: 'institution', replacement: '' },
  '00081040': { label: 'InstitutionalDepartmentName', action: 'X', category: 'institution', replacement: '' },
  '00321020': { label: 'ScheduledStudyLocation', action: 'X', category: 'institution', replacement: '' },
  '00380300': { label: 'CurrentPatientLocation', action: 'X', category: 'institution', replacement: '' },

  // Physicians & Operators
  '00080090': { label: 'ReferringPhysicianName', action: 'Z', category: 'staff', replacement: '' },
  '00080092': { label: 'ReferringPhysicianAddress', action: 'X', category: 'staff', replacement: '' },
  '00080094': { label: 'ReferringPhysicianTelephoneNumbers', action: 'X', category: 'staff', replacement: '' },
  '00081048': { label: 'PhysicianOfRecord', action: 'X', category: 'staff', replacement: '' },
  '00081050': { label: 'PerformingPhysicianName', action: 'X', category: 'staff', replacement: '' },
  '00081060': { label: 'NameOfPhysiciansReadingStudy', action: 'X', category: 'staff', replacement: '' },
  '00081070': { label: 'OperatorsName', action: 'X/Z/D', category: 'staff', replacement: '' },
  '0040A123': { label: 'PersonName', action: 'D', category: 'staff', replacement: 'ANONYMOUS' },
  '0040A075': { label: 'VerifyingObserverName', action: 'D', category: 'staff', replacement: 'ANONYMOUS' },

  // Study / Accession / Order Identifiers
  '00080050': { label: 'AccessionNumber', action: 'Z', category: 'order', replacement: '' },
  '00200010': { label: 'StudyID', action: 'Z', category: 'order', replacement: '' },
  '00321060': { label: 'RequestedProcedureDescription', action: 'X', category: 'clinical', replacement: '' },
  '00081030': { label: 'StudyDescription', action: 'X', category: 'clinical', replacement: '' },
  '0008103E': { label: 'SeriesDescription', action: 'X', category: 'clinical', replacement: '' },
  '00181030': { label: 'ProtocolName', action: 'X', category: 'clinical', replacement: '' },
  '00204000': { label: 'ImageComments', action: 'X', category: 'clinical', replacement: '' },

  // Equipment / Network Identifiers
  '00020016': { label: 'SourceApplicationEntityTitle', action: 'X', category: 'device', replacement: '' },
  '00020017': { label: 'SendingApplicationEntityTitle', action: 'X', category: 'device', replacement: '' },
  '00020018': { label: 'ReceivingApplicationEntityTitle', action: 'X', category: 'device', replacement: '' },
  '00020026': { label: 'SourcePresentationAddress', action: 'X', category: 'device', replacement: '' },
  '00020027': { label: 'SendingPresentationAddress', action: 'X', category: 'device', replacement: '' },
  '00020028': { label: 'ReceivingPresentationAddress', action: 'X', category: 'device', replacement: '' },
  '00020100': { label: 'PrivateInformationCreatorUID', action: 'X', category: 'device', replacement: '' },
  '00020102': { label: 'PrivateInformation', action: 'X', category: 'device', replacement: '' },
  '00081010': { label: 'StationName', action: 'X/Z/D', category: 'device', replacement: '' },
  '00181000': { label: 'DeviceSerialNumber', action: 'X/Z/D', category: 'device', replacement: '' },
  '00181004': { label: 'PlateID', action: 'X', category: 'device', replacement: '' },
  '00181007': { label: 'CassetteID', action: 'X', category: 'device', replacement: '' },
  '00181008': { label: 'GantryID', action: 'X', category: 'device', replacement: '' },

  // Dates & Times (HIPAA identifiers)
  '00080020': { label: 'StudyDate', action: 'Z', category: 'dates', replacement: '' },
  '00080021': { label: 'SeriesDate', action: 'X/D', category: 'dates', replacement: '' },
  '00080022': { label: 'AcquisitionDate', action: 'X/Z', category: 'dates', replacement: '' },
  '00080023': { label: 'ContentDate', action: 'Z/D', category: 'dates', replacement: '' },
  '0008002A': { label: 'AcquisitionDateTime', action: 'X/Z/D', category: 'dates', replacement: '' },
  '00080030': { label: 'StudyTime', action: 'Z', category: 'dates', replacement: '' },
  '00080031': { label: 'SeriesTime', action: 'X/D', category: 'dates', replacement: '' },
  '00080032': { label: 'AcquisitionTime', action: 'X/Z', category: 'dates', replacement: '' },
  '00080033': { label: 'ContentTime', action: 'Z/D', category: 'dates', replacement: '' },
  '00400244': { label: 'PerformedProcedureStepStartDate', action: 'X', category: 'dates', replacement: '' },
  '00400245': { label: 'PerformedProcedureStepStartTime', action: 'X', category: 'dates', replacement: '' },
  '00400250': { label: 'PerformedProcedureStepEndDate', action: 'X', category: 'dates', replacement: '' },
  '0040A030': { label: 'VerificationDateTime', action: 'D', category: 'dates', replacement: '' },

  // Instance & Study UIDs
  '00020003': { label: 'MediaStorageSOPInstanceUID', action: 'U', category: 'uid', replacement: '' },
  '00080018': { label: 'SOPInstanceUID', action: 'U', category: 'uid', replacement: '' },
  '00080017': { label: 'AcquisitionUID', action: 'U', category: 'uid', replacement: '' },
  '00083010': { label: 'IrradiationEventUID', action: 'U', category: 'uid', replacement: '' },
  '00081155': { label: 'ReferencedSOPInstanceUID', action: 'U', category: 'uid', replacement: '' },
  '0020000D': { label: 'StudyInstanceUID', action: 'U', category: 'uid', replacement: '' },
  '0020000E': { label: 'SeriesInstanceUID', action: 'U', category: 'uid', replacement: '' },
  '00200052': { label: 'FrameOfReferenceUID', action: 'U', category: 'uid', replacement: '' },
  '30060024': { label: 'ReferencedFrameOfReferenceUID', action: 'U', category: 'uid', replacement: '' },
  '00420011': { label: 'EncapsulatedDocument', action: 'D', category: 'clinical', replacement: '' },
  ...Object.fromEntries(COMMON_REMOVALS.map(([tag, label, category]) => [
    tag, { label, action: 'X', category, replacement: '' },
  ])),
};

const ALL_PROFILES = ['basic', 'hipaa', 'teaching'];

/**
 * Editable anonymization preset tag list shown in the Anonymize modal.
 */
export const ANONYMIZE_PRESET_TAGS = [
  { tag: '00100010', label: 'PatientName', replacement: 'ANONYMOUS', profiles: ['basic', 'hipaa', 'teaching'] },
  { tag: '00100020', label: 'PatientID', replacement: 'ANON-0000', profiles: ['basic', 'hipaa', 'teaching'] },
  { tag: '00100030', label: 'PatientBirthDate', replacement: '', profiles: ['basic', 'hipaa', 'teaching'] },
  { tag: '00100040', label: 'PatientSex', replacement: '', profiles: ['basic', 'hipaa'] },
  { tag: '00101010', label: 'PatientAge', replacement: '', profiles: ['basic', 'hipaa'] },
  { tag: '00101040', label: 'PatientAddress', replacement: '', profiles: ['basic', 'hipaa', 'teaching'] },
  { tag: '00104000', label: 'PatientComments', replacement: '', profiles: ['basic', 'hipaa', 'teaching'] },
  { tag: '00080050', label: 'AccessionNumber', replacement: '', profiles: ['basic', 'hipaa', 'teaching'] },
  { tag: '00080080', label: 'InstitutionName', replacement: 'ANONYMIZED', profiles: ['basic', 'hipaa', 'teaching'] },
  { tag: '00080081', label: 'InstitutionAddress', replacement: '', profiles: ['basic', 'hipaa', 'teaching'] },
  { tag: '00080090', label: 'ReferringPhysicianName', replacement: '', profiles: ['basic', 'hipaa', 'teaching'] },
  { tag: '00081050', label: 'PerformingPhysicianName', replacement: '', profiles: ['basic', 'hipaa', 'teaching'] },
  { tag: '00081070', label: 'OperatorsName', replacement: '', profiles: ['basic', 'hipaa', 'teaching'] },
  { tag: '0040A123', label: 'PersonName (SR)', replacement: 'ANONYMOUS', profiles: ['basic', 'hipaa', 'teaching'] },
  { tag: '00081030', label: 'StudyDescription', replacement: '', profiles: ['hipaa'] },
  { tag: '0008103E', label: 'SeriesDescription', replacement: '', profiles: ['hipaa'] },
  { tag: '00181000', label: 'DeviceSerialNumber', replacement: '', profiles: ['basic', 'hipaa'] },
  { tag: '00081010', label: 'StationName', replacement: '', profiles: ['hipaa'] },
  ...['00100021', '00100032', '00101000', '00101001', '00101005', '00101060', '001021B0', '00080082',
    ...COMMON_REMOVALS.map(([tag]) => tag), '00420011'].map((tag) => ({
    tag, label: PHI_TAG_MAP[tag].label, replacement: '', profiles: ALL_PROFILES, action: 'remove',
  })),
];

export const ANONYMIZE_PROFILES = {
  basic: {
    id: 'basic',
    methodText: 'Basic de-identification (partial, PS3.15-based)',
    markDeidentified: true,
    stripPrivate: true,
    regenerateUids: true,
    shiftDates: false,
    dateShiftDays: -365,
  },
  hipaa: {
    id: 'hipaa',
    methodText: 'Expanded de-identification (partial, with date shift)',
    markDeidentified: true,
    stripPrivate: true,
    regenerateUids: true,
    shiftDates: true,
    dateShiftDays: -365,
  },
  teaching: {
    id: 'teaching',
    methodText: 'Teaching de-identification (partial, descriptions retained)',
    markDeidentified: true,
    stripPrivate: false,
    regenerateUids: true,
    shiftDates: false,
    dateShiftDays: -365,
  },
};

/**
 * Return PS3.15 PHI metadata for a normalized 8-char uppercase hex tag, or null.
 * @param {string} hexTag
 */
export function getPhiTagInfo(hexTag) {
  return PHI_TAG_MAP[String(hexTag || '').toUpperCase()] || null;
}

/**
 * Determine whether a live node is a PHI-bearing attribute.
 * @param {any} node
 */
export function isPhiNode(node) {
  if (!node || node.status === 'deleted') return false;
  return Boolean(PHI_TAG_MAP[node.tag]);
}

/**
 * Shift a DICOM DA (YYYYMMDD) or DT (YYYYMMDDHHMMSS.FFFFFF&ZZXX) value by integer days in UTC.
 * Preserves time/fractional seconds/timezone suffix on DT and handles multi-valued backslash strings.
 * Leaves invalid, partial, or out-of-range components untouched and reports them
 * through the optional callback.
 * @param {string} value
 * @param {string} vr
 * @param {number} days
 * @param {(component: string, reason: string) => void} [onSkipped]
 */
export function shiftDicomDateValue(value, vr, days, onSkipped) {
  if (!value || (vr !== 'DA' && vr !== 'DT') || !Number.isFinite(days) || days === 0) return value;
  const delta = Math.trunc(days);
  if (delta === 0) return value;

  const shiftSingle = (part) => {
    const trimmed = part.trim();
    if (!trimmed) return part;
    const valid = vr === 'DA' ? /^\d{8}$/.test(trimmed) : isValidDicomDateTime(trimmed);
    const m = /^(\d{4})(\d{2})(\d{2})(.*)$/.exec(trimmed);
    if (!valid || !m) {
      onSkipped?.(part, valid ? 'partial' : 'invalid');
      return part;
    }
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const suffix = m[4] || '';
    if (vr === 'DT' && suffix.slice(4, 6) === '60') {
      onSkipped?.(part, 'leap-second');
      return part;
    }
    const dt = parseDicomCalendarDate(y, mo, d);
    if (!dt) {
      onSkipped?.(part, 'invalid');
      return part;
    }
    dt.setUTCDate(dt.getUTCDate() + delta);
    const year = dt.getUTCFullYear();
    if (!Number.isInteger(year) || year < 1 || year > 9999) {
      onSkipped?.(part, 'out-of-range');
      return part;
    }
    const ny = String(year).padStart(4, '0');
    const nm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const nd = String(dt.getUTCDate()).padStart(2, '0');
    return `${ny}${nm}${nd}${vr === 'DT' ? suffix : ''}`;
  };

  return String(value).split('\\').map(shiftSingle).join('\\');
}

// The planner and Part 10 writer remove the same identifying File Meta Information.
export const DEIDENTIFIED_META_TAGS = new Set(
  Object.keys(PHI_TAG_MAP).filter((tag) => tag.startsWith('0002') && PHI_TAG_MAP[tag].action === 'X')
);

const savedDeidentified = new WeakMap();

export function markAnonymizationSaved(doc) {
  savedDeidentified.set(doc, Boolean(doc.deidentified));
  doc.deidentificationChanged = false;
}

export { isMediaStorageSopClassSynced, getReadOnlyTagMessage as getDicomReadOnlyTagMessage };

// UIDs that name standard/external definitions (classes, transfer syntaxes, coding schemes, mapping
// resources, context groups) rather than this instance; remapping them would break their meaning.
const PRESERVED_UID_TAGS = new Set([
  '00020010', '00020012', '0008010C', '0008010D', '00080117', '00080118', '00041510', '00041512',
]);
const PRESERVED_UID_KEYWORD_RE =
  /SOPClass|ClassUID|TransferSyntaxUID|CodingSchemeUID|MappingResourceUID|ContextUID|ContextGroupExtensionCreatorUID/;

export function isPreservedUidNode(node) {
  return PRESERVED_UID_TAGS.has(node?.tag) || PRESERVED_UID_KEYWORD_RE.test(node?.keyword || '');
}

// Text VRs an Explicit UN element may safely be re-encoded into when its dictionary VR is known.
const TEXT_REENCODE_VRS = new Set([
  'AE', 'AS', 'CS', 'DA', 'DS', 'DT', 'IS', 'LO', 'LT', 'PN', 'SH', 'ST', 'TM', 'UC', 'UI', 'UR', 'UT',
]);

function truncateAtWordBoundary(str, maxLen = 64) {
  const clean = String(str || '').trim();
  if (clean.length <= maxLen) return clean;
  const slice = clean.slice(0, maxLen);
  const lastSpace = slice.lastIndexOf(' ');
  return (lastSpace > maxLen * 0.5 ? slice.slice(0, lastSpace) : slice).trimEnd();
}

function insertSorted(list, node) {
  if (!list.includes(node)) {
    list.push(node);
    list.sort((a, b) => (a.group !== b.group ? a.group - b.group : a.element - b.element));
  }
}

export function isPixelDisplayTag(hex) {
  return hex.startsWith('0028') || hex === '7FE00010' || hex === '00020010' ||
    hex === '52009229' || hex === '52009230' || /^60[01][02468ACE]/i.test(hex);
}

/**
 * Index the first live occurrence of each tag in dataset order for the preset editor.
 * A missing entry signifies absence. Sequences and opaque binary targets also appear.
 */
export function inspectAnonymizationTargets(doc) {
  const targets = new Map();
  const visit = (nodes) => {
    for (const node of nodes || []) {
      if (node.status === 'deleted') continue;
      if (!targets.has(node.tag)) {
        targets.set(node.tag, {
          value: node.value,
          status: node.status,
          isBinary: node.isBinary,
          isSequence: node.isSequence,
        });
      }
      if (node.isSequence) {
        for (const item of node.items || []) visit(item.children);
      }
    }
  };
  visit(doc?.datasetNodes);
  visit(doc?.metaNodes);
  return targets;
}

function emptyResult() {
  return {
    changeCount: 0, affectedFiles: 0, dateSkips: 0, unsafePhiTags: [], perFileErrors: [],
    tagChanges: 0, dateShifts: 0, privateDeletes: 0, uidChanges: 0,
    unsafePhiFiles: 0, deidentifiedBlocked: false,
  };
}

/**
 * Plan a single document without editing it. A profile ID in options supplies defaults for
 * omitted rules/options. Share uidMap across documents to preserve cross-file references.
 * The returned command groups all changes for one document into one Undo step.
 */
export function planAnonymizationForDocument(doc, rules, options = {}, uidMap = new Map()) {
  if (!doc) throw new TypeError('A DICOM document is required.');
  const profileId = options.profile;
  const profile = Object.hasOwn(ANONYMIZE_PROFILES, profileId) ? ANONYMIZE_PROFILES[profileId] : undefined;
  const {
    markDeidentified = false,
    methodText = '',
    stripPrivate = false,
    regenerateUids = false,
    shiftDates = false,
    dateShiftDays = 0,
  } = { ...profile, ...options };

  const selectedRules = rules ?? (profile
    ? ANONYMIZE_PRESET_TAGS.filter((rule) => rule.profiles.includes(profileId))
    : []);
  const ruleMap = new Map(
    selectedRules.map((r) => [
      r.tag,
      {
        action: r.action || 'replace',
        replacement: String(r.replacement ?? ''),
      },
    ])
  );
  const snapshots = [];
  const removedNodes = [];
  const restoredDeletes = [];
  const unsafePhiTags = new Set();
  let dateSkips = 0;
  const scrubFileMeta = doc.hasPart10Header && (
    ruleMap.size > 0 || markDeidentified || stripPrivate || regenerateUids || (shiftDates && dateShiftDays)
  );
  let dateShiftCount = 0;
  let uidChangeCount = 0;
  let privateDeleteCount = 0;

  const mapSingleUid = (raw) => {
    const trimmed = String(raw || '').trim();
    if (!trimmed || isWellKnownDicomUid(trimmed)) return raw;
    if (uidMap.has(trimmed)) return uidMap.get(trimmed);
    const next = generateDicomUid();
    uidMap.set(trimmed, next);
    return next;
  };

  const walk = (nodes) => {
    for (const n of nodes || []) {
      if (n.status === 'deleted') continue;

      if (stripPrivate && n.isPrivate) {
        removedNodes.push({ node: n, parentList: nodes });
        privateDeleteCount++;
        continue;
      }

      if (scrubFileMeta && nodes === doc.metaNodes && DEIDENTIFIED_META_TAGS.has(n.tag)) {
        removedNodes.push({ node: n, parentList: nodes });
        continue;
      }

      const rule = ruleMap.get(n.tag);
      if (rule && rule.action === 'remove' && !getReadOnlyTagMessage(n.tag, doc)) {
        removedNodes.push({ node: n, parentList: nodes });
        continue;
      }

      if (n.isSequence) {
        for (const item of n.items || []) walk(item.children);
        continue;
      }
      if (getReadOnlyTagMessage(n.tag, doc)) continue;
      if (n.isBinary) {
        // A targeted PHI tag stored as Explicit UN must not be skipped silently: re-encode it with its
        // known text dictionary VR, or report it as unhandled so the file is not marked de-identified.
        if (!rule) continue;
        const dictVr = lookupTag(n.group, n.element).vr;
        if (n.vr === 'UN' && n.tag !== '7FE00010' && TEXT_REENCODE_VRS.has(dictVr)) {
          const nextValue = rule.action === 'empty' ? '' : rule.replacement;
          snapshots.push({
            node: n,
            prevValue: n.value,
            nextValue,
            reencode: {
              prev: { vr: n.vr, isBinary: true, rawBytes: n.rawBytes, encodedVr: n.encodedVr, rawCharset: n.rawCharset },
              next: { vr: dictVr, isBinary: false, rawBytes: null, encodedVr: undefined, rawCharset: undefined },
            },
          });
        } else {
          unsafePhiTags.add(n.formattedTag || n.tag);
        }
        continue;
      }

      let nextVal = rule
        ? rule.action === 'empty'
          ? ''
          : rule.replacement
        : undefined;
      let isDateShift = false;
      let isUidChange = false;

      if (regenerateUids && !rule && !isPreservedUidNode(n) && n.vr === 'UI' && n.value) {
        const remapped = String(n.value)
          .split('\\')
          .map(mapSingleUid)
          .join('\\');
        if (remapped !== n.value) {
          nextVal = remapped;
          isUidChange = true;
        }
      }

      if (
        nextVal === undefined &&
        shiftDates &&
        dateShiftDays &&
        (n.vr === 'DA' || n.vr === 'DT') &&
        n.value
      ) {
        const shifted = shiftDicomDateValue(n.value, n.vr, dateShiftDays, () => dateSkips++);
        if (shifted !== n.value) {
          nextVal = shifted;
          isDateShift = true;
        }
      }

      if (nextVal !== undefined && n.value !== nextVal) {
        if (isDateShift) dateShiftCount++;
        if (isUidChange) uidChangeCount++;
        snapshots.push({
          node: n,
          prevValue: n.value,
          nextValue: nextVal,
        });
      }
    }
  };
  walk(doc.metaNodes);
  walk(doc.datasetNodes);

  const addedNodes = [];
  const upsertRootTag = (group, element, hex, vr, targetVal) => {
    const existing = doc.datasetNodes.find((n) => n.tag === hex && n.status !== 'deleted');
    if (existing) {
      if (existing.value !== targetVal) {
        snapshots.push({
          node: existing,
          prevValue: existing.value,
          nextValue: targetVal,
        });
      }
      return;
    }
    const deletedExisting = doc.datasetNodes.find(
      (n) => n.tag === hex && n.status === 'deleted' && !n.isSequence && !n.isBinary
    );
    if (deletedExisting) {
      restoredDeletes.push({
        node: deletedExisting,
        parentList: doc.datasetNodes,
        prevValue: deletedExisting.value,
        nextValue: targetVal,
      });
      return;
    }
    const dict = lookupTag(group, element);
    addedNodes.push({
      group,
      element,
      tag: hex,
      formattedTag: formatTag(group, element),
      keyword: dict.keyword,
      name: dict.name,
      vr,
      vrSource: 'explicit',
      vmSpec: dict.vm || '1',
      isMeta: false,
      isPrivate: false,
      isSequence: false,
      isBinary: false,
      encapsulated: false,
      undefinedLength: false,
      rawLength: 0,
      rawBytes: null,
      originalValue: '',
      value: targetVal,
      status: 'added',
      validation: validateVrValue(vr, targetVal, hex),
    });
  };

  // PatientIdentityRemoved=YES would be a false claim while a targeted PHI tag stays unhandled.
  const deidentifiedBlocked = markDeidentified && unsafePhiTags.size > 0;
  if (markDeidentified && !deidentifiedBlocked) {
    upsertRootTag(0x0012, 0x0062, '00120062', 'CS', 'YES');
    const cleanMethod = truncateAtWordBoundary(methodText, 64);
    if (cleanMethod) {
      upsertRootTag(0x0012, 0x0063, '00120063', 'LO', cleanMethod);
    }
  }

  const tagChanges = snapshots.length + removedNodes.length + restoredDeletes.length + addedNodes.length;
  const prevDeidentified = Boolean(doc.deidentified);
  const changeCount = tagChanges ||
    Number(markDeidentified && !deidentifiedBlocked && doc.hasPart10Header && !prevDeidentified);
  const result = {
    ...emptyResult(),
    changeCount,
    affectedFiles: Number(changeCount > 0),
    dateSkips,
    tagChanges: tagChanges - dateShiftCount - uidChangeCount - privateDeleteCount,
    dateShifts: dateShiftCount,
    privateDeletes: privateDeleteCount,
    uidChanges: uidChangeCount,
    unsafePhiTags: [...unsafePhiTags],
    unsafePhiFiles: Number(unsafePhiTags.size > 0),
    deidentifiedBlocked,
  };
  if (changeCount === 0) return { ...result, command: null };

  const setDeidentified = (value) => {
    if (!savedDeidentified.has(doc)) {
      savedDeidentified.set(doc, doc.deidentificationChanged ? !prevDeidentified : prevDeidentified);
    }
    doc.deidentified = value;
    doc.deidentificationChanged = doc.hasPart10Header && value !== savedDeidentified.get(doc);
  };

  const applyEncoding = (node, enc) => {
    node.vr = enc.vr;
    node.isBinary = enc.isBinary;
    node.rawBytes = enc.rawBytes;
    node.encodedVr = enc.encodedVr;
    node.rawCharset = enc.rawCharset;
  };

  return {
    ...result,
    command: {
      label: 'Batch Anonymize',
      affectsPixel: snapshots.some(({ node }) => isPixelDisplayTag(node.tag)) ||
        removedNodes.some(({ node }) => isPixelDisplayTag(node.tag)),
      redo: () => {
        for (const s of snapshots) {
          if (s.reencode) applyEncoding(s.node, s.reencode.next);
          s.node.value = s.nextValue;
          s.node.status = s.node.status === 'added'
            ? 'added'
            : s.nextValue === s.node.originalValue
              ? 'unchanged'
              : 'modified';
          s.node.validation = validateVrValue(s.node.vr, s.nextValue, s.node.tag);
        }
        for (const r of restoredDeletes) {
          r.node.value = r.nextValue;
          if (!r.parentList.includes(r.node)) {
            r.node.status = 'added';
            insertSorted(r.parentList, r.node);
          } else {
            r.node.status = r.nextValue === r.node.originalValue ? 'unchanged' : 'modified';
          }
          r.node.validation = validateVrValue(r.node.vr, r.nextValue, r.node.tag);
        }
        for (const d of removedNodes) {
          d.prevStatus = d.node.status;
          if (d.node.status === 'added') {
            const index = d.parentList.indexOf(d.node);
            if (index >= 0) d.parentList.splice(index, 1);
          } else {
            d.node.status = 'deleted';
          }
        }
        for (const added of addedNodes) {
          if (!doc.datasetNodes.includes(added)) {
            added.id ??= genNodeId();
            added.status = 'added';
            insertSorted(doc.datasetNodes, added);
          } else if (added.status === 'deleted') {
            added.status = added.value === added.originalValue ? 'unchanged' : 'modified';
          }
        }
        // Strip identifying export data even when unsafe PHI blocks the dataset identity marker.
        setDeidentified(true);
      },
      undo: () => {
        for (const s of snapshots) {
          if (s.reencode) applyEncoding(s.node, s.reencode.prev);
          s.node.value = s.prevValue;
          s.node.status = s.node.status === 'added'
            ? 'added'
            : s.prevValue === s.node.originalValue
              ? 'unchanged'
              : 'modified';
          s.node.validation = s.node.isBinary
            ? { valid: true, severity: 'ok', messages: [] }
            : validateVrValue(s.node.vr, s.prevValue, s.node.tag);
        }
        for (const r of restoredDeletes) {
          r.node.value = r.prevValue;
          if (r.node.status === 'added') {
            const idx = r.parentList.indexOf(r.node);
            if (idx >= 0) r.parentList.splice(idx, 1);
          } else {
            r.node.status = 'deleted';
          }
          r.node.validation = validateVrValue(r.node.vr, r.prevValue, r.node.tag);
        }
        for (const d of removedNodes) {
          if (d.parentList.includes(d.node)) {
            d.node.status = d.prevStatus;
          } else {
            d.node.status = 'added';
            insertSorted(d.parentList, d.node);
          }
        }
        for (const added of addedNodes) {
          if (added.status === 'added') {
            const idx = doc.datasetNodes.indexOf(added);
            if (idx >= 0) doc.datasetNodes.splice(idx, 1);
          } else {
            added.status = 'deleted';
          }
        }
        setDeidentified(prevDeidentified);
      },
    },
  };
}

function runAnonymization(sessions, rules, options, apply) {
  const result = emptyResult();
  const uidMap = new Map();
  const unsafePhiTags = new Set();

  for (const session of sessions) {
    const doc = session?.doc;
    const fileName = session?.fileName ?? doc?.fileName;
    try {
      const plan = planAnonymizationForDocument(doc, rules, options, uidMap);
      result.dateSkips += plan.dateSkips;
      result.unsafePhiFiles += plan.unsafePhiFiles;
      result.deidentifiedBlocked ||= plan.deidentifiedBlocked;
      for (const tag of plan.unsafePhiTags) unsafePhiTags.add(tag);

      if (apply && plan.command) session.executeCommand(plan.command);
      result.changeCount += plan.changeCount;
      result.affectedFiles += plan.affectedFiles;
      result.tagChanges += plan.tagChanges;
      result.dateShifts += plan.dateShifts;
      result.privateDeletes += plan.privateDeletes;
      result.uidChanges += plan.uidChanges;
    } catch (error) {
      result.perFileErrors.push({ fileName, message: error?.message ?? String(error) });
    }
  }
  result.unsafePhiTags = [...unsafePhiTags];
  return result;
}

/** Inspect one or more documents without modifying them or touching Undo/Redo history. */
export function previewAnonymization(docs, rules, options) {
  const documents = Array.isArray(docs) ? docs : docs ? [docs] : [];
  return runAnonymization(documents.map((doc) => ({ doc })), rules, options, false);
}

/**
 * Apply one command per changed document. Each session supplies its document and an
 * executeCommand(command) method that applies the command and records it in its history.
 */
export function applyAnonymizationToSessions(sessions, rules, options) {
  const targets = Array.isArray(sessions) ? sessions : sessions ? [sessions] : [];
  return runAnonymization(targets, rules, options, true);
}
