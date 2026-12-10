import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startServer, type RunningServer } from '../src/server/server.ts';
import { Api, SessionStatus } from '../src/shared/constants.ts';
import type { SavedSession } from '../src/shared/session.ts';
import { startSite, type Site } from './fixtures.ts';

const WAIT_MS = 30_000;
let site: Site;
let dataDir: string;
let bitdog: RunningServer;

before(async () => {
  site = await startSite();
  dataDir = mkdtempSync(join(tmpdir(), 'bitdog-report-'));
  bitdog = await startServer({ dataDir, headless: true, packets: false });
});
after(async () => {
  await bitdog?.close();
  site?.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Asks again until `ready` holds for the answer. */
async function poll(path: string, ready: (text: string) => boolean): Promise<string> {
  const until = Date.now() + WAIT_MS;
  for (;;) {
    const text = await (await fetch(bitdog.url + path)).text();
    if (ready(text)) return text;
    if (Date.now() > until) throw new Error(`Not ready in time: ${text.slice(0, 2000)}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

const SECTIONS = ['Stream', 'Ladder: declared against measured', 'Viewer experience', 'Stalls', 'Apple HLS authoring checks', 'Timing findings', 'Most frequent request issues', 'Failures', 'Servers'];

test('a session report is one self-contained page, for the live session and for a saved one', async () => {
  assert.equal((await fetch(bitdog.url + Api.report)).status, 404, 'nothing captured yet');
  const started = await fetch(bitdog.url + Api.session, { method: 'POST', body: JSON.stringify({ url: `${site.origin}/watch` }), headers: { 'content-type': 'application/json' } });
  assert.equal(started.status, 202);
  // Both rungs measured and the player has played.
  await poll(Api.report, (html) => /360p.*?<td>\d+<\/td><\/tr>/.test(html) && html.includes('hls.js') && !html.includes('no first frame seen'));
  await fetch(bitdog.url + Api.session, { method: 'DELETE' });

  const [saved] = (await (await fetch(bitdog.url + Api.saved)).json()) as SavedSession[];
  assert.equal(saved?.status, SessionStatus.Ended);
  const response = await fetch(`${bitdog.url}${Api.saved}/${encodeURIComponent(saved.id)}/report`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type')!, /^text\/html/);
  assert.equal(response.headers.get('content-disposition'), `attachment; filename="bitdog-${saved.id}.html"`);
  const html = await response.text();
  assert.ok(html.startsWith('<!doctype html><html lang="en">'));
  for (const title of SECTIONS) assert.ok(html.includes(`<h2>${title}</h2>`), title);
  assert.ok(html.includes(`${site.origin}/watch`) && html.includes(`${site.origin}/hls/master.m3u8`));
  assert.match(html, /<td>360p<\/td>.*?<td>\d[\d,]* kbps<\/td>/, 'declared and measured bitrate per rung');
  assert.ok(html.includes('9.1') && html.includes('Every EXT-X-STREAM-INF has CODECS'), 'spec checks');
  assert.ok(!/<script|<link|src=|href=/i.test(html), 'no scripts and nothing fetched');
  assert.equal((await fetch(`${bitdog.url}${Api.saved}/..%2F..%2Fetc/report`)).status, 404);
});
