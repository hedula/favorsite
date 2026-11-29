import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test, type BrowserContext, type Worker } from '@playwright/test';

const EXTENSION_PATH = path.resolve(process.cwd(), '.output/chrome-mv3');

let context: BrowserContext;
let sw: Worker;
let extensionId: string;
let userDataDir: string;

test.beforeAll(async () => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'favorsite-entry-'));
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1440, height: 900 },
    args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
  });
  [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15_000 });
  extensionId = new URL(sw.url()).host;
});

test.afterAll(async () => {
  await context?.close();
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

test('manifest declares contextMenus and the side panel command; menus are registered', async () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION_PATH, 'manifest.json'), 'utf8'));
  expect(manifest.permissions).toContain('contextMenus');
  expect(manifest.commands['open-side-panel'].suggested_key.default).toBe('Alt+Shift+F');

  // contextMenus has no getter; update() rejects for an id that was never created.
  // Menus are created in runtime.onInstalled, which can finish after the worker is up: wait for them.
  const readMenus = () => sw.evaluate(async () => {
    const ids = ['favorsite-save-page', 'favorsite-save-link', 'favorsite-open-studio'];
    const out: Record<string, boolean> = {};
    for (const id of ids) {
      out[id] = await chrome.contextMenus.update(id, {}).then(
        () => true,
        () => false,
      );
    }
    out.missing = await chrome.contextMenus.update('not-a-menu', {}).then(
      () => true,
      () => false,
    );
    return out;
  });
  await expect.poll(readMenus).toEqual({
    'favorsite-save-page': true,
    'favorsite-save-link': true,
    'favorsite-open-studio': true,
    missing: false,
  });
});

test('side panel saves a link picked from the right-click menu, then returns to the current page', async () => {
  const panel = await context.newPage();
  await panel.setViewportSize({ width: 360, height: 800 });
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await expect(panel.getByRole('heading', { name: '目前頁面' })).toBeVisible();

  // What the context-menu handler stores before the panel reads it.
  await panel.evaluate(() =>
    chrome.storage.session.set({
      'favorsite.pendingLink': { url: 'https://example.com/linked', title: 'Linked article', createdAt: Date.now() },
    }),
  );
  await expect(panel.getByRole('heading', { name: '要收藏的連結' })).toBeVisible();
  await expect(panel.getByText('https://example.com/linked')).toBeVisible();
  await expect(panel.getByRole('button', { name: '擷取截圖' })).toBeDisabled();
  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await panel.getByRole('button', { name: '加入書籤' }).click();
  await expect(panel.getByRole('status').filter({ hasText: '已加入' })).toBeVisible();
  await expect(panel.getByRole('heading', { name: '目前頁面' })).toBeVisible();
  const saved = await panel.evaluate(async () => {
    const found = await chrome.bookmarks.search({ url: 'https://example.com/linked' });
    const pending = await chrome.storage.session.get('favorsite.pendingLink');
    return { titles: found.map((b) => b.title), pending: pending['favorsite.pendingLink'] ?? null };
  });
  expect(saved).toEqual({ titles: ['Linked article'], pending: null });

  // Dismissing a pending link without saving.
  await panel.evaluate(() =>
    chrome.storage.session.set({
      'favorsite.pendingLink': { url: 'https://example.com/other', title: 'Other', createdAt: Date.now() },
    }),
  );
  await panel.getByRole('button', { name: '改回目前頁面' }).click();
  await expect(panel.getByRole('heading', { name: '目前頁面' })).toBeVisible();
  await panel.close();
});

test('settings shows the side panel shortcut and fits at 390px', async () => {
  const studio = await context.newPage();
  await studio.goto(`chrome-extension://${extensionId}/studio.html#settings`);
  await studio.getByText('Favorsite Studio', { exact: true }).waitFor();
  const dismiss = studio.getByRole('button', { name: '知道了' });
  if (await dismiss.isVisible()) await dismiss.click();
  const row = studio.locator('.settings-shortcut-row');
  await expect(row).toContainText('開啟側邊欄的快捷鍵');
  await expect(row.locator('kbd')).not.toHaveText('');
  await expect(row.getByRole('button', { name: '變更快捷鍵' })).toBeVisible();
  await studio.setViewportSize({ width: 390, height: 844 });
  expect(await studio.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await studio.close();
});
