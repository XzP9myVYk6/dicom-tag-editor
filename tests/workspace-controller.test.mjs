import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDicomBuffer } from '../src/dicom/parser.js';
import { generateSampleDicomBuffer } from '../src/dicom/sampleGenerator.js';
import { AppStore } from '../src/state/store.js';
import { createWorkspaceController, deriveWorkspaceViewState } from '../src/state/workspaceController.js';

const sampleBytes = await generateSampleDicomBuffer();
const parseSample = (name = 'image.dcm') => parseDicomBuffer(sampleBytes.slice(0), name);
const patientName = (doc) => doc.datasetNodes.find((node) => node.tag === '00100010');
const menuItem = (items, id) => items.find((item) => item.id === id);
const fileHandle = { name: 'image.dcm' };

function press(controller, key, properties = {}, context) {
  const event = {
    key,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    ...properties,
  };
  const handled = controller.handleKeyDown(event, context);
  assert.equal(handled, event.defaultPrevented && !properties.defaultPrevented);
  return handled;
}

test('deriveWorkspaceViewState tracks available views, history, save and mobile layout', async () => {
  const store = new AppStore();
  const state = (canFolderSave = true) => deriveWorkspaceViewState(store, { canFolderSave });
  assert.deepEqual(state().availableViews, []);
  assert.equal(state().fileCount, 0);
  for (const key of [
    'hasDoc', 'hasPixel', 'isSr', 'inCompare', 'inPixel', 'inSr', 'inRaw', 'inTree',
    'busy', 'canEdit', 'canUndo', 'canRedo', 'canSaveDirect', 'canSaveAllFolder',
  ]) {
    assert.equal(state()[key], false, key);
  }

  const image = await parseSample();
  store.loadDocument(image, fileHandle);
  assert.equal(state().hasDoc, true);
  assert.equal(state().fileCount, 1);
  assert.equal(state().hasPixel, true);
  assert.equal(state().isSr, false);
  assert.deepEqual(state().availableViews, ['tree', 'pixel', 'raw']);
  assert.equal(state().inTree, true);
  assert.equal(state().canSaveDirect, true);
  assert.equal(state().canSaveAllFolder, false);
  store.updateNodeValue(patientName(image).id, 'EDITED');
  assert.equal(state().canUndo, true);
  store.undo();
  assert.equal(state().canRedo, true);
  store.setMobileTab('inspector');
  assert.equal(state().mobileActiveTab, 'inspector');
  store.setViewMode('pixel');
  assert.equal(state().inPixel, true);
  assert.equal(state().viewMode, 'pixel');
  assert.equal(state().mobileActiveTab, null);

  const metadata = await parseSample('metadata.dcm');
  metadata.datasetNodes = metadata.datasetNodes.filter((node) => node.tag !== '7FE00010');
  store.loadDocument(metadata);
  assert.equal(state().hasPixel, false);
  assert.equal(state().isSr, false);
  assert.deepEqual(state().availableViews, ['tree', 'raw']);
  assert.equal(state().canSaveDirect, false);
  store.setViewMode('raw');
  assert.equal(state().inRaw, true);
  assert.equal(state().inTree, false);

  const report = await parseSample('report.dcm');
  report.datasetNodes = report.datasetNodes.filter((node) => node.tag !== '7FE00010');
  report.datasetNodes.find((node) => node.tag === '00080060').value = 'SR';
  store.loadDocument(report);
  assert.deepEqual(state().availableViews, ['tree', 'sr', 'raw']);
  assert.equal(state().isSr, true);
  assert.equal(state().hasPixel, false);
  store.setViewMode('sr');
  assert.equal(state().inSr, true);
  assert.equal(state().mobileActiveTab, null);

  store.loadDocument(image, fileHandle, { append: true });
  assert.equal(state().fileCount, 2);
  assert.deepEqual(state().availableViews, ['tree', 'pixel', 'raw', 'compare']);
  assert.equal(state().canSaveAllFolder, true);
  assert.equal(state(false).canSaveAllFolder, false);
  store.updateNodeValue(patientName(image).id, 'EDITED AGAIN');
  store.enterCompareMode();
  assert.equal(state().inCompare, true);
  assert.equal(state().inTree, false);
  assert.equal(state().canEdit, false);
  assert.equal(state().canUndo, false);
  assert.equal(state().canSaveDirect, false);
  assert.equal(state().canSaveAllFolder, true);
  store.setMobileTab('files');
  assert.equal(state().mobileActiveTab, 'files');

  store.exitCompareMode();
  await store.runBusy(() => {
    assert.equal(state().busy, true);
    assert.equal(state().canEdit, false);
    assert.equal(state().canUndo, false);
    assert.equal(state().canRedo, false);
    assert.equal(state().canSaveDirect, false);
    assert.equal(state().canSaveAllFolder, false);
  });
  assert.equal(state().busy, false);
  assert.equal(state().canUndo, true);
});

test('menus and palette share command eligibility and actions across view and busy changes', async () => {
  const store = new AppStore();
  let canFolderSave = false;
  const calls = [];
  const controller = createWorkspaceController({
    store,
    actions: {
      canFolderSave: () => canFolderSave,
      addTag: () => calls.push('add-tag'),
      batchEdit: () => calls.push('batch-edit'),
      saveAs: () => calls.push('save-as'),
      exportPixel: () => calls.push('export-pixel-png'),
      getRawExportExtension: () => '.json',
    },
  });
  const edit = (id) => menuItem(controller.getEditMenuItems(), id);
  const save = (id) => menuItem(controller.getSaveMenuItems(), id);
  const palette = (id) => menuItem(controller.getCommandPaletteItems(), id);
  const editIds = ['add-tag', 'batch-edit', 'anonymize', 'qa-check'];
  for (const id of editIds) {
    assert.equal(edit(id).disabled, true);
    assert.equal(palette(id), undefined);
  }
  assert.equal(save('save-direct'), undefined);
  assert.equal(save('save-as').disabled, true);
  assert.equal(palette('save-as'), undefined);

  store.loadDocument(await parseSample(), fileHandle);
  for (const id of editIds) assert.equal(edit(id).disabled, palette(id).disabled);
  for (const id of ['save-direct', 'save-as']) {
    assert.equal(save(id).disabled, palette(id).disabled);
    assert.equal(save(id).shortcut, palette(id).shortcut);
  }
  const staleAdd = palette('add-tag').action;
  edit('add-tag').action();
  palette('add-tag').action();
  assert.equal(save('export-pixel-png'), undefined);
  palette('export-pixel-png').action();
  store.setViewMode('pixel');
  assert.equal(save('export-pixel-png').disabled, palette('export-pixel-png').disabled);
  assert.deepEqual(controller.getSaveMenuItems().slice(0, 2).map((item) => item.id ?? item.sep), [
    'export-pixel-png', true,
  ]);
  store.setViewMode('raw');
  assert.match(save('export-raw').label, /\.json/);
  assert.equal(palette('export-raw'), undefined);

  const report = await parseSample('sr.dcm');
  report.datasetNodes.find((node) => node.tag === '00080060').value = 'SR';
  store.loadDocument(report, fileHandle, { append: true });
  palette('export-sr-md').action();
  assert.equal(store.viewMode, 'sr');
  assert.equal(save('export-sr-md').disabled, palette('export-sr-md').disabled);
  assert.equal(save('save-all-folder').disabled, true);
  assert.ok(save('save-all-folder').title);
  canFolderSave = true;

  store.enterCompareMode();
  for (const id of ['add-tag', 'anonymize', 'qa-check']) {
    assert.equal(edit(id).disabled, true);
    assert.equal(palette(id), undefined);
  }
  assert.equal(edit('batch-edit').disabled, false);
  assert.equal(edit('batch-edit').shortcut, '2');
  assert.equal(palette('batch-edit'), undefined);
  edit('batch-edit').action();
  for (const id of ['save-direct', 'save-as']) {
    assert.equal(save(id).disabled, true);
    assert.equal(palette(id), undefined);
  }
  assert.equal(save('save-all-folder').disabled, false);
  assert.equal(save('save-all-zip').disabled, false);
  staleAdd();

  store.exitCompareMode();
  await store.runBusy(() => {
    for (const id of editIds) {
      assert.equal(edit(id).disabled, true);
      assert.equal(palette(id), undefined);
    }
    for (const id of ['save-direct', 'save-as', 'save-all-folder', 'save-all-zip']) {
      assert.equal(save(id).disabled, true);
      assert.equal(palette(id), undefined);
    }
    save('save-as').action();
    staleAdd();
  });
  assert.deepEqual(calls, ['add-tag', 'add-tag', 'export-pixel-png', 'batch-edit']);
  save('save-as').action();
  palette('save-as').action();
  assert.deepEqual(calls.slice(-2), ['save-as', 'save-as']);
});

test('keyboard routes shared commands and preserves browser, modal and input guards', async () => {
  const store = new AppStore();
  const calls = [];
  const controller = createWorkspaceController({
    store,
    actions: {
      openFiles: () => calls.push('open'),
      openPalette: (items) => calls.push(items[0].id === 'open' ? 'palette' : 'invalid palette'),
      openSettings: () => calls.push('settings'),
      closeModal: () => calls.push('close-modal'),
      saveDirect: () => calls.push('save-direct'),
      saveAs: () => calls.push('save-as'),
      flushInlineEdit: () => calls.push('flush'),
      focusSearch: (view) => calls.push(`search:${view}`),
      closeFile: (id) => calls.push(id),
    },
  });
  const ctrl = (key, modifiers, context) => press(controller, key, { ctrlKey: true, ...modifiers }, context);
  assert.equal(ctrl('s'), false);
  assert.equal(ctrl('o', { isComposing: true }), false);
  assert.equal(ctrl('o', { keyCode: 229 }), false);
  assert.equal(ctrl('o', { defaultPrevented: true }), false);
  assert.equal(ctrl('o', { altKey: true }), false);
  assert.equal(ctrl('o', { getModifierState: (key) => key === 'AltGraph' }), false);
  assert.deepEqual(calls, []);
  assert.equal(press(controller, 'ø', { code: 'KeyO', metaKey: true }), true);
  assert.equal(ctrl('k', { repeat: true }), false);
  assert.equal(ctrl('k', { shiftKey: true }), false);
  assert.equal(ctrl('k', {}, { modal: 'other' }), false);
  assert.equal(ctrl('k'), true);
  assert.equal(ctrl('k', {}, { modal: 'palette' }), true);
  assert.equal(ctrl(','), true);
  assert.equal(ctrl(',', {}, { modal: 'settings' }), true);
  assert.deepEqual(calls.splice(0), ['open', 'palette', 'close-modal', 'settings', 'close-modal']);

  const image = await parseSample();
  store.loadDocument(image, fileHandle);
  assert.equal(ctrl('s'), true);
  assert.equal(ctrl('S', { shiftKey: true }), true);
  store.fileHandle = null;
  assert.equal(ctrl('s'), true);
  assert.deepEqual(calls.splice(0), ['flush', 'save-direct', 'flush', 'save-as', 'flush', 'save-as']);

  const node = patientName(image);
  const original = node.value;
  store.updateNodeValue(node.id, 'EDITED');
  assert.equal(ctrl('z', {}, { inTextEditor: true }), false);
  assert.equal(node.value, 'EDITED');
  assert.equal(ctrl('z'), true);
  assert.equal(node.value, original);
  assert.equal(ctrl('Z', { shiftKey: true }), true);
  assert.equal(node.value, 'EDITED');
  assert.equal(ctrl('z'), true);
  assert.equal(ctrl('y'), true);
  assert.equal(node.value, 'EDITED');

  await store.runBusy(() => {
    assert.equal(ctrl('s'), true);
    assert.equal(ctrl('z'), false);
    assert.equal(ctrl('y'), false);
  });
  store.setViewMode('pixel');
  assert.equal(ctrl('f'), false);
  assert.equal(press(controller, 'Escape', {}, { inFormControl: true }), false);
  assert.equal(press(controller, 'Escape'), true);
  assert.equal(store.viewMode, 'tree');
  assert.equal(ctrl('f'), true);
  store.setViewMode('raw');
  assert.equal(ctrl('f'), true);
  store.loadDocument(await parseSample('other.dcm'), null, { append: true });
  store.enterCompareMode();
  assert.equal(ctrl('s'), true);
  assert.equal(ctrl('z'), false);
  assert.equal(ctrl('f'), true);
  assert.deepEqual(calls.splice(0), ['search:tree', 'search:raw', 'search:compare']);
  assert.equal(press(controller, 'w', { altKey: true, repeat: true }), false);
  assert.equal(press(controller, 'w', { altKey: true }, { inCloseTabInput: true }), false);
  assert.equal(press(controller, 'w', { altKey: true }), true);
  assert.equal(store.compareMode, false);
  assert.deepEqual(calls, []);
  assert.equal(press(controller, 'w', { altKey: true }), true);
  assert.deepEqual(calls, [store.activeFileId]);
});

test('switchFile reports a corrupt lazy file, renders its badge and can switch again', async () => {
  const store = new AppStore();
  await store.loadFileItems([
    { name: 'active.dcm', arrayBuffer: sampleBytes.slice(0) },
    { name: 'broken.dcm', arrayBuffer: Uint8Array.of(0x89, 0x50, 0x4e, 0x47).buffer },
    { name: 'other.dcm', arrayBuffer: sampleBytes.slice(0) },
  ]);
  const [active, broken, other] = store.files;
  assert.equal(broken.doc, null);
  assert.equal(other.doc, null);
  const events = [];
  const controller = createWorkspaceController({
    store,
    actions: {
      onSwitchError: (error, entry) => {
        assert.ok(error instanceof Error);
        assert.equal(entry, broken);
        assert.equal(entry.error, error.message);
        events.push('error');
      },
      renderFiles: () => events.push('render'),
    },
  });
  assert.equal(await controller.switchFile(active.id), true);
  store.enterCompareMode();
  assert.equal(await controller.switchFile(broken.id), false);
  assert.deepEqual(events, ['error', 'render']);
  assert.equal(store.activeFileId, active.id);
  assert.equal(store.viewMode, 'compare');
  assert.equal(await controller.switchFile(other.id), true);
  assert.equal(store.activeFileId, other.id);
  assert.ok(other.doc);
  assert.equal(store.viewMode, 'tree');
  assert.equal(await controller.switchFile('missing'), false);
  assert.deepEqual(events, ['error', 'render']);
});
