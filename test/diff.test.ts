import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StreamRequest } from '../src/shared/capture.ts';
import { CacheResult, DocumentKind, FetchedBy, RequestRole, SESSION_VERSION, SessionStatus } from '../src/shared/constants.ts';
import { AlignedBy, compareSessions, DiffArea, type ComparedSession } from '../src/shared/diff.ts';
import { ANY_RUNG, FaultAction } from '../src/shared/faults.ts';
import type { Session } from '../src/shared/session.ts';

const STARTED = '2026-01-01T00:00:00.000Z';
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,CODECS="avc1.64001f"\nhi.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.64001e"\nlo.m3u8\n';
const doc = (id: string, kind: DocumentKind, url: string, text = '') => ({ id, kind, requestedUrl: url, url, text, fetchedBy: FetchedBy.Player, firstSeenAt: STARTED, textAt: STARTED, playerLoads: 1 });

const session = (id: string): Session => ({
  version: SESSION_VERSION, id, input: { url: 'https://site.example/watch', kind: 'page' }, status: SessionStatus.Ended, startedAt: STARTED,
  players: [], drmKeysAttached: false, drmSystems: [], incidents: [], playback: [], packetCapture: { available: false }, servers: [], timing: { findings: [], behindLive: [] },
  documents: [doc('m', DocumentKind.HlsMaster, 'https://cdn.example/master.m3u8', MASTER), doc('hi', DocumentKind.HlsMedia, 'https://cdn.example/hi.m3u8'), doc('lo', DocumentKind.HlsMedia, 'https://cdn.example/lo.m3u8')],
  failures: [],
});

/** Sequences 10 to 14 on both rungs, all fast cache hits from one edge, unless `change` says otherwise. */
function capture(id: string, change: (r: StreamRequest) => Partial<StreamRequest> = () => ({})): ComparedSession {
  const requests = ['hi', 'lo'].flatMap((rung, k) => [10, 11, 12, 13, 14].map((sequence, i): StreamRequest => ({
    no: 0, at: i * 2000 + k, role: RequestRole.Segment, method: 'GET', url: `https://cdn.example/${rung}_${sequence}.m4s`, status: 200, documentId: rung, sequence, duration: 2, bytes: 500_000,
    pdt: Date.parse(STARTED) + sequence * 2000, server: '192.0.2.1:443', timing: { firstByte: 40, download: 200, total: 250 }, cdn: { cache: CacheResult.Hit }, requestHeaders: {}, responseHeaders: {},
  }))).toSorted((x, y) => x.at - y.at).map((r, i) => ({ ...r, no: i + 1 })).map((r) => ({ ...r, ...change(r) }));
  return { session: session(id), requests, samples: [] };
}

test('identical captures have no differences', () => {
  const diff = compareSessions(capture('a'), capture('b'));
  assert.equal(diff.alignedBy, AlignedBy.Sequence);
  assert.equal(diff.alignedSegments, 10);
  assert.equal(diff.first, null);
  assert.deepEqual(diff.differences, []);
  assert.match(diff.note, /these two captures/);
});

test('a 5xx on one rung: the first divergence is that rung and sequence, ranked first', () => {
  const diff = compareSessions(capture('a'), capture('b', (r) => (r.documentId === 'lo' && r.sequence! >= 12 ? { status: 503, bytes: 900 } : {})));
  assert.equal(diff.first?.rung, '360p');
  assert.equal(diff.first.sequenceA, 12);
  const [response] = diff.first.differences;
  assert.deepEqual([response?.what, response?.a, response?.b], ['Segment response', 'HTTP 200', 'HTTP 503']);
  assert.equal(diff.differences[0]?.area, DiffArea.Delivery);
  assert.match(diff.differences[0]!.what, /360p: differs on 3 of 5/);
  assert.equal(diff.differences[0]!.evidence.b.length, 3);
});

test('another edge and cache MISS are listed, with request numbers on both sides', () => {
  const diff = compareSessions(capture('a'), capture('b', () => ({ server: '198.51.100.7:443', cdn: { cache: CacheResult.Miss } })));
  const edge = diff.differences.find((d) => d.what.startsWith('Edge server, 720p'));
  assert.deepEqual([edge?.a, edge?.b], ['192.0.2.1:443', '198.51.100.7:443']);
  const cache = diff.differences.find((d) => d.what.startsWith('CDN cache result, 720p'));
  assert.deepEqual([cache?.a, cache?.b], ['HIT', 'MISS']);
  assert.ok(cache!.evidence.a.length && cache!.evidence.b.length);
  assert.equal(diff.first?.sequenceA, 10);
});

test('segments are aligned by PROGRAM-DATE-TIME when the captures number them differently', () => {
  const diff = compareSessions(capture('a'), capture('b', (r) => ({ sequence: r.sequence! + 1000 })));
  assert.equal(diff.alignedBy, AlignedBy.Pdt);
  assert.equal(diff.alignedSegments, 10);
  assert.deepEqual(diff.differences, []);
});

test('an injected 404 is no delivery difference: it is told as an environment difference', () => {
  const b = capture('b', (r) => (r.documentId === 'lo' && r.sequence === 12 ? { status: 404, injected: 'r1' } : {}));
  b.session.faults = { rules: [{ id: 'r1', addedAt: 0, used: 1, target: ANY_RUNG, role: RequestRole.Segment, action: FaultAction.Status, status: 404, count: 1 }], injected: [] };
  const diff = compareSessions(capture('a'), b);
  assert.equal(diff.first, null);
  assert.ok(!diff.differences.some((d) => d.area === DiffArea.Delivery));
  const faults = diff.differences.find((d) => d.what === 'Faults injected by BitDog');
  assert.deepEqual([faults?.a, faults?.b], ['none', 'HTTP 404 on segment (next 1)']);
});

test('a segment served from the browser cache, or with no body size, has no size to compare', () => {
  const diff = compareSessions(capture('a'), capture('b', (r) => (r.sequence === 12 ? { fromCache: true, bytes: 0 } : r.sequence === 13 ? { bytes: 0 } : {})));
  assert.ok(!diff.differences.some((d) => d.what.startsWith('Segment size')), JSON.stringify(diff.differences));
});
