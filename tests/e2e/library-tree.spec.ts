import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';

const EXTENSION_PATH = path.resolve(process.cwd(), '.output/chrome-mv3');

let context: BrowserContext;
let sw: Worker;
let page: Page;
let userDataDir: string;
let ids: Record<string, string>;

const row = (title: string) => page.locator('.tree-list [data-node-id]').filter({ has: page.locator(`#row-title-${ids[title]}`) });
const parentOf = (id: string) => sw.evaluate(async (nodeId) => (await chrome.bookmarks.get(nodeId))[0].parentId, id);

test.beforeAll(async () => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'favorsite-tree-'));
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1440, height: 900 },
    args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
  });
  [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15_000 });
  ids = await sw.evaluate(async () => {
    const mk = async (parentId: string, title: string, url?: string) =>
      (await chrome.bookmarks.create({ parentId, title, ...(url ? { url } : {}) })).id;
    const out: Record<string, string> = {};
    out.Work = await mk('1', 'Work');
    out.Specs = await mk(out.Work, 'Specs');
    out['Spec doc'] = await mk(out.Specs, 'Spec doc', 'https://spec.example/');
    out['Work note'] = await mk(out.Work, 'Work note', 'https://note.example/');
    out['Loose A'] = await mk('1', 'Loose A', 'https://a.example/');
    out['Loose B'] = await mk('1', 'Loose B', 'https://b.example/');
    out.Archive = await mk('2', 'Archive');
    return out;
  });
  page = await context.newPage();
  await page.goto(`chrome-extension://${new URL(sw.url()).host}/studio.html`);
  await page.getByText('Favorsite Studio', { exact: true }).waitFor();
  const dismiss = page.getByRole('button', { name: '知道了' });
  if (await dismiss.isVisible()) await dismiss.click();
});

test.afterAll(async () => {
  await context?.close();
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

test('one list: folders expand in place, sub-folders come first, and the expanded state is remembered', async () => {
  await expect(page.locator('.pane-left')).toHaveCount(0);
  await expect(row('Work')).toBeVisible();
  await expect(row('Specs')).toHaveCount(0);
  await page.getByRole('button', { name: '展開 Work' }).click();
  const order = await page.locator('.tree-list [data-node-id]').evaluateAll((els) => els.map((e) => e.textContent ?? ''));
  const specsAt = order.findIndex((t) => t.includes('Specs'));
  const noteAt = order.findIndex((t) => t.includes('Work note'));
  expect(specsAt).toBeGreaterThan(-1);
  expect(specsAt).toBeLessThan(noteAt);
  await page.reload();
  await expect(row('Specs')).toBeVisible();
  await page.getByRole('button', { name: '全部收合' }).click();
  await expect(row('Work')).toHaveCount(0);
  await page.getByRole('button', { name: '展開 書籤列' }).click();
  await page.getByRole('button', { name: '展開 其他書籤' }).click();
  await page.getByRole('button', { name: '展開 Work' }).click();
});

test('Shift+click selects the visible range including folder rows; the batch bar counts both kinds', async () => {
  await row('Specs').click({ position: { x: 700, y: 12 } });
  await row('Loose A').click({ position: { x: 700, y: 12 }, modifiers: ['Shift'] });
  // Specs, Work note, Loose A (Spec doc is hidden inside the collapsed Specs folder)
  await expect(page.locator('.tree-selection-bar')).toContainText('已選 2 個書籤、1 個資料夾');
  await row('Loose B').click({ position: { x: 700, y: 12 }, modifiers: ['ControlOrMeta'] });
  await expect(page.locator('.tree-selection-bar')).toContainText('已選 3 個書籤、1 個資料夾');
  await page.keyboard.press('Escape');
  await expect(page.locator('.tree-selection-bar')).not.toContainText('已選');
});

test('dragging a folder with its own bookmark moves only the folder; the destination opens; undo restores', async () => {
  await row('Work').click({ position: { x: 700, y: 12 } });
  await row('Work note').click({ position: { x: 700, y: 12 }, modifiers: ['ControlOrMeta'] });
  await row('Loose A').click({ position: { x: 700, y: 12 }, modifiers: ['ControlOrMeta'] });
  await row('Work').dragTo(row('Archive'));
  await expect(page.getByRole('status').filter({ hasText: '已將 2 項移到' })).toBeVisible();
  expect(await parentOf(ids.Work)).toBe(ids.Archive);
  expect(await parentOf(ids['Work note'])).toBe(ids.Work);
  expect(await parentOf(ids['Loose A'])).toBe(ids.Archive);
  await expect(page.getByRole('button', { name: '收合 Archive' })).toBeVisible();
  await expect(page.locator('.tree-selection-bar')).not.toContainText('已選');

  await page.getByRole('button', { name: '復原此批次' }).click();
  await expect(page.getByText(/已完整復原/)).toBeVisible();
  expect(await parentOf(ids.Work)).toBe('1');
  expect(await parentOf(ids['Loose A'])).toBe('1');
});

test('a folder cannot be dropped into its own sub-folder', async () => {
  await page.getByRole('button', { name: '展開 Specs' }).click();
  await row('Work').dragTo(row('Specs'));
  await expect(page.getByRole('status').filter({ hasText: '沒有搬移任何項目' })).toContainText('不能放進自己裡面');
  expect(await parentOf(ids.Work)).toBe('1');
});

test('filters keep only folders on the way to a match; focus limits the counts', async () => {
  await page.locator('.filter-pill', { hasText: '未分類' }).click();
  await expect(row('Loose A')).toBeVisible();
  await expect(row('Work')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '收合 書籤列' })).toBeDisabled();
  await page.locator('.filter-pill', { hasText: '全部' }).click();

  await row('Work').dblclick({ position: { x: 700, y: 12 } });
  await expect(page.locator('#bookmark-list-heading')).toContainText('Work');
  await expect(page.locator('.filter-pill', { hasText: '全部' })).toContainText('2');
  await expect(row('Loose A')).toHaveCount(0);
  await page.getByRole('button', { name: '← 全部書籤' }).click();
  await expect(row('Loose A')).toBeVisible();

  for (const width of [768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${width}px`).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
});
