import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { bundleHash, BundleError, exportBundle, importBundle, redactText } from '../src/server/bundle.ts';
import { CaptureEngine } from '../src/server/capture.ts';
import { CAPTURE_FILE, SESSION_FILE, SESSIONS_FOLDER } from '../src/server/config.ts';
import { loadSaved, listSaved } from '../src/server/saved.ts';
import { BundleLimits, REDACTED_QUERY_KEY } from '../src/shared/bundle.ts';
import type { StreamRequest } from '../src/shared/capture.ts';
import { CacheResult, DocumentKind, FetchedBy, InputKind, REQUEST_WINDOW, RequestRole, SESSION_VERSION, SessionStatus } from '../src/shared/constants.ts';
import { compareSessions } from '../src/shared/diff.ts';
import type { Session } from '../src/shared/session.ts';

const ID = '2026-01-01T00-00-00-000Z-abcd1234';
const STARTED = '2026-01-01T00:00:00.000Z';
const TOKEN = 'tok3nSECRET';
const SID = 'session-6e2fb550';
const MEDIA = `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:10\n${[10, 11, 12].map((n) => `#EXTINF:2,\nseg_${n}.m4s?token=${TOKEN}`).join('\n')}\n`;
const doc = (id: string, kind: DocumentKind, url: string, text: string) => ({ id, kind, requestedUrl: url, url, text, fetchedBy: FetchedBy.Player, firstSeenAt: STARTED, textAt: STARTED, playerLoads: 1 });

const session: Session = {
  version: SESSION_VERSION, id: ID, input: { url: `https://site.example/watch?user=jane#t=${TOKEN}`, kind: InputKind.Page }, status: SessionStatus.Ended, startedAt: STARTED, endedAt: '2026-01-01T00:00:10.000Z',
  players: [], drmKeysAttached: false, drmSystems: [], incidents: [], playback: [], packetCapture: { available: false }, servers: [], timing: { findings: [], behindLive: [] }, failures: [],
  documents: [
    doc('m', DocumentKind.HlsMaster, `https://cdn.example/master.m3u8?token=${TOKEN}`, `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlo.m3u8?token=${TOKEN}\n`),
    doc('lo', DocumentKind.HlsMedia, `https://cdn.example/lo.m3u8?token=${TOKEN}`, MEDIA),
  ],
};
const requests: StreamRequest[] = [10, 11, 12].map((sequence, i) => ({
  no: i + 1, at: i * 2000, role: RequestRole.Segment, method: 'GET', url: `https://cdn.example/seg_${sequence}.m4s?token=${TOKEN}&CMCD=${encodeURIComponent(`bl=2000,sid="${SID}"`)}`,
  status: 200, documentId: 'lo', sequence, duration: 2, bytes: 500_000, server: '192.0.2.1:443', timing: { firstByte: 40, download: 200, total: 250 }, cdn: { cache: CacheResult.Hit },
  requestHeaders: { cookie: `auth=${TOKEN}`, authorization: `Bearer ${TOKEN}`, 'x-playback-ticket': TOKEN, 'cmcd-session': `cid="content-1",sid="${SID}"`, referer: `https://site.example/watch?user=jane` },
  responseHeaders: { 'set-cookie': `auth=${TOKEN}`, 'content-type': 'video/mp4', age: '3' },
}));

function savedSession(): string {
  const dataDir = mkdtempSync(join(tmpdir(), 'bitdog-bundle-'));
  const folder = join(dataDir, SESSIONS_FOLDER, ID);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, SESSION_FILE), JSON.stringify(session));
  writeFileSync(join(folder, CAPTURE_FILE), `${JSON.stringify({ sessionId: ID, requests, samples: [] })}\n`);
  return dataDir;
}

test('export removes tokens, cookies, authorization, CMCD sid and the page query', () => {
  const { file, manifest } = exportBundle(savedSession(), ID, { includePackets: false, hideIps: false });
  const text = gunzipSync(file).toString('utf8');
  for (const secret of [TOKEN, SID, 'content-1', 'jane', '"cookie"', '"set-cookie"', '"authorization"', 'x-playback-ticket']) assert.ok(!text.includes(secret), `${secret} is in the bundle`);
  assert.ok(text.includes('https://site.example/watch"'), 'page address kept as host and path');
  assert.ok(text.includes('192.0.2.1:443'), 'IPs are kept by default');
  assert.equal(manifest.contents.requests, 3);
  assert.equal(manifest.source.url, 'https://site.example/watch');
});

test('the same query gives the same hash, in a URL and in a playlist line; IPs hidden on request', () => {
  const hash = bundleHash(Buffer.from('key'));
  const a = redactText(`https://cdn.example/seg_10.m4s?token=${TOKEN}`, hash, false);
  const b = redactText(`seg_10.m4s?token=${TOKEN}`, hash, false);
  assert.match(a, new RegExp(`\\?${REDACTED_QUERY_KEY}=[0-9a-f]{12}$`));
  assert.equal(a.split('?')[1], b.split('?')[1]);
  assert.notEqual(a, redactText('https://cdn.example/seg_10.m4s?token=other', hash, false));
  assert.equal(redactText('<?xml version="1.0"?>', hash, false), '<?xml version="1.0"?>');
  assert.ok(!redactText('server 192.0.2.1:443 and [2001:db8::1]:443', hash, true).match(/192\.0\.2\.1|2001:db8/));
  assert.ok(redactText('Chrome/120.0.6099.109', hash, true).includes('120.0.6099.109'));
});

test('export, import, then compare: the imported copy is listed as imported and compares cleanly', () => {
  const dataDir = savedSession();
  const { file } = exportBundle(dataDir, ID, { includePackets: true, hideIps: true });
  const id = importBundle(dataDir, file, '/somewhere/colleague.bitdog');
  const listed = listSaved(dataDir).find((s) => s.id === id);
  assert.equal(listed?.imported?.file, 'colleague.bitdog');
  const [a, b] = [loadSaved(dataDir, ID)!, loadSaved(dataDir, id)!];
  assert.equal(b.capture.requests.length, 3);
  assert.equal(b.session.documents.length, 2);
  const diff = compareSessions({ session: a.session, ...a.capture }, { session: b.session, ...b.capture });
  assert.equal(diff.alignedSegments, 3);
  assert.deepEqual(diff.differences.filter((d) => d.area !== 'edge and cache'), []);
});

test('a gzip bomb is refused before it is unpacked in full', () => {
  const dataDir = savedSession();
  const bomb = gzipSync(Buffer.alloc(10 * 1024 * 1024));
  assert.throws(() => importBundle(dataDir, bomb, 'bomb.bitdog', { ...BundleLimits, decompressedBytes: 1024 * 1024 }), (err: Error) => err instanceof BundleError && /unpacks to more/.test(err.message));
  assert.deepEqual(readdirSync(join(dataDir, SESSIONS_FOLDER)), [ID]);
});

test('a damaged or tampered file is refused and leaves nothing behind', () => {
  const dataDir = savedSession();
  const lines = gunzipSync(exportBundle(dataDir, ID, { includePackets: false, hideIps: false }).file).toString('utf8').split('\n');
  const tampered = (change: (l: string[]) => string[]) => gzipSync(change([...lines]).join('\n'));
  const refused = (file: Buffer) => assert.throws(() => importBundle(dataDir, file, 'x.bitdog'), BundleError);
  refused(Buffer.from('not gzip'));
  refused(gzipSync('{"part":"manifest"}'));
  refused(tampered((l) => l.slice(1)));
  refused(tampered((l) => [l[0]!, l[1]!.replace('"version":1', '"version":99'), ...l.slice(2)]));
  refused(tampered((l) => [l[0]!, l[1]!, l[2]!.replace('"role":"segment"', '"role":"script"')]));
  refused(tampered((l) => [l[0]!, l[1]!, l[1]!, l[2]!]));
  refused(tampered((l) => [l[0]!, l[1]!, '{"part":"packets","name":"../../evil","data":""}']));
  refused(tampered((l) => [l[0]!, l[1]!, 'not json']));
  assert.deepEqual(readdirSync(join(dataDir, SESSIONS_FOLDER)), [ID]);
});

test('hide IPs covers addresses inside URLs and bare IPv6, and leaves version numbers alone', () => {
  const hash = bundleHash(Buffer.alloc(32, 3));
  for (const text of ['https://203.0.113.5/live/seg.ts', 'location: http://203.0.113.5:8080/a.m3u8', 'from 2001:db8::1 refused', 'x-served-by: 2001:db8:0:0:0:0:0:7']) {
    assert.ok(!/203\.0\.113\.5|2001:db8/.test(redactText(text, hash, true)), text);
  }
  for (const kept of ['version 1.2.3.4.5', 'Chrome/120.0.6099.109', 'gain 10.5', 'at 12:30:45', 'build 999.1.1.1']) assert.equal(redactText(kept, hash, true), kept);
});

test('token-like path parts and inline keys are redacted; other path parts are kept', () => {
  const hash = bundleHash(Buffer.alloc(32, 4));
  const signed = 'https://cdn.example/exp=1700000000~acl=%2f*~hmac=0123abcd/live/0123456789abcdef0123456789abcdef/seg_1.ts';
  const out = redactText(signed, hash, false);
  assert.ok(!/hmac|0123456789abcdef0123456789abcdef/.test(out), out);
  assert.ok(out.startsWith('https://cdn.example/') && out.includes('/live/') && out.endsWith('/seg_1.ts'), out);
  assert.ok(!redactText('https://cdn.example/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln/a.m3u8', hash, false).includes('eyJ'));
  const key = '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,c2VjcmV0a2V5MTIzNDU2Nw==",IV=0x1\n#EXT-X-SESSION-KEY:METHOD=AES-128,URI="data:;base64,AAAA"';
  assert.ok(!/c2VjcmV0|AAAA/.test(redactText(key, hash, false)));
});

test('a session of more than the window exports its newest requests, imports and opens', async () => {
  const dataDir = savedSession();
  const total = REQUEST_WINDOW + 5;
  const all = Array.from({ length: total }, (_, i) => ({ ...requests[0]!, no: i + 1, at: i }));
  const lines = Array.from({ length: Math.ceil(total / 1000) }, (_, i) => `${JSON.stringify({ sessionId: ID, requests: all.slice(i * 1000, (i + 1) * 1000), samples: [] })}\n`);
  writeFileSync(join(dataDir, SESSIONS_FOLDER, ID, CAPTURE_FILE), lines.join(''));
  const saved = loadSaved(dataDir, ID)!;
  assert.equal(saved.capture.requests.length, REQUEST_WINDOW);
  assert.equal(saved.capture.requests[0]!.no, 6);
  assert.equal(saved.request(1)?.no, 1);
  const { file, manifest } = exportBundle(dataDir, ID, { includePackets: false, hideIps: false });
  assert.deepEqual([manifest.contents.requests, manifest.contents.sessionRequests], [REQUEST_WINDOW, total]);
  const id = importBundle(dataDir, file, 'big.bitdog');
  assert.equal((statSync(join(dataDir, SESSIONS_FOLDER, id, SESSION_FILE)).mode & 0o777), 0o600);
  assert.equal((statSync(join(dataDir, SESSIONS_FOLDER, id, CAPTURE_FILE)).mode & 0o777), 0o600);
  let sent = 0;
  const engine = new CaptureEngine({ dataDir, packets: false }, { onSession: () => {}, onCapture: (batch) => { sent = batch.requests.length; assert.ok(batch.requests.every((r) => r.text === undefined)); } });
  assert.ok(await engine.open(id));
  assert.equal(sent, REQUEST_WINDOW);
  assert.equal(engine.request(6)?.no, 6);
});

test('a session with keys it does not know is refused', () => {
  const dataDir = savedSession();
  const lines = gunzipSync(exportBundle(dataDir, ID, { includePackets: false, hideIps: false }).file).toString('utf8').split('\n');
  const line = JSON.parse(lines[1]!);
  line.session.stills = [{ at: 1, reason: 'waiting', file: '../../x.jpg', height: 1 }];
  lines[1] = JSON.stringify(line);
  assert.throws(() => importBundle(dataDir, gzipSync(lines.join('\n')), 'x.bitdog'), BundleError);
});
