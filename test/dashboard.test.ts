import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright-core';
import type { RunningServer } from '../src/server/server.ts';
import { startSite, type Site } from './fixtures.ts';

// The built app, so the dashboard is the one users get.
const { startServer } = (await import(new URL('../dist/server/server.js', import.meta.url).href)) as typeof import('../src/server/server.ts');

let site: Site;
let dataDir: string;
let bitdog: RunningServer;
let browser: Browser;
let page: Page;
const errors: string[] = [];

before(async () => {
  site = await startSite();
  dataDir = mkdtempSync(join(tmpdir(), 'bitdog-ui-'));
  bitdog = await startServer({ dataDir, headless: true, packets: false });
  browser = await chromium.launch({ channel: 'chrome' });
  page = await browser.newPage({ viewport: { width: 1360, height: 880 } });
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(bitdog.url);
});
after(async () => {
  await browser?.close();
  await bitdog?.close();
  site?.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function openStream(path: string): Promise<void> {
  const home = page.getByRole('button', { name: 'New stream' });
  if (await home.isVisible()) await home.click();
  await page.getByRole('textbox', { name: 'Page or manifest address' }).fill(site.origin + path);
  await page.getByRole('button', { name: 'Open stream' }).click();
}

test('opens on a home screen, and a stream opens on its Monitor', async () => {
  await page.getByRole('heading', { name: 'Analyze a stream' }).waitFor();
  await openStream('/live');
  await page.getByRole('tab', { name: 'Monitor', selected: true }).waitFor();
  await page.getByRole('button', { name: /^Delivery/ }).waitFor();
  await page.getByRole('tab', { name: /^Requests/ }).click();
  await page.locator('dl', { hasText: /Audio\s*separate/ }).filter({ hasText: /DRM\s*no/ }).filter({ hasText: /Buffer/ }).waitFor();
  assert.deepEqual(errors, []);
});

test('lists, filters and decodes requests', async () => {
  const cell = (name: string) => page.getByRole('gridcell', { name, exact: true });
  await page.getByRole('searchbox').fill('type:segment rung:360p');
  await cell('segment').first().click();
  await page.getByRole('treegrid', { name: 'Decoded' }).getByText('Video track, read from the segment').waitFor();
  await page.getByRole('treegrid', { name: 'Decoded' }).getByRole('row', { name: /Resolution 640×360/ }).waitFor();
  assert.equal(await cell('playlist').count(), 0);
  await page.getByRole('searchbox').fill('type:manifest status:200');
  await cell('manifest').first().click();
  await page.getByRole('region', { name: 'Raw' }).getByText('#EXTM3U').waitFor();
  assert.deepEqual(errors, []);
});

test('links every decoded field of a playlist to its raw line', async () => {
  await page.getByRole('tab', { name: 'Ladder' }).click();
  await page.getByRole('gridcell', { name: '360p', exact: true }).click();
  for (const [field, tag] of [['Target duration', '#EXT-X-TARGETDURATION:2'], ['Program date time', '#EXT-X-PROGRAM-DATE-TIME'], ['First sequence', '#EXT-X-MEDIA-SEQUENCE:0']] as const) {
    await page.getByRole('row', { name: new RegExp(`^${field}`) }).click();
    await page.locator('[aria-label="Raw"] .bg-mark', { hasText: tag }).waitFor();
  }
  await page.getByRole('button', { name: 'Manifest' }).click();
  await page.getByRole('row', { name: /^Ladder 2 rungs/ }).waitFor();
  assert.deepEqual(errors, []);
});

test('reopens a saved session in every view', async () => {
  await page.getByRole('tab', { name: /^Requests/ }).click();
  const before = await page.getByRole('gridcell', { name: 'segment', exact: true }).count();
  await page.getByRole('button', { name: 'New stream' }).click();
  await page.getByRole('button').filter({ hasText: '/live' }).first().click();
  await page.getByRole('tab', { name: /^Requests/ }).click();
  await page.getByRole('gridcell', { name: 'segment', exact: true }).first().waitFor();
  assert.ok(before === 0 || (await page.getByRole('gridcell', { name: 'segment', exact: true }).count()) <= before, 'rows are not doubled');
  await page.getByRole('tab', { name: 'Ladder' }).click();
  await page.getByRole('gridcell', { name: '360p', exact: true }).waitFor();
  await page.getByRole('tab', { name: /^Requests/ }).click();
  assert.deepEqual(errors, []);
});

test('shows what BitDog needs from the Mac, without installing anything', async () => {
  await page.getByRole('button', { name: 'New stream' }).click();
  await page.getByRole('heading', { name: /^This Mac/ }).waitFor();
  await page.getByText('Google Chrome is installed.').waitFor();
  await page.getByRole('button').filter({ hasText: '/live' }).first().click();
  assert.deepEqual(errors, []);
});

test('edits extra headers with common names offered and any name allowed', async () => {
  await page.getByRole('button', { name: 'New stream' }).click();
  await page.getByRole('button', { name: /^Headers/ }).click();
  const editor = page.getByRole('dialog', { name: 'Request headers' });
  await editor.getByRole('textbox', { name: 'Referer value' }).fill('https://example.org/');
  await editor.getByRole('button', { name: 'Add header' }).click();
  await editor.getByRole('combobox', { name: 'Header name' }).last().fill('X-Custom-Token');
  await editor.getByRole('textbox', { name: 'X-Custom-Token value' }).fill('abc');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Headers: 2' }).waitFor();
  assert.deepEqual(errors, []);
});

test('explains a failure', async () => {
  await openStream('/broken');
  await page.getByRole('tab', { name: /^Failures/ }).click();
  await page.getByText('A segment was not found').waitFor();
  assert.deepEqual(errors, []);
});

test('shows the segment grid, playlist reloads and spec checks', async () => {
  await openStream('/live');
  await page.getByRole('tab', { name: 'Monitor', selected: true }).waitFor();
  await page.getByRole('tab', { name: 'Segments' }).click();
  await page.getByRole('button', { name: /^360p sequence \d+$/ }).first().click();
  await page.getByRole('treegrid', { name: 'Decoded' }).getByText('Video track, read from the segment').waitFor();
  await page.getByRole('tab', { name: 'Playlists' }).click();
  await page.getByRole('gridcell', { name: 'new', exact: true }).first().waitFor();
  await page.getByRole('tab', { name: 'Spec checks' }).click();
  await page.getByRole('row', { name: /MUST 9\.1 Every EXT-X-STREAM-INF has CODECS/ }).waitFor();
  assert.deepEqual(errors, []);
});

test('reads each playlist load once for the Ads view, across tab switches', async () => {
  await openStream('/live');
  await page.getByRole('tab', { name: 'Monitor', selected: true }).waitFor();
  const read: string[] = [];
  const count = (request: { url: () => string }) => { if (/\/api\/requests\/\d+$/.test(request.url())) read.push(request.url()); };
  // Only fetches that finished count: one cut short by leaving the tab is read again, as it should be.
  page.on('requestfinished', count);
  await page.getByRole('tab', { name: 'Ads' }).click();
  await page.getByText(/^No ad markers/).waitFor();
  await page.getByRole('tab', { name: 'Monitor' }).click();
  await page.getByRole('tab', { name: 'Ads' }).click();
  await page.getByText(/^No ad markers/).waitFor();
  await page.waitForTimeout(500);
  page.off('requestfinished', count);
  assert.ok(read.length > 0);
  assert.equal(new Set(read).size, read.length, 'no load is fetched twice');
  assert.deepEqual(errors, []);
});

test('applies the stored theme before the app runs, and survives a damaged column setting', async () => {
  await page.evaluate(() => { localStorage.setItem('bitdog.theme', 'light'); localStorage.setItem('bitdog.requests.hidden', '{"no":1}'); });
  // Without the app's own script, only the early theme script can set it.
  await page.route('**/assets/*.js', (route) => route.abort());
  await page.reload();
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'light');
  await page.unroute('**/assets/*.js');
  await page.reload();
  // The session the earlier tests opened shows again on reload.
  await page.getByRole('tab', { name: /^Requests/ }).click();
  await page.getByRole('gridcell', { name: 'segment', exact: true }).first().waitFor();
  await page.evaluate(() => { localStorage.removeItem('bitdog.theme'); localStorage.removeItem('bitdog.requests.hidden'); });
  assert.deepEqual(errors, []);
});

test('groups the sidebar under headings, with ⌘ keys in the order shown', async () => {
  await page.getByRole('tablist', { name: 'Sections' }).waitFor();
  const sidebar = page.getByRole('tablist', { name: 'Sections' }).locator('..');
  for (const heading of ['Capture', 'Analyze', 'Investigate']) await sidebar.getByText(heading, { exact: true }).waitFor();
  for (const [key, name] of [['7', 'Ladder'], ['8', 'Timing'], ['0', 'Failures'], ['1', 'Monitor']] as const) {
    await page.keyboard.press(`ControlOrMeta+${key}`);
    await page.getByRole('tab', { name: new RegExp(`^${name}`), selected: true }).waitFor();
  }
  assert.deepEqual(errors, []);
});

test('compares each rung with what the manifest declares', async () => {
  await openStream('/live');
  await page.getByRole('tab', { name: 'Monitor', selected: true }).waitFor();
  await page.getByRole('tab', { name: 'Ladder' }).click();
  const comparison = page.getByRole('region', { name: 'Declared against measured' });
  await comparison.getByText(/as declared|differ from the manifest/).first().waitFor();
  await comparison.getByRole('button', { name: /^360p: / }).click();
  await page.locator('.ag-row-selected', { hasText: '360p' }).waitFor();
  assert.deepEqual(errors, []);
});

test('draws timing on one time axis, and a finding opens its request', async () => {
  await openStream('/timing');
  await page.getByRole('tab', { name: 'Monitor', selected: true }).waitFor();
  await page.getByRole('tab', { name: /^Timing/ }).click();
  await page.getByRole('figure', { name: /^Timeline/ }).locator('canvas').waitFor();
  await page.getByText(/^⚠ Cut last audio frame/).waitFor();
  await page.getByRole('gridcell', { name: 'Cut last audio frame' }).click();
  await page.getByRole('tab', { name: /^Requests/, selected: true }).waitFor();
  await page.locator('.ag-row-selected').waitFor();
  assert.deepEqual(errors, []);
});

test('clicking a segment box on the timeline opens that request', async () => {
  await page.getByRole('tab', { name: /^Timing/ }).click();
  const figure = page.getByRole('figure', { name: /^Timeline/ });
  const lanes = (await figure.getAttribute('aria-label'))!.split(', ').length;
  const area = (await figure.locator('.u-over').boundingBox())!;
  // Along the middle of the top rung's lane until the pointer is over a box, which names its request.
  const y = area.y + area.height / lanes / 2;
  const hint = page.getByText(/^#\d+ .* · click to open the request$/);
  let x = area.x;
  for (; x < area.x + area.width; x += 2) {
    await page.mouse.move(x, y);
    if (await hint.isVisible()) break;
  }
  const no = /^#(\d+)/.exec((await hint.textContent())!)![1]!;
  await page.mouse.click(x, y);
  await page.getByRole('tab', { name: /^Requests/, selected: true }).waitFor();
  assert.equal(await page.locator('.ag-row-selected [col-id="no"]').first().textContent(), no);
  assert.deepEqual(errors, []);
});

test('shows failures as alerts, human-readable first', async () => {
  await openStream('/broken');
  await page.getByRole('tab', { name: 'Monitor', selected: true }).waitFor();
  await page.getByRole('tab', { name: /^Failures/ }).click();
  const alert = page.getByRole('article', { name: 'A segment was not found' });
  await alert.getByText('What viewers experience').waitFor();
  await alert.getByText('Technical detail', { exact: true }).click();
  await alert.getByText(/seg_0_1\.m4s/).first().waitFor();
  // The decoder failure is one alert: the video element's and Chrome's own reports of it sit in its detail.
  const decode = page.getByRole('article', { name: /^The browser's decoder failed/ });
  await decode.waitFor();
  assert.equal(await page.getByRole('article', { name: /Chrome’s media engine|could not decode/ }).count(), 0);
  await decode.getByText('Technical detail', { exact: true }).click();
  await decode.getByText('Chrome media log').first().waitFor();
  await decode.getByText('Video element').first().waitFor();
  assert.deepEqual(errors, []);
});

test('exports an evidence bundle and monitors with alerts, from the header', async () => {
  await page.getByRole('button', { name: 'Evidence bundle' }).click();
  await page.getByRole('dialog', { name: 'Evidence bundle' }).getByText(/requests, \d+ player samples/).waitFor();
  await page.keyboard.press('Escape');
  await openStream('/live');
  await page.getByRole('tab', { name: 'Monitor', selected: true }).waitFor();
  await page.getByRole('button', { name: 'Monitor', exact: true }).click();
  await page.getByRole('tab', { name: /^Alerts/ }).click();
  await page.getByText('Checked every few seconds', { exact: false }).waitFor();
  await page.getByRole('button', { name: 'Monitor', exact: true }).click();
  await page.getByText('No alerts.').waitFor();
  assert.deepEqual(errors, []);
});
