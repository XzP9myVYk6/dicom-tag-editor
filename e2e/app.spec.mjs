import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { encapsulatedFile, largeFunctionalGroupsFile, undeclaredEucKrFile } from './dicomFixtures.mjs';

const SAME_ORIGIN = new Set(['127.0.0.1', 'localhost']);

async function openSample(page) {
  await page.goto('/');
  await page.click('#btn-welcome-sample');
  await expect(page.locator('#tree-body .tree-row[data-kind="tag"]').first()).toBeVisible();
}

async function openFile(page, name, buffer) {
  await page.goto('/');
  await page.setInputFiles('#file-input', { name, mimeType: 'application/dicom', buffer });
  await expect(page.locator('.file-tab.active')).toContainText(name.replace(/\.dcm$/, ''));
}

test('loads and opens a file with no console errors, CSP violations or third-party requests', async ({ page }) => {
  const errors = [];
  const foreign = [];
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (/^https?:$/.test(url.protocol) && !SAME_ORIGIN.has(url.hostname)) foreign.push(req.url());
  });
  await openSample(page);
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.fonts.check('12px "JetBrains Mono"'))).toBe(true);
  expect(foreign).toEqual([]);
  expect(errors).toEqual([]);
});

test('the Korean page loads its fonts and scripts without CSP errors', async ({ page }) => {
  const errors = [];
  const failed = [];
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('response', (res) => { if (res.status() >= 400) failed.push(`${res.status()} ${res.url()}`); });
  await page.goto('/ko/');
  await page.click('#btn-welcome-sample');
  await expect(page.locator('#tree-body .tree-row[data-kind="tag"]').first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  expect(await page.evaluate(() => document.fonts.check('16px "Pretendard Variable"', '가'))).toBe(true);
  expect(failed).toEqual([]);
  expect(errors).toEqual([]);
});

for (const width of [960, 1024, 1100, 1280, 1440]) {
  test(`tag Value column stays readable and the header stays inside the tree pane at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await openSample(page);
    const layout = await page.evaluate(() => {
      const pane = document.getElementById('tree-pane').getBoundingClientRect();
      const body = document.getElementById('tree-body').getBoundingClientRect();
      const header = document.getElementById('tree-table-header').getBoundingClientRect();
      const val = document.querySelector('#tree-body .tree-row[data-kind="tag"] .col-val').getBoundingClientRect();
      return {
        valueVisible: Math.min(val.right, body.right) - val.left,
        headerRight: header.right,
        paneRight: pane.right,
      };
    });
    expect(layout.valueVisible).toBeGreaterThanOrEqual(90);
    expect(layout.headerRight).toBeLessThanOrEqual(layout.paneRight + 1);
  });
}

test.describe('phone layout', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('Save and Settings stay on screen and filter chips do not wrap', async ({ page }) => {
    await openSample(page);
    for (const id of ['#btn-save-main', '#btn-save-menu', '#btn-settings']) {
      const box = await page.locator(id).boundingBox();
      expect(box, id).not.toBeNull();
      expect(box.x, id).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width, id).toBeLessThanOrEqual(390);
    }
    const chipHeights = await page.locator('#filter-chips .chip').evaluateAll((chips) => chips.map((c) => c.getBoundingClientRect().height));
    for (const height of chipHeights) expect(height).toBeLessThan(34);
  });
});

test('large trees render a window of rows, and a palette jump expands only the target path', async ({ page }) => {
  const frames = 3000; // 27,000+ tags, like an enhanced multi-frame functional groups sequence
  await page.setViewportSize({ width: 1440, height: 900 });
  await openFile(page, 'large-groups.dcm', largeFunctionalGroupsFile(frames));

  const started = Date.now();
  await page.click('#btn-expand-all');
  await expect(page.locator('#tree-body')).toHaveClass(/is-virtual/);
  expect(Date.now() - started).toBeLessThan(2000);
  expect(await page.locator('#tree-body .tree-row').count()).toBeLessThan(200);

  // End selects the last row; it must be mounted, selected, and in view.
  await page.locator('#tree-body .tree-row[data-kind="tag"]').first().click();
  await page.keyboard.press('End');
  const last = page.locator('#tree-body .tree-row.selected');
  await expect(last).toContainText(`${frames - 1}\\${frames - 1}`);
  await expect(last).toBeInViewport();

  // Collapse, then jump to one nested tag through the command palette.
  await page.click('#btn-collapse-all');
  await page.keyboard.press('Control+k');
  await page.fill('#cmd-palette-input', 'value 1234_5');
  await page.locator('.cmd-item .mono', { hasText: '(0020,900A)' }).first().click();
  const selected = page.locator('#tree-body .tree-row.selected');
  await expect(selected).toContainText('value 1234_5');
  await expect(selected).toBeInViewport();
  const rowsTall = await page.evaluate(() => {
    const body = document.getElementById('tree-body');
    return body.scrollHeight / parseFloat(getComputedStyle(body).getPropertyValue('--tree-row-h') || '31');
  });
  // The sequence shows its item rows plus one expanded item; expand-all would be about 9x taller.
  expect(rowsTall).toBeLessThan(frames + 100);
});

const codecFixture = (name) => readFileSync(new URL(`../tests/fixtures/codecs/${name}`, import.meta.url));
for (const [label, ts, file] of [
  ['JPEG 2000', '1.2.840.10008.1.2.4.90', 'gray16s.j2k'],
  ['JPEG-LS', '1.2.840.10008.1.2.4.80', 'gray16s.jls'],
  ['HTJ2K', '1.2.840.10008.1.2.4.201', 'gray16s.htj2k'],
]) {
  test(`${label} pixel data previews through the vendored WASM decoder`, async ({ page }) => {
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
    await page.setViewportSize({ width: 1440, height: 900 });
    await openFile(page, `codec-${file}.dcm`, encapsulatedFile(ts, codecFixture(file), { rows: 48, cols: 64, bits: 16, signed: true }));
    const canvas = page.locator('#pixel-container #pixel-canvas');
    await expect(canvas).toBeVisible();
    await expect(page.locator('#pixel-container .pixel-unsupported')).toHaveCount(0);
    expect(await canvas.evaluate((c) => [c.width, c.height])).toEqual([64, 48]);
    expect(errors).toEqual([]);
  });
}

test('saving with VR violations lists each tag, value and rule before anything is written', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSample(page);
  const row = page.locator('#tree-body .tree-row[data-kind="tag"]', { hasText: '(0010,0030)' });
  await row.locator('.col-val').dblclick();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('19x0');
  await page.keyboard.press('Enter');

  await page.click('#btn-save-main');
  const dialog = page.locator('[data-modal-kind="invalid-save"]');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('(0010,0030)');
  await expect(dialog).toContainText('PatientBirthDate');
  await expect(dialog).toContainText('19x0');
  expect(await dialog.locator('.invalid-msgs li').count()).toBeGreaterThan(0);

  // Cancel writes nothing; "Go to tag" closes and selects the offending row.
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await page.locator('#tree-body .tree-row[data-kind="tag"]').first().click();
  await page.click('#btn-save-main');
  await page.locator('[data-invalid-jump]').first().click();
  await expect(page.locator('#tree-body .tree-row.selected')).toContainText('(0010,0030)');
});

test('warnings open a notice that stays until dismissed and can be copied', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openSample(page);
  await page.keyboard.press('Control+k');
  await page.fill('#cmd-palette-input', 'Add Tag');
  await page.keyboard.press('Enter');
  await page.fill('#add-tag-input', '0010,0010');
  await page.click('#btn-confirm-add');

  const notice = page.locator('dialog.notice-dialog[open]');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('(0010,0010)');
  await page.waitForTimeout(5000); // toasts are gone by now; the notice must not be
  await expect(notice).toBeVisible();
  await notice.locator('[data-notice-copy]').click();
  await expect(notice.locator('[data-notice-copy]')).toContainText('Copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('(0010,0010)');
  await page.keyboard.press('Escape');
  await expect(notice).toHaveCount(0);
});

test('EUC-KR text without a declared charset is shown as Hangul and can be converted to UTF-8', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openFile(page, 'undeclared-euckr.dcm', undeclaredEucKrFile());
  const row = page.locator('#tree-body .tree-row[data-kind="tag"]', { hasText: '(0010,0010)' });
  await expect(row).toContainText('홍^길동');
  await row.click();
  const guessed = page.locator('[data-charset-guessed="euc-kr"]');
  await expect(guessed).toContainText('EUC-KR');
  await guessed.locator('[data-action="convert-utf8"]').click();
  await expect(page.locator('#tree-body .tree-row[data-kind="tag"]', { hasText: '(0008,0005)' })).toContainText('ISO_IR 192');
  await expect(page.locator('[data-charset-guessed]')).toHaveCount(0);

  // The setting changes how the same bytes read (files with history are skipped, so reopen).
  await page.keyboard.press('Control+,');
  await page.selectOption('#set-undeclared-charset', 'none');
  await page.keyboard.press('Escape');
  await openFile(page, 'undeclared-euckr-2.dcm', undeclaredEucKrFile());
  await expect(page.locator('#tree-body .tree-row[data-kind="tag"]', { hasText: '(0010,0010)' })).not.toContainText('홍');
});
