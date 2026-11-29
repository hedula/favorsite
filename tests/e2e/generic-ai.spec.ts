import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test } from '@playwright/test';

const BUILD_PATH = path.resolve(process.cwd(), '.output/chrome-mv3');

/**
 * The permission prompt cannot be accepted in headless Chromium, so this copy of the build
 * is granted <all_urls> to stand in for the optional host permission the settings page requests.
 */
function extensionWithHostAccess(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favorsite-genai-ext-'));
  fs.cpSync(BUILD_PATH, dir, { recursive: true });
  const manifestPath = path.join(dir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.host_permissions = ['<all_urls>'];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  return dir;
}

test.describe('Generic AI API engine (real Chromium profile)', () => {
  test('sends the sanitized batch from the worker to a local OpenAI-compatible server', async () => {
    const requests: Array<{ path: string; auth?: string; origin?: string; body: any }> = [];
    const server = http.createServer((req, res) => {
      const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors);
        return res.end();
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json', ...cors });
        return res.end(JSON.stringify({ data: [{ id: 'fake-model' }] }));
      }
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const body = JSON.parse(raw);
        requests.push({ path: req.url ?? '', auth: req.headers.authorization, origin: req.headers.origin, body });
        const payload = JSON.parse(body.messages[1].content);
        const content = JSON.stringify({
          operations: [
            { type: 'createFolder', tempFolderId: 't_kv', parentId: payload.newFolderParentId, title: 'KV', reason: 'kv' },
            { type: 'createFolder', tempFolderId: 't_r2', parentId: payload.newFolderParentId, title: 'R2', reason: 'r2' },
            { type: 'moveBookmark', nodeId: 'b1', toTempFolderId: 't_kv', reason: 'kv' },
            { type: 'moveBookmark', nodeId: 'b2', toTempFolderId: 't_r2', reason: 'r2' },
          ],
        });
        res.writeHead(200, { 'content-type': 'application/json', ...cors });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const extensionPath = extensionWithHostAccess();
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'favorsite-genai-'));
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
      await studio.goto(`chrome-extension://${extensionId}/studio.html#settings`);
      await studio.getByText('Favorsite Studio', { exact: true }).waitFor();
      const dismiss = studio.getByRole('button', { name: '知道了' });
      if (await dismiss.isVisible()) await dismiss.click();

      // Settings: off by default; fill the form and save (permission is pre-granted in this build).
      const section = studio.locator('section', { has: studio.getByRole('heading', { name: '通用 AI API（選用）' }) });
      await expect(section.locator('.wf-badge')).toHaveText('關閉');
      await section.getByLabel('端點網址').fill(`http://127.0.0.1:${port}/v1`);
      await expect(section).toContainText('本機端點：資料不會離開這台裝置。');
      await section.getByLabel('模型名稱').fill('fake-model');
      await section.getByLabel(/API 金鑰/).fill('sk-local-test');
      await section.getByRole('button', { name: '儲存並授權' }).click();
      await expect(section.locator('.wf-badge')).toHaveText('已啟用');
      await section.getByRole('button', { name: '測試連線' }).click();
      await expect(section).toContainText('找到模型 fake-model');

      const stored = await studio.evaluate(async () => ({
        local: await chrome.storage.local.get(null),
        session: await chrome.storage.session.get(null),
      }));
      expect(stored.local['favorsite.genericAi']).toMatchObject({ enabled: true, model: 'fake-model', keyStorage: 'session' });
      expect(JSON.stringify(stored.local)).not.toContain('sk-local-test');
      expect(stored.session['favorsite.genericAi.apiKey']).toBe('sk-local-test');

      // 390px: the settings page stays within the viewport.
      await studio.setViewportSize({ width: 390, height: 844 });
      expect(await studio.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await studio.setViewportSize({ width: 1440, height: 900 });

      // Plan generation: generic-api mode runs in the worker; the key never travels in the message.
      const plan = await studio.evaluate(async () => {
        const inbox = await chrome.bookmarks.create({ parentId: '1', title: 'Inbox' });
        await chrome.bookmarks.create({ parentId: inbox.id, title: 'Workers KV', url: 'https://developers.cloudflare.com/kv/?token=secret' });
        await chrome.bookmarks.create({ parentId: inbox.id, title: 'R2 Storage', url: 'https://developers.cloudflare.com/r2/' });
        const res = await chrome.runtime.sendMessage({
          type: 'CREATE_PLAN',
          payload: {
            scope: { type: 'folder', folderId: inbox.id, targetFolderIds: [inbox.id] },
            instruction: '依 KV、R2 分類',
            mode: 'generic-api',
            baseParentId: inbox.id,
          },
        });
        return res;
      });
      expect(plan).toMatchObject({ ok: true, data: { source: 'generic-api' } });
      expect(plan.data.egressHost).toBeUndefined();
      expect(plan.data.operations.filter((o: { type: string }) => o.type === 'moveBookmark')).toHaveLength(2);
      expect(requests).toHaveLength(1);
      expect(requests[0].path).toBe('/v1/chat/completions');
      expect(requests[0].auth).toBe('Bearer sk-local-test');
      expect(requests[0].origin).toBe(`chrome-extension://${extensionId}`);
      const sent = requests[0].body.messages[1].content as string;
      expect(sent).not.toContain('token=secret');
      expect(sent).not.toContain('https://');

      // Disable and forget removes the key.
      await section.getByRole('button', { name: '停用並刪除金鑰' }).click();
      await expect(section.locator('.wf-badge')).toHaveText('關閉');
      const after = await studio.evaluate(async () => chrome.storage.session.get(null));
      expect(after['favorsite.genericAi.apiKey']).toBeUndefined();
      expect(errors).toEqual([]);
    } finally {
      await context.close();
      server.close();
      fs.rmSync(userDataDir, { recursive: true, force: true });
      fs.rmSync(extensionPath, { recursive: true, force: true });
    }
  });
});
