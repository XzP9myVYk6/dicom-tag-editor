/**
 * Live document edits, history, saved baselines, and File Meta policy for one open file.
 */

import { validateVrValue, BINARY_VRS } from './vrSpec.js';
import { formatTag, tagHex, lookupTag } from './dictionary.js';
import { genNodeId } from './parser.js';
import { generateDicomUid, isWellKnownDicomUid } from './uid.js';
import { getPhiTagInfo, isPhiNode, shiftDicomDateValue } from './phiSpec.js';

export const DICOMDIR_SOP_CLASS = '1.2.840.10008.1.3.10';

const FILE_META_UIDS = [
  { datasetTag: '00080016', metaTag: '00020002' },
  { datasetTag: '00080018', metaTag: '00020003' },
];
const MAX_AUTO_EXPAND_ITEMS = 40;
const MAX_AUTO_EXPAND_PER_SEQ = 20;
const UNDO_COALESCE_MS = 800;
const UNDO_LIMIT = 200;

function findActive(nodes, tag) {
  return nodes?.find((node) => node.tag === tag && node.status !== 'deleted');
}

function uidValue(node) {
  return node && !node.isBinary && !node.isSequence ? String(node.value ?? '').trim() : '';
}

export function getSopClassUid(doc) {
  return uidValue(findActive(doc?.datasetNodes, FILE_META_UIDS[0].datasetTag));
}

export function getSopInstanceUid(doc) {
  return uidValue(findActive(doc?.datasetNodes, FILE_META_UIDS[1].datasetTag));
}

export function isDicomDir(doc) {
  const meta = doc?.metaNodes?.find((node) => node.tag === FILE_META_UIDS[0].metaTag);
  return [getSopClassUid(doc), uidValue(meta), String(meta?.originalValue ?? '').trim()].includes(DICOMDIR_SOP_CLASS);
}

export function hasPixelData(doc) {
  return Boolean(findActive(doc?.datasetNodes, '7FE00010'));
}

export function isActivePhiNode(node) {
  return isPhiNode(node) && (node.isBinary || node.isSequence || String(node.value ?? '').trim() !== '');
}

/**
 * True when the writer will overwrite (0002,0002) from the dataset SOP Class UID (0008,0016) on save.
 * DICOMDIR and files without a non-empty (0008,0016) keep their own Media Storage SOP Class UID.
 */
export function isMediaStorageSopClassSynced(doc) {
  return Boolean(doc?.hasPart10Header && getSopClassUid(doc) && !isDicomDir(doc));
}

export function getReadOnlyTagMessage(tag, doc = null) {
  if (tag === '00020000') return 'fileMetaGroupLengthReadOnly';
  if (tag === '00020010') return 'transferSyntaxReadOnly';
  if (tag === '00020003') return 'mediaStorageSopReadOnly';
  if (tag === '00020002' && isMediaStorageSopClassSynced(doc)) return 'mediaStorageSopClassReadOnly';
  if (String(tag || '').toUpperCase().startsWith('FFFE')) return 'delimiterTagReadOnly';
  return null;
}

export function canEditNodeValue(node, info = null, doc = null) {
  return (
    !node.isSequence &&
    !node.isBinary &&
    node.status !== 'deleted' &&
    !info?.ancestorDeleted &&
    !getReadOnlyTagMessage(node.tag, doc)
  );
}

/**
 * Restoring a deleted node is unsafe when the same level already holds an active node for the same
 * tag (whatever its VR): the writer would emit a duplicate element. Shared by every restore path.
 */
export function canRestoreDeletedNode(node, parentList) {
  if (!node || node.status !== 'deleted') return true;
  return !(parentList || []).some((n) => n !== node && n.tag === node.tag && n.status !== 'deleted');
}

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

function buildDefaultExpandedIds(doc) {
  const expanded = new Set(['__meta__', '__main__']);
  let autoCount = 0;
  for (const n of doc?.datasetNodes || []) {
    if (n.isSequence) {
      const items = n.items || [];
      if (items.length <= MAX_AUTO_EXPAND_PER_SEQ && autoCount + items.length <= MAX_AUTO_EXPAND_ITEMS) {
        expanded.add(n.id);
        for (const item of items) {
          expanded.add(item.id);
          autoCount++;
        }
      }
    }
  }
  return expanded;
}

function countMatchingNodes(doc, matches) {
  let count = 0;
  const walk = (nodes) => {
    for (const node of nodes || []) {
      if (matches(node)) count++;
      if (node.status === 'deleted') continue;
      for (const item of node.items || []) walk(item.children);
    }
  };
  walk(doc?.metaNodes);
  walk(doc?.datasetNodes);
  return count;
}

export function countDocChanges(doc) {
  return countMatchingNodes(doc, (node) => node.status !== 'unchanged') ||
    Number(Boolean(doc?.needsResave || doc?.deidentificationChanged));
}

function isInvalidNode(node) {
  return node.status !== 'deleted' && node.validation && !node.validation.valid;
}

export function countDocInvalid(doc) {
  return countMatchingNodes(doc, isInvalidNode);
}

function firstNodeId(doc) {
  return doc?.datasetNodes?.[0]?.id || doc?.metaNodes?.[0]?.id || null;
}

function applyNodeValue(node, value) {
  node.value = value;
  if (node.status !== 'added') {
    node.status = value === node.originalValue ? 'unchanged' : 'modified';
  }
  node.validation = node.isBinary || node.isSequence
    ? { valid: true, severity: 'ok', messages: [] }
    : validateVrValue(node.vr, value, node.tag);
}

function createNode({ group, element, vr, value, isMeta = false }) {
  const tag = tagHex(group, element);
  const dict = lookupTag(group, element);
  const isSequence = vr === 'SQ';
  const isBinary = BINARY_VRS.has(vr);
  const node = {
    id: genNodeId(),
    group,
    element,
    tag,
    formattedTag: formatTag(group, element),
    keyword: dict.keyword,
    name: dict.name,
    vr,
    vrSource: 'explicit',
    vmSpec: dict.vm,
    isMeta,
    isPrivate: (group & 1) === 1,
    isSequence,
    isBinary,
    encapsulated: false,
    undefinedLength: false,
    rawLength: 0,
    rawBytes: isBinary ? new Uint8Array(0) : null,
    originalValue: '',
    status: 'added',
  };
  if (isSequence) node.items = [{ id: genNodeId(), undefinedLength: false, children: [] }];
  applyNodeValue(node, isSequence ? '' : (value ?? ''));
  return node;
}

export class DicomDocumentSession {
  constructor(doc = null) {
    this.setDocument(doc);
  }

  setDocument(doc) {
    this.doc = doc;
    this.selectedId = firstNodeId(doc);
    this.expandedIds = buildDefaultExpandedIds(doc);
    this.undoStack = [];
    this.redoStack = [];
    this.revision = 0;
    this.lastEditTime = 0;
    this.lastEditNodeId = null;
    this.lastAffectedIds = [];
    this.lastEditAffectsPixel = false;
    this._sequenceBaselines = new WeakMap();
    this._savedDeidentified = Boolean(doc?.deidentified);
    this._valuesBeforeSync = new WeakMap();
  }

  expandAll() {
    if (!this.doc) return;
    this.expandedIds.add('__meta__');
    this.expandedIds.add('__main__');
    const walk = (nodes) => {
      for (const n of nodes || []) {
        if (n.isSequence) {
          this.expandedIds.add(n.id);
          for (const item of n.items || []) {
            this.expandedIds.add(item.id);
            walk(item.children);
          }
        }
      }
    };
    walk(this.doc.metaNodes);
    walk(this.doc.datasetNodes);
  }

  collapseAll() {
    this.expandedIds = new Set(['__main__']);
  }

  findNodeInfo(targetId) {
    if (!this.doc || !targetId) return null;

    const searchList = (list, path, crumbs, section, inheritedCharsetNode = null, ancestorDeleted = false) => {
      const charsetNode = list.find((n) => n.tag === '00080005' && n.status !== 'deleted') || inheritedCharsetNode;
      for (let i = 0; i < list.length; i++) {
        const node = list[i];
        if (node.id === targetId) {
          return {
            node,
            parentList: list,
            index: i,
            path: [...path, node.formattedTag],
            breadcrumbs: [...crumbs, { id: node.id, label: node.formattedTag }],
            section,
            charsetNode,
            ancestorDeleted,
          };
        }
        if (node.isSequence && node.items) {
          const nextAncestorDeleted = ancestorDeleted || node.status === 'deleted';
          for (let j = 0; j < node.items.length; j++) {
            const item = node.items[j];
            const seqCrumb = { id: node.id, label: `${node.formattedTag} ${node.keyword}` };
            const itemCrumb = { id: item.id, label: `Item #${j}` };
            if (item.id === targetId) {
              return {
                isSeqItem: true,
                item,
                parentSeq: node,
                itemIndex: j,
                path: [...path, node.formattedTag, `Item #${j}`],
                breadcrumbs: [...crumbs, seqCrumb, itemCrumb],
                section,
                ancestorDeleted: nextAncestorDeleted,
              };
            }
            const found = searchList(
              item.children || [],
              [...path, `${node.formattedTag} ${node.keyword}`, `Item #${j}`],
              [...crumbs, seqCrumb, itemCrumb],
              section,
              charsetNode,
              nextAncestorDeleted
            );
            if (found) return found;
          }
        }
      }
      return null;
    };

    return (
      searchList(this.doc.metaNodes, ['File Meta (0002)'], [{ id: null, label: 'File Meta (0002)' }], 'meta') ||
      searchList(this.doc.datasetNodes, ['Main Dataset'], [{ id: null, label: 'Main Dataset' }], 'main')
    );
  }

  _isListUnderDeletedSeq(targetList) {
    if (!this.doc || !targetList) return false;
    const walk = (nodes, deleted) => {
      for (const n of nodes || []) {
        if (n.isSequence && n.items) {
          const nextDeleted = deleted || n.status === 'deleted';
          for (const item of n.items) {
            if (item.children === targetList) return nextDeleted;
            if (walk(item.children, nextDeleted)) return true;
          }
        }
      }
      return false;
    };
    return walk(this.doc.metaNodes, false) || walk(this.doc.datasetNodes, false);
  }

  getSpecificCharacterSet() {
    const info = this.findNodeInfo(this.selectedId);
    return info?.charsetNode?.value ?? '';
  }

  _isPixelDisplayTag(hex) {
    return hex.startsWith('0028') || hex === '7FE00010' || hex === '00020010' ||
      hex === '52009229' || hex === '52009230' || /^60[01][02468ACE]/i.test(hex);
  }

  _syncFileMeta(saving = false) {
    const doc = this.doc;
    if (!doc.hasPart10Header) return [];

    const affectedIds = [];
    const directory = isDicomDir(doc);
    for (const { datasetTag, metaTag } of FILE_META_UIDS) {
      const meta = findActive(doc.metaNodes, metaTag);
      if (!meta) continue;
      const source = findActive(doc.datasetNodes, datasetTag);
      const uid = !directory && (saving || source?.status !== 'unchanged') ? uidValue(source) : '';
      if (!uid && !this._valuesBeforeSync.has(meta)) continue;
      const value = uid || this._valuesBeforeSync.get(meta);
      if (meta.value !== value) {
        // Undoing a dataset edit restores the value that was present before automatic syncing.
        if (uid && !saving && !this._valuesBeforeSync.has(meta)) this._valuesBeforeSync.set(meta, meta.value);
        applyNodeValue(meta, value);
        affectedIds.push(meta.id);
      }
      if (!uid || saving) this._valuesBeforeSync.delete(meta);
    }
    return affectedIds;
  }

  _applyCommand(cmd, direction, editedNodeId = null) {
    const wasClassSynced = isMediaStorageSopClassSynced(this.doc);
    cmd[direction]();
    const affected = new Set(this._syncFileMeta());
    if (wasClassSynced !== isMediaStorageSopClassSynced(this.doc)) {
      const meta = findActive(this.doc.metaNodes, FILE_META_UIDS[0].metaTag);
      if (meta) affected.add(meta.id);
    }
    this.revision++;
    this.lastEditNodeId = editedNodeId;
    if (editedNodeId) affected.add(editedNodeId);
    this.lastAffectedIds = [...affected];
    this.lastEditAffectsPixel = Boolean(cmd.affectsPixel);
  }

  _executeCommand(cmd) {
    this.endUndoCoalescing();
    this._applyCommand(cmd, 'redo', cmd.editedNodeId);
    this.undoStack.push(cmd);
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  canUndo() {
    return this.undoStack.length > 0;
  }

  canRedo() {
    return this.redoStack.length > 0;
  }

  endUndoCoalescing() {
    const top = this.undoStack.at(-1);
    if (top) top.coalesce = false;
    this.lastEditTime = 0;
  }

  undo() {
    this.endUndoCoalescing();
    const cmd = this.undoStack.pop();
    if (!cmd) return;
    this.endUndoCoalescing();
    this._applyCommand(cmd, 'undo');
    this.redoStack.push(cmd);
  }

  redo() {
    const cmd = this.redoStack.pop();
    if (!cmd) return;
    this.endUndoCoalescing();
    this._applyCommand(cmd, 'redo');
    this.undoStack.push(cmd);
  }

  updateNodeValue(nodeId, newValue, { coalesce = false } = {}) {
    const info = this.findNodeInfo(nodeId);
    if (!info || info.isSeqItem || !canEditNodeValue(info.node, info, this.doc)) return false;
    if (info.node.value === newValue) return false;
    return this._editNode(info.node, newValue, coalesce);
  }

  _editNode(node, newValue, coalesce, label = 'Edit') {
    const top = this.undoStack.at(-1);
    const now = Date.now();
    if (coalesce && top?.coalesce && this.lastEditNodeId === node.id && now - this.lastEditTime < UNDO_COALESCE_MS) {
      top.nextValue = newValue;
      this._applyCommand(top, 'redo', node.id);
      this.redoStack.length = 0;
    } else {
      const previousValue = node.value;
      const cmd = {
        label: label + ' ' + node.formattedTag,
        affectsPixel: this._isPixelDisplayTag(node.tag),
        editedNodeId: label === 'Edit' ? node.id : null,
        coalesce,
        nextValue: newValue,
        redo: () => applyNodeValue(node, cmd.nextValue),
        undo: () => applyNodeValue(node, previousValue),
      };
      this._executeCommand(cmd);
    }
    this.lastEditTime = now;
    return true;
  }

  revertNode(nodeId) {
    const info = this.findNodeInfo(nodeId);
    if (!info || info.isSeqItem || info.ancestorDeleted || getReadOnlyTagMessage(info.node.tag, this.doc)) return;
    const node = info.node;
    if (!canRestoreDeletedNode(node, info.parentList)) return { blocked: 'duplicate' };

    if (node.status === 'added') {
      const { parentList } = info;
      this._executeCommand({
        label: `Remove added ${node.formattedTag}`,
        affectsPixel: this._isPixelDisplayTag(node.tag),
        redo: () => {
          this._deleteNode(node, parentList);
          if (this.selectedId === node.id) this.selectedId = null;
        },
        undo: () => {
          this._restoreNode(node, parentList);
          this.selectedId = node.id;
        },
      });
      return;
    }

    const prevValue = node.value;
    const prevStatus = node.status;
    const prevItems = node.items;
    const originalValue = node.originalValue;
    const originalItems = this._sequenceBaselines.get(node);
    if (prevValue === originalValue && prevStatus === 'unchanged') return;

    const { parentList } = info;
    const apply = (value, items) => {
      if (originalItems) node.items = items;
      this._setRestoredValue(node, parentList, value);
      if (node.isSequence && node.status === 'unchanged') node.status = this._sequenceStatus(node);
    };

    this._executeCommand({
      label: `Revert ${node.formattedTag}`,
      affectsPixel: this._isPixelDisplayTag(node.tag),
      redo: () => apply(originalValue, originalItems),
      undo: () => {
        apply(prevValue, prevItems);
        if (prevStatus === 'deleted') this._deleteNode(node, parentList);
      },
    });
  }

  _restoreNode(node, list) {
    if (!list.includes(node)) {
      node.status = 'added';
      insertSorted(list, node);
    } else if (node.status !== 'added') {
      node.status = node.value === node.originalValue ? this._sequenceStatus(node) : 'modified';
    }
  }

  _deleteNode(node, list) {
    if (node.status === 'added') {
      const idx = list.indexOf(node);
      if (idx >= 0) list.splice(idx, 1);
    } else {
      node.status = 'deleted';
    }
  }

  toggleDeleteNode(nodeId) {
    const info = this.findNodeInfo(nodeId);
    if (!info || info.isSeqItem || info.ancestorDeleted) return;
    const node = info.node;
    if (getReadOnlyTagMessage(node.tag, this.doc)) return;

    if (node.status === 'added') {
      this.revertNode(nodeId);
      return;
    }

    const { parentList } = info;
    const prevStatus = node.status;
    if (!canRestoreDeletedNode(node, parentList)) return { blocked: 'duplicate' };
    const deleting = prevStatus !== 'deleted';
    const restoreNode = () => this._restoreNode(node, parentList);
    const deleteNode = () => this._deleteNode(node, parentList);

    this._executeCommand({
      label: `${deleting ? 'Delete' : 'Restore'} ${node.formattedTag}`,
      affectsPixel: this._isPixelDisplayTag(node.tag),
      redo: deleting ? deleteNode : restoreNode,
      undo: deleting ? restoreNode : deleteNode,
    });
  }

  addTag({ group, element, vr, value, targetList = null, targetSection = null }) {
    if (!this.doc) return null;
    const hex = tagHex(group, element);
    if (getReadOnlyTagMessage(hex, this.doc)) return { locked: true };
    if (targetList && group === 0x0002) {
      return { invalidLocation: 'metaTagInSequenceErr' };
    }
    if (!targetList && group === 0x0002 && !this.doc.hasPart10Header) {
      return { invalidLocation: 'metaTagNoPart10Err' };
    }
    if (targetList && this._isListUnderDeletedSeq(targetList)) {
      return { invalidLocation: 'deletedSeqEditErr' };
    }
    const isMeta = targetList ? targetSection === 'meta' : group === 0x0002;
    const list = targetList || (isMeta ? this.doc.metaNodes : this.doc.datasetNodes);

    const existing = list.find((n) => n.tag === hex && n.status !== 'deleted');
    if (existing) {
      this.selectedId = existing.id;
      return { duplicate: true, node: existing };
    }

    const deletedExisting = list.find(
      (n) => n.tag === hex && n.status === 'deleted' && !n.isSequence && !n.isBinary && n.vr === vr
    );
    if (deletedExisting) {
      this._restoreAndEdit(deletedExisting, list, value ?? '', 'Restore & Edit', true);
      return { duplicate: false, node: deletedExisting };
    }

    const node = this._addNode({ group, element, vr, value, isMeta }, list, 'Add', true);
    return { duplicate: false, node };
  }

  _setRestoredValue(node, list, value) {
    this._restoreNode(node, list);
    applyNodeValue(node, value);
  }

  _undoRestoredValue(node, list, value) {
    applyNodeValue(node, value);
    this._deleteNode(node, list);
  }

  _restoreAndEdit(node, list, value, label, select = false) {
    const previousValue = node.value;
    this._executeCommand({
      label: label + ' ' + node.formattedTag,
      affectsPixel: this._isPixelDisplayTag(node.tag),
      redo: () => {
        this._setRestoredValue(node, list, value);
        if (select) this.selectedId = node.id;
      },
      undo: () => this._undoRestoredValue(node, list, previousValue),
    });
  }

  _addNode(params, list, label, select = false) {
    const node = createNode(params);
    this._executeCommand({
      label: label + ' ' + node.formattedTag,
      affectsPixel: this._isPixelDisplayTag(node.tag),
      redo: () => {
        this._restoreNode(node, list);
        if (!select) return;
        this.selectedId = node.id;
        if (node.isSequence) {
          this.expandedIds.add(node.id);
          this.expandedIds.add(node.items[0].id);
        }
      },
      undo: () => {
        if (select && node.status === 'added' && this.selectedId === node.id) this.selectedId = null;
        this._deleteNode(node, list);
      },
    });
    return node;
  }

  batchEditTag({ group, element, vr, value, mode }) {
    const hex = tagHex(group, element);
    const isMeta = group === 0x0002;
    if (!this.doc || (isMeta && !this.doc.hasPart10Header) || getReadOnlyTagMessage(hex, this.doc)) return false;
    const list = isMeta ? this.doc.metaNodes : this.doc.datasetNodes;
    const existing = findActive(list, hex);
    if (mode === 'delete') {
      if (!existing) return false;
      this._executeCommand({
        label: 'Batch delete ' + existing.formattedTag,
        affectsPixel: this._isPixelDisplayTag(hex),
        redo: () => this._deleteNode(existing, list),
        undo: () => this._restoreNode(existing, list),
      });
    } else if (existing) {
      if (!canEditNodeValue(existing, null, this.doc) || existing.value === value) return false;
      this._editNode(existing, value, false, 'Batch edit');
    } else if (mode === 'set') {
      const deleted = list.find((node) => node.tag === hex && node.status === 'deleted' && !node.isSequence && !node.isBinary);
      if (deleted && canRestoreDeletedNode(deleted, list)) {
        this._restoreAndEdit(deleted, list, value, 'Batch edit');
      } else if (vr !== 'SQ' && !BINARY_VRS.has(vr)) {
        this._addNode({ group, element, vr, value, isMeta }, list, 'Batch add');
      } else {
        return false;
      }
    } else {
      return false;
    }
    return true;
  }

  _setSequenceItems(node, items) {
    if (!this._sequenceBaselines.has(node)) this._sequenceBaselines.set(node, node.items || []);
    node.items = items;
    if (node.status !== 'added') node.status = this._sequenceStatus(node);
  }

  _sequenceStatus(node) {
    const baseline = this._sequenceBaselines.get(node);
    if (!baseline) return 'unchanged';
    return node.items.length === baseline.length && node.items.every((item, index) => item === baseline[index])
      ? 'unchanged'
      : 'modified';
  }

  getOriginalSequenceItemCount(node) {
    const baseline = this._sequenceBaselines.get(node);
    return baseline ? baseline.length : (node.items || []).length;
  }

  addSequenceItem(seqNodeId) {
    const info = this.findNodeInfo(seqNodeId);
    if (!info || info.isSeqItem || info.ancestorDeleted || !info.node.isSequence || info.node.status === 'deleted') return;
    const seqNode = info.node;
    const newItem = { id: genNodeId(), undefinedLength: false, children: [] };
    const prevItems = seqNode.items || [];
    const nextItems = [...prevItems, newItem];

    this._executeCommand({
      label: `Add Item to ${seqNode.formattedTag}`,
      affectsPixel: this._isPixelDisplayTag(seqNode.tag),
      redo: () => {
        this._setSequenceItems(seqNode, nextItems);
        this.expandedIds.add(seqNode.id);
        this.expandedIds.add(newItem.id);
        this.selectedId = newItem.id;
      },
      undo: () => {
        this._setSequenceItems(seqNode, prevItems);
        if (this.selectedId === newItem.id) this.selectedId = seqNode.id;
      },
    });
  }

  removeSequenceItem(itemId) {
    const info = this.findNodeInfo(itemId);
    if (!info || !info.isSeqItem || info.ancestorDeleted) return;
    const { parentSeq, item, itemIndex } = info;
    if (parentSeq.status === 'deleted') return;
    const prevItems = parentSeq.items;
    const nextItems = prevItems.filter((entry) => entry !== item);

    this._executeCommand({
      label: `Remove Item #${itemIndex} from ${parentSeq.formattedTag}`,
      affectsPixel: this._isPixelDisplayTag(parentSeq.tag),
      redo: () => {
        this._setSequenceItems(parentSeq, nextItems);
        if (this.selectedId === item.id) this.selectedId = parentSeq.id;
      },
      undo: () => {
        this._setSequenceItems(parentSeq, prevItems);
        this.expandedIds.add(parentSeq.id);
        this.selectedId = item.id;
      },
    });
  }

  ensureUtf8Charset() {
    if (!this.doc) return;
    const info = this.findNodeInfo(this.selectedId);
    const list = this.doc.datasetNodes;
    const existing = info?.charsetNode || findActive(list, '00080005') || list.find((node) => node.tag === '00080005');
    if (!existing) {
      this.addTag({ group: 0x0008, element: 0x0005, vr: 'CS', value: 'ISO_IR 192' });
    } else if (existing.status !== 'deleted') {
      this.updateNodeValue(existing.id, 'ISO_IR 192');
    } else if (canRestoreDeletedNode(existing, list)) {
      this._restoreAndEdit(existing, list, 'ISO_IR 192', 'Set UTF-8');
    }
  }

  static emptyAnonymizationPreview() {
    return {
      tagChanges: 0, dateShifts: 0, privateDeletes: 0, uidChanges: 0, totalChanges: 0,
      unsafePhiTags: [], deidentifiedBlocked: false,
    };
  }

  previewAnonymization(rules, opts) {
    return (this.doc && this._buildAnonymizeCommand(rules, opts)?.breakdown) ??
      DicomDocumentSession.emptyAnonymizationPreview();
  }

  applyAnonymization(rules, opts) {
    const plan = this.planAnonymization(rules, opts);
    plan.apply();
    return { changeCount: plan.changeCount, unsafePhiTags: plan.unsafePhiTags };
  }

  planAnonymization(rules, opts) {
    const built = this.doc && this._buildAnonymizeCommand(rules, opts);
    return {
      changeCount: built?.changeCount ?? 0,
      unsafePhiTags: built?.breakdown.unsafePhiTags ?? [],
      apply: () => {
        if (built?.cmd) this._executeCommand(built.cmd);
      },
    };
  }

  /**
   * Internal helper: build an undoable anonymization command for any given doc.
   * Supports recursive PHI presets (replace/empty/remove), Private tag stripping,
   * consistent UID regeneration while preserving class and encoding identifiers, and deidentified flag.
   */
  _buildAnonymizeCommand(rules, opts = {}) {
    const doc = this.doc;
    const {
      markDeidentified = false,
      methodText = '',
      stripPrivate = false,
      regenerateUids = false,
      shiftDates = false,
      dateShiftDays = 0,
      sharedUidMap = new Map(),
      onDateSkipped,
    } = opts;

    const ruleMap = new Map(
      (rules || []).map((r) => [
        r.tag,
        {
          action: r.action || 'replace',
          replacement: r.replacement ?? '',
        },
      ])
    );
    const snapshots = [];
    const removedNodes = [];
    const restoredDeletes = [];
    const unsafePhiTags = [];
    const scrubFileMeta = doc.hasPart10Header && (
      ruleMap.size > 0 || markDeidentified || stripPrivate || regenerateUids || (shiftDates && dateShiftDays)
    );
    let dateShiftCount = 0;
    let uidChangeCount = 0;
    let privateDeleteCount = 0;

    const mapSingleUid = (raw) => {
      const trimmed = String(raw || '').trim();
      if (!trimmed || isWellKnownDicomUid(trimmed)) return raw;
      if (sharedUidMap.has(trimmed)) return sharedUidMap.get(trimmed);
      const next = generateDicomUid();
      sharedUidMap.set(trimmed, next);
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

        if (scrubFileMeta && nodes === doc.metaNodes && getPhiTagInfo(n.tag)?.action === 'X') {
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
            unsafePhiTags.push(n.formattedTag || n.tag);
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
          const shifted = shiftDicomDateValue(n.value, n.vr, dateShiftDays, onDateSkipped);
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
      addedNodes.push(createNode({ group, element, vr, value: targetVal }));
    };

    // PatientIdentityRemoved=YES would be a false claim while a targeted PHI tag stays unhandled.
    const deidentifiedBlocked = markDeidentified && unsafePhiTags.length > 0;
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
    const breakdown = {
      tagChanges: tagChanges - dateShiftCount - uidChangeCount - privateDeleteCount,
      dateShifts: dateShiftCount,
      privateDeletes: privateDeleteCount,
      uidChanges: uidChangeCount,
      totalChanges: changeCount,
      unsafePhiTags,
      deidentifiedBlocked,
    };
    if (changeCount === 0) return unsafePhiTags.length > 0 ? { changeCount, breakdown, cmd: null } : null;
    const setDeidentified = (value) => {
      doc.deidentified = value;
      doc.deidentificationChanged = doc.hasPart10Header && value !== this._savedDeidentified;
    };

    const applyEncoding = (node, enc) => {
      node.vr = enc.vr;
      node.isBinary = enc.isBinary;
      node.rawBytes = enc.rawBytes;
      node.encodedVr = enc.encodedVr;
      node.rawCharset = enc.rawCharset;
    };

    return {
      changeCount,
      breakdown,
      cmd: {
        label: 'Batch Anonymize',
        affectsPixel: snapshots.some(({ node }) => this._isPixelDisplayTag(node.tag)) ||
          removedNodes.some(({ node }) => this._isPixelDisplayTag(node.tag)),
        redo: () => {
          for (const s of snapshots) {
            if (s.reencode) applyEncoding(s.node, s.reencode.next);
            applyNodeValue(s.node, s.nextValue);
          }
          for (const r of restoredDeletes) {
            this._setRestoredValue(r.node, r.parentList, r.nextValue);
          }
          for (const d of removedNodes) {
            this._deleteNode(d.node, d.parentList);
          }
          for (const node of addedNodes) {
            this._restoreNode(node, doc.datasetNodes);
          }
          setDeidentified(true);
        },
        undo: () => {
          for (const s of snapshots) {
            if (s.reencode) applyEncoding(s.node, s.reencode.prev);
            applyNodeValue(s.node, s.prevValue);
          }
          for (const r of restoredDeletes) {
            this._undoRestoredValue(r.node, r.parentList, r.prevValue);
          }
          for (const d of removedNodes) {
            this._restoreNode(d.node, d.parentList);
          }
          for (const node of addedNodes) {
            this._deleteNode(node, doc.datasetNodes);
          }
          setDeidentified(prevDeidentified);
        },
      },
    };
  }

  static emptyStats() {
    return {
      total: 0,
      modified: 0,
      added: 0,
      deleted: 0,
      invalid: 0,
      phiCount: 0,
      privateCount: 0,
      sequenceCount: 0,
      diffs: [],
    };
  }

  getStatsAndDiff() {
    const stats = DicomDocumentSession.emptyStats();
    if (!this.doc) return stats;

    const walk = (nodes, pathPrefix) => {
      for (const n of nodes || []) {
        stats.total++;
        if (n.status === 'modified') stats.modified++;
        if (n.status === 'added') stats.added++;
        if (n.status === 'deleted') stats.deleted++;
        if (isInvalidNode(n)) stats.invalid++;
        if (isActivePhiNode(n)) stats.phiCount++;
        if (n.isPrivate) stats.privateCount++;
        if (n.isSequence) stats.sequenceCount++;

        if (n.status !== 'unchanged') {
          stats.diffs.push({
            node: n,
            path: pathPrefix ? `${pathPrefix} › ${n.formattedTag}` : n.formattedTag,
          });
        }

        if (n.status === 'deleted') continue;

        if (n.isSequence && n.items) {
          n.items.forEach((item, idx) => {
            const p = pathPrefix
              ? `${pathPrefix} › ${n.formattedTag}[#${idx}]`
              : `${n.formattedTag}[#${idx}]`;
            walk(item.children, p);
          });
        }
      }
    };

    walk(this.doc.metaNodes, 'Meta');
    walk(this.doc.datasetNodes, '');
    return stats;
  }

  markSaved(revision) {
    const doc = this.doc;
    this.endUndoCoalescing();
    if (this.revision !== revision) {
      // The written snapshot is older than the editor, even if undo restored the prior baseline.
      doc.needsResave = true;
      return false;
    }
    doc.needsResave = false;
    doc.deidentificationChanged = false;
    this._savedDeidentified = Boolean(doc.deidentified);
    this._syncFileMeta(true);
    const clean = (list, inheritedCharset = '') => {
      const csNode = list.find((item) => item.tag === '00080005' && item.status !== 'deleted');
      const charset = csNode ? csNode.value : inheritedCharset;
      for (let i = list.length - 1; i >= 0; i--) {
        const n = list[i];
        if (n.status === 'deleted') {
          list.splice(i, 1);
          continue;
        }
        // Clear stale original rawBytes on modified/added/re-encoded non-binary tags so subsequent saves & Hex stay accurate
        const charsetChanged = n.rawCharset !== undefined && n.rawCharset !== charset;
        if ((n.status !== 'unchanged' || charsetChanged) && !n.isBinary && !n.isSequence) {
          n.rawBytes = null;
          if (n.rawCharset !== undefined) n.rawCharset = charset;
        }
        n.originalValue = n.value;
        n.status = 'unchanged';
        if (n.isSequence && n.items) {
          if (this._sequenceBaselines.has(n)) this._sequenceBaselines.set(n, n.items);
          for (const item of n.items) clean(item.children, charset);
        }
      }
    };
    clean(doc.metaNodes, '');
    clean(doc.datasetNodes, '');

    if (this.selectedId && !this.findNodeInfo(this.selectedId)) {
      this.selectedId = firstNodeId(doc);
    }
    return true;
  }
}
