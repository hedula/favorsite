import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test, type BrowserContext } from '@playwright/test';

const EXTENSION_PATH = path.resolve(process.cwd(), '.output/chrome-mv3');

async function launch(extraArgs: string[]): Promise<{ context: BrowserContext; dir: string; extensionId: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'favorsite-webmcp-'));
  const context = await chromium.launchPersistentContext(dir, {
    channel: 'chromium',
    headless: true,
    viewport: { width: 1440, height: 900 },
    args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`, ...extraArgs],
  });
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15_000 });
  return { context, dir, extensionId: new URL(sw.url()).host };
}

test.describe('WebMCP prototype (real Chromium, real document.modelContext)', () => {
  test('registers search_bookmarks on the studio page and an agent-side call returns bookmarks', async () => {
    // WebMCP is an origin-trial API; this switch exposes document.modelContext locally.
    const { context, dir, extensionId } = await launch(['--enable-experimental-web-platform-features']);
    try {
      const studio = await context.newPage();
      const errors: string[] = [];
      studio.on('pageerror', (e) => errors.push(String(e)));
      await studio.goto(`chrome-extension://${extensionId}/studio.html`);
      await studio.getByText('Favorsite Studio', { exact: true }).waitFor();
      const dismiss = studio.getByRole('button', { name: '知道了' });
      if (await dismiss.isVisible()) await dismiss.click();

      await studio.evaluate(async () => {
        const inbox = await chrome.bookmarks.create({ parentId: '1', title: 'Inbox' });
        await chrome.bookmarks.create({ parentId: inbox.id, title: 'Workers KV docs', url: 'https://developers.cloudflare.com/kv/' });
        await chrome.bookmarks.create({ parentId: inbox.id, title: 'R2 storage', url: 'https://developers.cloudflare.com/r2/' });
      });
      await studio.reload();
      await studio.getByText('Favorsite Studio', { exact: true }).waitFor();

      const toolNames = () =>
        studio.evaluate(async () => {
          const mc = (document as any).modelContext;
          const tools = await mc.getTools();
          return tools.map((t: { name: string }) => t.name);
        });

      // Off by default: nothing is registered.
      expect(await toolNames()).toEqual([]);

      await studio.getByRole('button', { name: '設定' }).click();
      const section = studio.locator('section', { has: studio.getByRole('heading', { name: 'WebMCP（實驗性）' }) });
      await expect(section.locator('.wf-badge')).toHaveText('關閉');
      await section.getByRole('checkbox').check();
      await expect(section.locator('.wf-badge')).toHaveText('已註冊');
      expect(await toolNames()).toEqual(['search_bookmarks']);

      const result = await studio.evaluate(async () => {
        const mc = (document as any).modelContext;
        const [tool] = await mc.getTools();
        const raw = await mc.executeTool(tool, { query: 'KV', limit: 5 });
        return { annotations: tool.annotations, parsed: typeof raw === 'string' ? JSON.parse(raw) : raw };
      });
      expect(result.annotations).toMatchObject({ readOnlyHint: true });
      expect(result.parsed.results[0]).toMatchObject({
        title: 'Workers KV docs',
        url: 'https://developers.cloudflare.com/kv/',
        folder: expect.stringContaining('Inbox'),
      });

      // Turning it off unregisters the tool.
      await section.getByRole('checkbox').uncheck();
      await expect(section.locator('.wf-badge')).toHaveText('關閉');
      await expect.poll(toolNames).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('explains when the browser has no WebMCP', async () => {
    const { context, dir, extensionId } = await launch([]);
    try {
      const studio = await context.newPage();
      await studio.goto(`chrome-extension://${extensionId}/studio.html#settings`);
      await studio.getByText('Favorsite Studio', { exact: true }).waitFor();
      const dismiss = studio.getByRole('button', { name: '知道了' });
      if (await dismiss.isVisible()) await dismiss.click();
      const section = studio.locator('section', { has: studio.getByRole('heading', { name: 'WebMCP（實驗性）' }) });
      await expect(section.locator('.wf-badge')).toHaveText('瀏覽器不支援');
      await section.getByRole('checkbox').check();
      await expect(section.getByRole('status')).toContainText('document.modelContext');
      await studio.setViewportSize({ width: 390, height: 844 });
      expect(await studio.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    } finally {
      await context.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
