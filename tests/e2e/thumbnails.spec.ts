import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test } from '@playwright/test';

const BUILD_PATH = path.resolve(process.cwd(), '.output/chrome-mv3');

/**
 * A toolbar click cannot be simulated in headless Chromium, so this copy of the build is
 * granted <all_urls> to stand in for the activeTab grant captureVisibleTab needs.
 */
function extensionWithHostAccess(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favorsite-thumb-ext-'));
  fs.cpSync(BUILD_PATH, dir, { recursive: true });
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.host_permissions = ['<all_urls>'];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  return dir;
}

test.describe('Screenshot previews (real Chromium profile)', () => {
  test('captures on demand and on bookmark, shows the grid, and previews with Space and arrows', async () => {
    const server = http.createServer((req, res) => {
      const color = req.url === '/r2' ? '#7a3cc7' : '#0b6b4a';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>${req.url}</title><body style="margin:0;background:${color}"><h1>${req.url}</h1></body>`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const extensionPath = extensionWithHostAccess();
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'favorsite-thumb-'));
    const context = await chromium.launchPersistentContext(userDataDir, {
      channel: 'chromium',
      headless: true,
      viewport: { width: 1440, height: 900 },
      args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
    });
    try {
      let [sw] = context.serviceWorkers();
      if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15_000 });
      const extensionId = new URL(sw.url()).host;
      const studio = await context.newPage();
      const errors: string[] = [];
      studio.on('pageerror', (e) => errors.push(String(e)));
      await studio.goto(`chrome-extension://${extensionId}/studio.html`);
      await studio.getByText('Favorsite Studio', { exact: true }).waitFor();
      const dismiss = studio.getByRole('button', { name: '知道了' });
      if (await dismiss.isVisible()) await dismiss.click();

      // On demand: the visible http tab is captured as a 480px-wide thumbnail.
      const kv = await context.newPage();
      await kv.goto(`${base}/kv`);
      await kv.bringToFront();
      const capture = await studio.evaluate(async (url) => {
        const [tab] = await chrome.tabs.query({ url });
        return chrome.runtime.sendMessage({ type: 'CAPTURE_THUMBNAIL', payload: { tabId: tab.id } });
      }, `${base}/kv`);
      expect(capture).toMatchObject({ ok: true, data: { url: `${base}/kv`, width: 480 } });

      // On bookmark: creating a bookmark for the visible page stores its screenshot.
      const r2 = await context.newPage();
      await r2.goto(`${base}/r2`);
      await r2.bringToFront();
      await studio.evaluate(async (b) => {
        const inbox = await chrome.bookmarks.create({ parentId: '1', title: 'Inbox' });
        await chrome.bookmarks.create({ parentId: inbox.id, title: 'KV page', url: `${b}/kv` });
        await chrome.bookmarks.create({ parentId: inbox.id, title: 'R2 page', url: `${b}/r2` });
        await chrome.bookmarks.create({ parentId: inbox.id, title: 'No shot', url: 'https://example.com/' });
      }, base);
      await expect
        .poll(() =>
          studio.evaluate(
            () =>
              new Promise<number>((resolve) => {
                const req = indexedDB.open('favorsite_thumbnails');
                req.onsuccess = () => {
                  const count = req.result.transaction('thumbs').objectStore('thumbs').count();
                  count.onsuccess = () => {
                    req.result.close();
                    resolve(count.result);
                  };
                };
              }),
          ),
        )
        .toBe(2);
      await r2.close();
      await kv.close();

      // Grid: two screenshots and one placeholder; the choice survives a reload.
      await studio.bringToFront();
      await studio.reload();
      // Decision 01e: the grid is offered only while one folder is focused.
      await studio.getByRole('button', { name: '只看 Inbox' }).waitFor({ state: 'attached' });
      await expect(studio.getByRole('button', { name: '格狀' })).toHaveCount(0);
      await studio.getByRole('button', { name: '只看 Inbox' }).click();
      await studio.getByRole('button', { name: '格狀' }).click();
      await expect(studio.locator('.bookmark-card .thumb-img')).toHaveCount(2);
      await expect(studio.locator('.bookmark-card .thumb-fallback')).toHaveCount(1);
      await studio.reload();
      await studio.getByRole('button', { name: '只看 Inbox' }).click();
      await expect(studio.getByRole('button', { name: '格狀' })).toHaveAttribute('aria-pressed', 'true');

      // Space opens the preview without activating the title; arrows step; Space closes.
      const title = studio.locator('.bookmark-card .bookmark-title-btn', { hasText: 'KV page' });
      await title.focus();
      await studio.keyboard.press('Space');
      const dialog = studio.locator('dialog.preview-dialog');
      await expect(dialog.locator('h1')).toHaveText('KV page');
      await expect(studio.locator('.bookmark-card.active')).toHaveCount(0);
      await studio.keyboard.press('ArrowRight');
      await expect(dialog.locator('h1')).toHaveText('R2 page');
      await studio.keyboard.press('ArrowRight');
      await expect(dialog.locator('.preview-note')).toContainText('還沒有截圖');
      await dialog.locator('.preview-url').click();
      await studio.keyboard.press('Space');
      await expect(dialog).toHaveCount(0);
      await expect(title).toBeFocused();

      // 390px: the grid and the dialog fit without horizontal scrolling.
      await studio.setViewportSize({ width: 390, height: 844 });
      await studio.getByRole('button', { name: /^預覽 R2/ }).click();
      await expect(dialog).toBeVisible();
      expect(await studio.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await studio.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
      server.close();
      fs.rmSync(userDataDir, { recursive: true, force: true });
      fs.rmSync(extensionPath, { recursive: true, force: true });
    }
  });
});
