import { isSrDocument } from '../dicom/srParser.js';
import { t } from '../i18n.js';
import { icons } from '../ui/icons.js';
import { hasPixelData } from './store.js';

export function deriveWorkspaceViewState(store, { canFolderSave = false } = {}) {
  const doc = store.doc;
  const hasDoc = Boolean(doc);
  const fileCount = store.files.length;
  const hasPixel = hasDoc && hasPixelData(doc);
  const isSr = hasDoc && isSrDocument(doc);
  const { viewMode, mobileTab, isBusy: busy } = store;
  const canCompare = hasDoc && fileCount >= 2;
  const inCompare = canCompare && viewMode === 'compare';
  const inPixel = hasPixel && viewMode === 'pixel';
  const inSr = isSr && viewMode === 'sr';
  const inRaw = hasDoc && viewMode === 'raw';
  const specialView = inCompare || inPixel || inSr || inRaw;
  const inTree = hasDoc && !specialView;
  const canDiff = hasDoc && !inCompare;
  const canEdit = canDiff && !busy;
  const hasFileHandle = hasDoc && Boolean(store.fileHandle);
  const canSaveAllZip = fileCount >= 2 && !busy;
  const availableViews = [
    hasDoc && 'tree', hasPixel && 'pixel', isSr && 'sr', hasDoc && 'raw', canCompare && 'compare',
  ].filter(Boolean);

  return {
    doc, hasDoc, fileCount, hasPixel, isSr, viewMode, inCompare, inPixel, inSr, inRaw, inTree,
    busy, canEdit, availableViews, hasFileHandle, canFolderSave, canDiff, canSaveAllZip,
    canUndo: canEdit && store.canUndo(),
    canRedo: canEdit && store.canRedo(),
    canSaveDirect: canEdit && hasFileHandle,
    canSaveAllFolder: canSaveAllZip && canFolderSave,
    canOpenMenus: hasDoc && !busy,
    showFiles: store.showFileList && fileCount > 0,
    syncPixelOnLayout: viewMode === 'tree' || viewMode === 'pixel',
    mobileTab,
    mobileActiveTab: !specialView || mobileTab === 'files' ? mobileTab : null,
  };
}

const EDIT_MENU = ['add-tag', 'batch-edit', null, 'anonymize', 'qa-check'];
const SAVE_MENU = [
  'export-pixel-png', 'export-sr-md', 'export-raw', null,
  'save-direct', 'save-as', null, 'save-all-folder', 'save-all-zip',
];

const viewCommands = [
  ['tree', 'tree', 'viewModeTree', 'tree tags inspector view'],
  ['pixel', 'image', 'viewModePixel', 'pixel image viewer preview full'],
  ['sr', 'fileText', 'viewModeSr', 'sr structured report clinical'],
  ['raw', 'code', 'viewModeRaw', 'raw dcmdump json hex'],
  ['compare', 'compare', 'btnCompare', 'compare diff side by side'],
];

function shortcut(key, options = {}) {
  return {
    key,
    code: key === ',' ? 'Comma' : `Key${key.toUpperCase()}`,
    modifier: 'primary',
    ...options,
  };
}

function matchesShortcut(event, binding) {
  if (binding.modifier === 'primary' && (!(event.ctrlKey || event.metaKey) || event.altKey)) return false;
  if (binding.modifier === 'alt' && (!event.altKey || event.ctrlKey || event.metaKey)) return false;
  if (binding.shift !== undefined && Boolean(event.shiftKey) !== binding.shift) return false;
  return event.key.toLowerCase() === binding.key || (binding.code && event.code === binding.code);
}

/**
 * @param {{ store: import('./store.js').AppStore, actions?: Record<string, (...args: any[]) => any> }} deps
 *   `actions` are the host's UI callbacks (open dialogs, save, export, ...); each one is optional.
 */
export function createWorkspaceController({ store, actions = {} }) {
  const getViewState = () => deriveWorkspaceViewState(store, { canFolderSave: actions.canFolderSave?.() });
  const canEdit = (state) => state.canEdit;
  const hasDoc = (state) => state.hasDoc;
  const canEditHistoryShortcut = (state, context) => state.canEdit && !context.inTextEditor;
  const hasFileHandle = (state) => state.hasFileHandle;
  const commands = {
    open: {
      label: 'btnOpen', icon: 'folderOpen', keywords: 'open file dcm load',
      keys: [shortcut('o')], run: () => actions.openFiles?.(),
    },
    sample: {
      label: 'welcomeBtnSample', icon: 'sparkles', keywords: 'sample ct demo test',
      run: () => actions.loadSample?.(),
    },
    ...Object.fromEntries(viewCommands.map(([mode, icon, label, keywords]) => [`view-${mode}`, {
      label, icon, keywords,
      enabled: (state) => state.availableViews.includes(mode),
      keys: mode === 'tree' ? [{
        key: 'escape', capture: (state, context) => state.viewMode !== 'tree' && !context.inFormControl,
      }] : [],
      run: () => store.setViewMode(mode),
    }])),
    'add-tag': {
      label: 'btnAddTag', icon: 'plus', keywords: 'add new tag element',
      enabled: canEdit, run: () => actions.addTag?.(),
    },
    'batch-edit': {
      label: 'fileListBatchEdit', icon: 'sliders', keywords: 'batch multi file edit',
      enabled: (state) => state.fileCount > 0 && !state.busy,
      paletteVisible: canEdit,
      menuHint: (state) => state.fileCount > 1 ? String(state.fileCount) : '',
      run: () => actions.batchEdit?.(),
    },
    anonymize: {
      label: 'btnAnonymize', icon: 'shield', keywords: 'anonymize phi hipaa deidentify strip',
      enabled: canEdit, run: () => actions.anonymize?.(),
    },
    'qa-check': {
      label: 'btnQaCheck', icon: 'checkCircle', keywords: 'qa check validate conformance integrity',
      enabled: canEdit, run: () => actions.qaCheck?.(),
    },
    diff: {
      label: 'btnDiff', icon: 'diff', keywords: 'diff changes summary',
      enabled: (state) => state.canDiff, paletteVisible: canEdit, run: () => actions.showDiff?.(),
    },
    'filter-phi': {
      label: 'qaFilterPhiBtn', icon: 'shield', keywords: 'phi filter patient privacy',
      enabled: hasDoc,
      run: () => {
        store.setViewMode('tree');
        store.setSearchQuery('');
        store.setFilterMode('phi');
      },
    },
    'export-pixel-png': {
      label: 'saveMenuExportPng', icon: 'image', paletteIcon: 'download',
      keywords: 'pixel png image export screenshot',
      enabled: (state) => state.hasPixel, menuVisible: (state) => state.inPixel,
      run: () => actions.exportPixel?.(),
    },
    'export-sr-md': {
      label: 'saveMenuExportSr', icon: 'fileText', paletteIcon: 'download',
      keywords: 'sr markdown export report',
      enabled: (state) => state.isSr, menuVisible: (state) => state.inSr,
      run: (state) => {
        if (!state.inSr) store.setViewMode('sr');
        return actions.exportSr?.();
      },
    },
    'export-raw': {
      label: 'saveMenuExportRaw', icon: 'code',
      labelParams: () => ({ ext: actions.getRawExportExtension?.() }),
      enabled: (state) => state.inRaw, menuVisible: (state) => state.inRaw,
      run: () => actions.exportRaw?.(),
    },
    'save-direct': {
      label: 'saveMenuOverwrite', icon: 'save', keywords: 'save overwrite direct dcm',
      enabled: (state) => state.canSaveDirect, menuVisible: hasFileHandle,
      keys: [shortcut('s', { shift: false, capture: hasDoc, when: hasFileHandle, beforeRun: flushEdit })],
      run: () => actions.saveDirect?.(),
    },
    'save-as': {
      label: 'saveMenuSaveAs', icon: 'download', keywords: 'save as export download dcm',
      enabled: canEdit,
      keys: [
        shortcut('s', { shift: false, capture: hasDoc, when: (state) => !state.hasFileHandle, beforeRun: flushEdit }),
        shortcut('s', { shift: true, capture: hasDoc, beforeRun: flushEdit }),
      ],
      run: () => actions.saveAs?.(),
    },
    'save-all-folder': {
      label: 'saveMenuAllFolder', icon: 'folderOpen',
      labelParams: (state) => ({ n: state.fileCount }),
      title: (state) => state.canFolderSave ? '' : t('saveMenuAllFolderUnsupported'),
      enabled: (state) => state.canSaveAllFolder,
      run: () => actions.saveAllFolder?.(),
    },
    'save-all-zip': {
      label: 'saveMenuAllZip', icon: 'archive',
      labelParams: (state) => ({ n: state.fileCount }),
      enabled: (state) => state.canSaveAllZip,
      run: () => actions.saveAllZip?.(),
    },
    'toggle-theme': {
      label: () => store.theme === 'dark' ? 'settingsThemeLight' : 'settingsThemeDark',
      icon: () => store.theme === 'dark' ? 'sun' : 'moon', keywords: 'theme dark light mode',
      run: () => store.setTheme(store.theme === 'dark' ? 'light' : 'dark'),
    },
    'toggle-ui': {
      label: () => store.uiStyle === 'modern' ? 'settingsUiRaw' : 'settingsUiModern',
      icon: () => store.uiStyle === 'modern' ? 'code' : 'layers', keywords: 'ui style modern terminal raw',
      run: () => store.setUiStyle(store.uiStyle === 'modern' ? 'raw' : 'modern'),
    },
    settings: {
      label: 'modalSettingsTitle', icon: 'settings', keywords: 'settings preferences language shortcuts',
      keys: [shortcut(',', { shift: false, modal: 'settings', once: true })],
      run: () => actions.openSettings?.(),
    },
    palette: {
      keys: [shortcut('k', { shift: false, modal: 'palette', once: true })],
      run: (state) => actions.openPalette?.(getCommandPaletteItems(state)),
    },
    'close-tab': {
      enabled: (state) => state.inCompare || Boolean(store.activeFileId),
      keys: [shortcut('w', {
        modifier: 'alt', shift: false, once: true, guard: (context) => !context.inCloseTabInput,
      })],
      run: (state) => state.inCompare ? store.exitCompareMode() : actions.closeFile?.(store.activeFileId),
    },
    'focus-search': {
      enabled: (state) => state.hasDoc && !state.inPixel,
      keys: [shortcut('f')],
      run: (state) => actions.focusSearch?.(state.viewMode),
    },
    undo: {
      enabled: (state) => state.canUndo,
      keys: [shortcut('z', { shift: false, capture: canEditHistoryShortcut })],
      run: () => store.undo(),
    },
    redo: {
      enabled: (state) => state.canRedo,
      keys: [shortcut('z', { shift: true, capture: canEditHistoryShortcut }),
        shortcut('y', { capture: canEditHistoryShortcut })],
      run: () => store.redo(),
    },
  };
  const bindings = Object.entries(commands).flatMap(([id, command]) =>
    (command.keys || []).map((binding) => ({ id, ...binding }))
  );

  function flushEdit() {
    actions.flushInlineEdit?.();
  }

  function isEnabled(command, state) {
    return !command.enabled || command.enabled(state);
  }

  function runCommand(id, state = getViewState()) {
    const command = Object.hasOwn(commands, id) && commands[id];
    if (command && isEnabled(command, state)) return command.run(state);
  }

  function describeCommand(id, state, palette = false) {
    const command = commands[id];
    const resolve = (value) => typeof value === 'function' ? value(state) : value;
    const key = command.keys?.find((binding) => !binding.when || binding.when(state));
    const keyHint = key?.modifier === 'primary' ? `Ctrl+${key.shift ? 'Shift+' : ''}${key.key.toUpperCase()}` : '';
    const icon = palette && command.paletteIcon ? command.paletteIcon : command.icon;
    return {
      id,
      label: t(resolve(command.label), command.labelParams?.(state)),
      icon: icons[resolve(icon)](14),
      keywords: command.keywords,
      shortcut: palette ? keyHint : command.menuHint?.(state) ?? keyHint,
      title: command.title?.(state),
      disabled: !isEnabled(command, state),
      action: () => runCommand(id),
    };
  }

  function getMenuItems(layout, state = getViewState()) {
    /** @type {Array<{ sep?: boolean } & Record<string, any>>} */
    const items = [];
    for (const id of layout) {
      if (id === null) {
        if (items.length && !items.at(-1).sep) items.push({ sep: true });
      } else if (!commands[id].menuVisible || commands[id].menuVisible(state)) {
        items.push(describeCommand(id, state));
      }
    }
    return items;
  }

  function getCommandPaletteItems(state = getViewState()) {
    // The palette renders actionable rows only; menus can also display disabled entries.
    return Object.entries(commands)
      .filter(([, command]) => command.keywords && isEnabled(command, state)
        && (!command.paletteVisible || command.paletteVisible(state)))
      .map(([id]) => describeCommand(id, state, true));
  }

  function handleKeyDown(event, context = {}) {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.getModifierState?.('AltGraph')) {
      return false;
    }
    const matching = bindings.filter((binding) => matchesShortcut(event, binding));
    if (!matching.length) return false;

    const state = getViewState();
    const binding = matching.find((candidate) => !candidate.when || candidate.when(state));
    if (!binding || (binding.once && event.repeat)) return false;
    if (binding.guard && !binding.guard(context)) return false;
    const modal = context.modal;
    if (modal) {
      if (modal !== binding.modal) return false;
      event.preventDefault();
      actions.closeModal?.();
      return true;
    }

    const enabled = isEnabled(commands[binding.id], state);
    const capture = binding.capture ? binding.capture(state, context) : enabled;
    if (!capture) return false;
    event.preventDefault();
    if (enabled) {
      binding.beforeRun?.();
      runCommand(binding.id, binding.beforeRun ? getViewState() : state);
    }
    return true;
  }

  async function switchFile(id) {
    const entry = store.files.find((file) => file.id === id) || null;
    try {
      await store.switchToFile(id);
      return store.activeFileId === id;
    } catch (err) {
      try {
        actions.onSwitchError?.(err, entry);
      } finally {
        actions.renderFiles?.();
      }
      return false;
    }
  }

  return {
    getViewState,
    getEditMenuItems: () => getMenuItems(EDIT_MENU),
    getSaveMenuItems: () => getMenuItems(SAVE_MENU),
    getCommandPaletteItems,
    runCommand,
    saveActive() {
      const state = getViewState();
      return runCommand(state.hasFileHandle ? 'save-direct' : 'save-as', state);
    },
    selectMobileTab(tab) {
      if (tab !== 'files') store.setViewMode('tree');
      store.setMobileTab(tab);
    },
    handleKeyDown,
    switchFile,
  };
}
