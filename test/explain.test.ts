import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { EXPLAIN_SETTINGS_FILE, EXPLAIN_SYSTEM_PROMPT, ExplainApi, type ExplainPreview, type ExplainSettings, type KeyStore } from '../src/shared/assistant.ts';
import type { StreamRequest } from '../src/shared/capture.ts';
import { Api, CacheResult, DocumentKind, FetchedBy, IncidentSource, InputKind, RequestRole, SESSION_VERSION, SessionStatus } from '../src/shared/constants.ts';
import type { Session } from '../src/shared/session.ts';
import { CAPTURE_FILE, SESSION_FILE, SESSIONS_FOLDER } from '../src/server/config.ts';
import { explainEvidence, readProvider, saveProvider } from '../src/server/explain.ts';
import { startServer, type RunningServer } from '../src/server/server.ts';

const ID = '2026-01-01T00-00-00-000Z-abcd1234';
const STARTED = '2026-01-01T00:00:00.000Z';
const TOKEN = 'tok3nSECRET';
const IP = '192.0.2.1';
const KEY = 'test-key-not-real';
const ANSWER = ['Segments ', '#2 and #3 ', 'were refused.'];
const MEDIA = `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:10\n${[10, 11, 12].map((n) => `#EXTINF:2,\nseg_${n}.m4s?token=${TOKEN}`).join('\n')}\n`;
const doc = (id: string, kind: DocumentKind, url: string, text: string) => ({ id, kind, requestedUrl: url, url, text, fetchedBy: FetchedBy.Player, firstSeenAt: STARTED, textAt: STARTED, playerLoads: 1 });
const session: Session = {
  version: SESSION_VERSION, id: ID, input: { url: `https://site.example/watch?user=jane`, kind: InputKind.Page }, status: SessionStatus.Ended, startedAt: STARTED, endedAt: '2026-01-01T00:00:10.000Z',
  players: [], drmKeysAttached: false, drmSystems: [], playback: [],
  // A media-log line quoting an address with its token and the server's IP: it reaches the evidence word for word unless redacted.
  incidents: [{ id: 'i1', source: IncidentSource.Chrome, message: `PIPELINE_ERROR_NETWORK loading https://cdn.example/seg_11.m4s?token=${TOKEN} from ${IP}`, firstAt: STARTED, lastAt: STARTED, count: 1 }], packetCapture: { available: false }, servers: [], timing: { findings: [], behindLive: [] }, failures: [],
  documents: [
    doc('m', DocumentKind.HlsMaster, `https://cdn.example/master.m3u8?token=${TOKEN}`, `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlo.m3u8?token=${TOKEN}\n`),
    doc('lo', DocumentKind.HlsMedia, `https://cdn.example/lo.m3u8?token=${TOKEN}`, MEDIA),
  ],
};
// The first segment loads; the next two are refused, so the diagnosis has an incident whose evidence names their addresses.
const requests: StreamRequest[] = [10, 11, 12].map((sequence, i) => ({
  no: i + 1, at: i * 2000, role: RequestRole.Segment, method: 'GET', url: `https://cdn.example/seg_${sequence}.m4s?token=${TOKEN}`,
  status: i ? 403 : 200, documentId: 'lo', sequence, duration: 2, bytes: 500_000, server: `${IP}:443`, timing: { firstByte: 40, download: 200, total: 250 }, cdn: { cache: CacheResult.Hit },
  requestHeaders: { authorization: `Bearer ${TOKEN}` }, responseHeaders: { 'content-type': 'video/mp4' },
}));

type Seen = { headers: IncomingMessage['headers']; body: { model: string; stream: boolean; messages: { role: string; content: string }[] } };
const seen: Seen[] = [];
let provider: Server;
let providerUrl: string;
let bitdog: RunningServer;
let dataDir: string;
let stored: string | undefined;
const keyStore: KeyStore = { get: () => stored, set: (key) => { stored = key ?? undefined; } };

/** A local OpenAI-compatible endpoint: records each request and streams ANSWER back as chat completion chunks. */
function startProvider(): Promise<string> {
  provider = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
    request.on('end', () => {
      seen.push({ headers: request.headers, body: JSON.parse(raw) as Seen['body'] });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const content of ANSWER) response.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`);
      response.end('data: [DONE]\n\n');
    });
  });
  return new Promise((resolve) => provider.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`)));
}

const api = (path: string, init?: RequestInit) => fetch(`${bitdog.url}${path}`, init);
const send = (id: string) => api(ExplainApi.answer, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) });
const put = (body: object) => api(ExplainApi.settings, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

before(async () => {
  providerUrl = await startProvider();
  dataDir = mkdtempSync(join(tmpdir(), 'bitdog-explain-'));
  const folder = join(dataDir, SESSIONS_FOLDER, ID);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, SESSION_FILE), JSON.stringify(session));
  writeFileSync(join(folder, CAPTURE_FILE), `${JSON.stringify({ sessionId: ID, requests, samples: [] })}\n`);
  bitdog = await startServer({ dataDir, headless: true, packets: false, keyStore });
  assert.equal((await api(`${Api.saved}/${ID}`, { method: 'POST' })).status, 200);
});
after(async () => {
  await bitdog?.close();
  provider?.close();
});

test('without a key nothing is sent and the dashboard is told to set one', async () => {
  const settings = (await (await api(ExplainApi.settings)).json()) as ExplainSettings;
  assert.equal(settings.keySet, false);
  const response = await send('none');
  assert.equal(response.status, 409);
  assert.equal(seen.length, 0);
});

test('the key is stored through the key store and never returned or written to the settings file', async () => {
  const response = await put({ baseUrl: providerUrl, model: 'test-model', key: KEY });
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.equal(stored, KEY);
  assert.ok(!text.includes(KEY));
  assert.deepEqual(JSON.parse(text), { baseUrl: providerUrl, model: 'test-model', keySet: true, keyStorable: true });
  assert.ok(!readFileSync(join(dataDir, EXPLAIN_SETTINGS_FILE), 'utf8').includes(KEY));
  assert.equal((await put({ baseUrl: 'http://provider.example/v1', model: 'm' })).status, 400, 'plain http only to this machine');
});

test('the provider gets the system prompt, the key header and only redacted evidence; the answer streams back', async () => {
  const preview = (await (await api(ExplainApi.preview)).json()) as ExplainPreview;
  const response = await send(preview.id);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), ANSWER.join(''));

  const [request] = seen;
  assert.ok(request);
  assert.equal(request.headers.authorization, `Bearer ${KEY}`);
  assert.equal(request.body.model, 'test-model');
  assert.equal(request.body.stream, true);
  assert.deepEqual(request.body.messages, [{ role: 'system', content: EXPLAIN_SYSTEM_PROMPT }, { role: 'user', content: preview.evidence }], 'exactly what the disclosure showed');
  const evidence = request.body.messages[1]!.content;
  for (const secret of [TOKEN, IP, 'jane', 'authorization']) assert.ok(!evidence.includes(secret), `${secret} was sent`);
  assert.match(evidence, /seg_11\.m4s\?bitdog-redacted=[0-9a-f]{12} from ip-[0-9a-f]{12}/, 'the address is kept in its redacted form');
  const sent = JSON.parse(evidence) as { incidents: { supporting: { requestNo?: number }[] }[] };
  assert.ok(sent.incidents.some((i) => i.supporting.some((e) => e.requestNo === 2)), 'the refused requests are cited by number');
});

test('a send names the payload that was shown: a stale one is refused and nothing goes out', async () => {
  const before = seen.length;
  const first = (await (await api(ExplainApi.preview)).json()) as ExplainPreview;
  await api(ExplainApi.preview);
  assert.equal((await send(first.id)).status, 409);
  assert.equal(seen.length, before);
});

test('a new provider host without a new key clears the key, so it is never sent there; the same host keeps it', async () => {
  assert.equal((await put({ baseUrl: `${providerUrl}/`, model: 'other-model' })).status, 200);
  assert.equal(stored, KEY, 'same origin keeps the key');
  const settings = (await (await put({ baseUrl: 'https://other-provider.example/v1', model: 'm' })).json()) as ExplainSettings;
  assert.equal(stored, undefined);
  assert.equal(settings.keySet, false);
});

test('evidence larger than the limit is trimmed whole and stays valid JSON', () => {
  const big = { ...session, incidents: Array.from({ length: 5 }, (_, n) => ({ ...session.incidents[0]!, id: `i${n}`, message: `PIPELINE_ERROR_NETWORK ${'x'.repeat(5000)}` })) };
  const whole = explainEvidence({ session: big, requests, samples: [] });
  assert.equal(whole.truncated, false);
  for (const limit of [800, 2500, whole.evidence.length - 1]) {
    const { evidence, truncated } = explainEvidence({ session: big, requests, samples: [] }, limit);
    assert.ok(evidence.length <= limit, `${evidence.length} > ${limit}`);
    assert.ok(truncated);
    assert.doesNotThrow(() => JSON.parse(evidence));
  }
});

test('provider settings are saved into a data folder that does not exist yet', () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'bitdog-explain-fresh-')), 'new', 'data');
  saveProvider(dir, { baseUrl: providerUrl, model: 'fresh-model' });
  assert.deepEqual(readProvider(dir), { baseUrl: providerUrl, model: 'fresh-model' });
});

test('without the desktop app the key cannot be saved from the dashboard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bitdog-explain-env-'));
  const engine = await startServer({ dataDir: dir, headless: true, packets: false });
  try {
    const response = await fetch(`${engine.url}${ExplainApi.settings}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseUrl: providerUrl, model: 'm', key: KEY }) });
    assert.equal(response.status, 409);
    assert.equal(((await (await fetch(`${engine.url}${ExplainApi.settings}`)).json()) as ExplainSettings).keyStorable, false);
  } finally {
    await engine.close();
  }
});
