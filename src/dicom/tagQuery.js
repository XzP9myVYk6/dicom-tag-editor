/**
 * DICOM tag query & tree projection.
 *
 * One home for:
 *  - the multi-token tag matcher shared by the tag tree, the Compare view and the Command Palette
 *  - recursive tree filtering (search + filter mode, ancestor SQ/item paths preserved)
 *  - projecting the filtered tree into the flat, expansion-aware visible-row list the tree renders
 *
 * Pure in-process functions: no DOM, no store, no i18n.
 */

import { isActivePhiNode } from './documentSession.js';

const HEX_TOKEN_RE = /^[0-9a-f(),]+$/;

/**
 * Split a raw search string into lowercase, whitespace-separated tokens.
 * @param {string | null | undefined} query
 * @returns {string[]}
 */
export function tokenizeQuery(query) {
  const q = String(query ?? '').trim().toLowerCase();
  return q ? q.split(/\s+/).filter(Boolean) : [];
}

/**
 * True when every token matches the entry. A token matches when it is a substring of the entry's
 * formatted tag, display path, keyword, name, VR or (text) value, or — for hex-like tokens such as
 * `0010`, `00100010` or `(0010,0010)` — when its hex digits occur in the tag number.
 *
 * Works for parsed document nodes (`tag` = raw hex, `formattedTag` = `(gggg,eeee)`) and for
 * Compare-flattened entries (`tag` = formatted tag, plus `path`).
 *
 * @param {{ tag: string, formattedTag?: string, path?: string, keyword?: string, name?: string,
 *   vr?: string, value?: string, isBinary?: boolean, isSequence?: boolean } | null | undefined} entry
 * @param {string[] | string} tokensOrQuery tokens from {@link tokenizeQuery}, or a raw query string
 * @returns {boolean}
 */
export function matchesTagQuery(entry, tokensOrQuery) {
  const tokens = typeof tokensOrQuery === 'string' ? tokenizeQuery(tokensOrQuery) : tokensOrQuery;
  if (!tokens || tokens.length === 0) return true;
  if (!entry) return false;
  const tagHexStr = String(entry.tag || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
  const hay = [
    entry.formattedTag || '',
    entry.tag || '',
    entry.path || '',
    entry.keyword || '',
    entry.name || '',
    entry.vr || '',
    !entry.isBinary && !entry.isSequence ? (entry.value || '') : '',
  ]
    .join(' ')
    .toLowerCase();
  return tokens.every((tok) => {
    if (hay.includes(tok)) return true;
    if (HEX_TOKEN_RE.test(tok)) {
      const hexTok = tok.replace(/[^0-9a-f]/g, '');
      if (hexTok && tagHexStr.includes(hexTok)) return true;
    }
    return false;
  });
}

/**
 * Tree filter-mode predicate for one node (descendants are handled by {@link filterDocumentTree}).
 * @param {any} node
 * @param {string} mode 'all' | 'modified' | 'invalid' | 'phi' | 'sequence' | 'private' | 'meta'
 */
export function matchesFilterMode(node, mode) {
  switch (mode) {
    case 'modified':
      return node.status !== 'unchanged';
    case 'invalid':
      return node.status !== 'deleted' && Boolean(node.validation) && !node.validation.valid;
    case 'phi':
      return isActivePhiNode(node);
    case 'sequence':
      return Boolean(node.isSequence);
    case 'private':
      return Boolean(node.isPrivate);
    case 'meta':
      return Boolean(node.isMeta);
    default:
      return true;
  }
}

/** True when a search or a non-'all' filter mode is active. */
export function isFiltering({ tokens = [], mode = 'all' } = {}) {
  return tokens.length > 0 || mode !== 'all';
}

/**
 * @typedef {{ node: any, filteredItems: Array<{ item: any, index: number, children: FilterEntry[] }> | null,
 *   forceExpand: boolean }} FilterEntry
 */

/**
 * Recursively filter nodes. A sequence is kept when it matches itself or when any descendant matches;
 * in the latter case only the items with matching descendants are kept and the SQ is force-expanded.
 * In PHI mode deleted nodes (and therefore whole deleted subtrees) are dropped.
 *
 * @param {any[] | null | undefined} nodes
 * @param {{ tokens?: string[], mode?: string }} [opts]
 * @returns {FilterEntry[]}
 */
export function filterDocumentTree(nodes, { tokens = [], mode = 'all' } = {}) {
  const out = [];
  const hasQuery = tokens.length > 0;
  for (const node of nodes || []) {
    if (mode === 'phi' && node.status === 'deleted') continue;
    const selfMatches = matchesTagQuery(node, tokens) && matchesFilterMode(node, mode);
    if (node.isSequence) {
      const filteredItems = [];
      let descendantMatch = false;
      const items = node.items || [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const children = filterDocumentTree(item.children, { tokens, mode });
        if (children.length > 0) {
          descendantMatch = true;
          filteredItems.push({ item, index: i, children });
        } else if (selfMatches && !hasQuery && (mode === 'all' || mode === 'sequence')) {
          filteredItems.push({ item, index: i, children: [] });
        }
      }
      if (selfMatches || descendantMatch) {
        out.push({ node, filteredItems, forceExpand: Boolean((hasQuery || mode !== 'all') && descendantMatch) });
      }
    } else if (selfMatches) {
      out.push({ node, filteredItems: null, forceExpand: false });
    }
  }
  return out;
}

/**
 * Project a document into the flat list of rows the tree renders, honoring search/filter and expansion.
 *
 * Expansion rules for a row with children:
 *  - while filtering, an explicit `filterExpansion` entry wins;
 *  - otherwise it is expanded when auto-expanded (filter hit below it / section while filtering)
 *    or when its id is in `expandedIds`.
 *
 * @param {any} doc parsed DICOM document ({ metaNodes, datasetNodes, hasPart10Header })
 * @param {{
 *   query?: string,
 *   tokens?: string[],
 *   mode?: string,
 *   expandedIds?: Set<string>,
 *   filterExpansion?: Map<string, boolean>,
 *   sectionLabels?: { meta?: string, main?: string },
 * }} [opts]
 * @returns {Array<any>} rows of kind 'section' | 'tag' | 'item'
 */
export function projectVisibleRows(doc, {
  query = '',
  tokens = tokenizeQuery(query),
  mode = 'all',
  expandedIds = new Set(),
  filterExpansion = new Map(),
  sectionLabels = {},
} = {}) {
  if (!doc) return [];
  const filtering = isFiltering({ tokens, mode });
  const hasQuery = tokens.length > 0;
  const rows = [];
  const expanded = (id, hasChildren, autoExpand) => hasChildren && (
    (filtering ? filterExpansion.get(id) : undefined) ?? (autoExpand || expandedIds.has(id))
  );

  const pushNodes = (entries, depth, parentId) => {
    for (const { node, filteredItems, forceExpand } of entries) {
      const hasChildren = Boolean(filteredItems?.length);
      const isExpanded = expanded(node.id, hasChildren, forceExpand);
      rows.push({ kind: 'tag', id: node.id, node, depth, parentId, hasChildren, isExpanded });
      if (!isExpanded) continue;
      for (const { item, index, children } of filteredItems) {
        const itemHasChildren = children.length > 0;
        const itemExpanded = expanded(item.id, itemHasChildren, forceExpand);
        rows.push({
          kind: 'item',
          id: item.id,
          item,
          parentSeq: node,
          itemIndex: index,
          childCount: (item.children || []).length,
          depth: depth + 1,
          parentId: node.id,
          hasChildren: itemHasChildren,
          isExpanded: itemExpanded,
        });
        if (itemExpanded) pushNodes(children, depth + 2, item.id);
      }
    }
  };

  const pushSection = (sectionType, entries) => {
    const id = `__${sectionType}__`;
    const hasChildren = entries.length > 0;
    const isExpanded = expanded(id, hasChildren, filtering);
    rows.push({
      kind: 'section',
      id,
      label: sectionLabels[sectionType] ?? sectionType,
      count: entries.length,
      depth: 0,
      hasChildren,
      isExpanded,
      sectionType,
    });
    if (isExpanded) pushNodes(entries, 1, id);
  };

  const metaEntries = filterDocumentTree(doc.metaNodes, { tokens, mode });
  const mainEntries = filterDocumentTree(doc.datasetNodes, { tokens, mode });

  if (doc.hasPart10Header && (metaEntries.length > 0 || (!hasQuery && (mode === 'all' || mode === 'meta')))) {
    pushSection('meta', metaEntries);
  }
  if (mainEntries.length > 0 || (!hasQuery && mode !== 'meta')) {
    pushSection('main', mainEntries);
  }
  return rows;
}
