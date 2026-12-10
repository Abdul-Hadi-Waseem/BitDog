import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SegmentTrack, StreamRequest } from '../src/shared/capture.ts';
import { avOffsets, AvFlagKind, ChangeKind, edgeSwitches, playlistChanges, SwitchKind, type PlaylistText } from '../src/shared/changes.ts';
import { CacheResult, RequestRole } from '../src/shared/constants.ts';
import { TrackKind } from '../src/shared/tracks.ts';

const load = (no: number, text: string, documentId = 'v'): PlaylistText => ({ no, at: no * 4000, rung: '720p', documentId, url: 'https://cdn.example/v.m3u8', text });
const live = (first: number, count: number, head = '') => ['#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${first}`, head, ...Array.from({ length: count }, (_, i) => `#EXTINF:4,\ns${first + i}.ts`)].filter(Boolean).join('\n');

test('a live window that only slides is not a change, and an honest empty list', () => {
  assert.deepEqual(playlistChanges([load(1, live(10, 3)), load(2, live(11, 3)), load(3, live(12, 3))]), []);
});

test('ladder change: a rung removed and one re-declared, with the diff of the two texts', () => {
  const master = (top: string) => `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=${top},RESOLUTION=1280x720\nhi.m3u8?token=1\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlo.m3u8\n`;
  const changes = playlistChanges([load(1, master('3000000'), 'm'), load(2, master('2500000').replace(/#EXT-X-STREAM-INF:BANDWIDTH=800000.*\nlo.m3u8\n/, ''), 'm')]);
  assert.deepEqual(changes.map((c) => c.kind), [ChangeKind.Ladder, ChangeKind.Ladder]);
  assert.match(changes[0]!.what, /lo\.m3u8 removed \(BANDWIDTH=800000,RESOLUTION=640x360\)/);
  assert.match(changes[1]!.what, /hi\.m3u8: BANDWIDTH=3000000.* → BANDWIDTH=2500000/);
  assert.match(changes[0]!.diff, /^@@ .*\n(.*\n)*-#EXT-X-STREAM-INF:BANDWIDTH=3000000/);
  assert.doesNotMatch(changes[0]!.diff, /^(---|\+\+\+|Index)/m);
});

test('a media sequence that goes back is an encoder or packager restart', () => {
  const [change] = playlistChanges([load(1, live(500, 3)), load(2, live(0, 3))]);
  assert.equal(change?.kind, ChangeKind.SequenceBack);
  assert.match(change.what, /500 → 0/);
});

test('a new EXT-X-KEY is a key rotation; a new discontinuity and a target duration change are told too', () => {
  const key = (n: number) => `#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/k${n}"`;
  const before = live(10, 3, key(1));
  const after = `${live(11, 2, key(1)).replace('#EXT-X-TARGETDURATION:4', '#EXT-X-TARGETDURATION:6')}\n#EXT-X-DISCONTINUITY\n${key(2)}\n#EXTINF:4,\ns13.ts`;
  const kinds = playlistChanges([load(1, before), load(2, after)]).map((c) => c.kind);
  assert.deepEqual(kinds.toSorted(), [ChangeKind.Discontinuity, ChangeKind.KeyRotation, ChangeKind.TargetDuration].toSorted());
});

test('a program date time that does not follow from the segment before', () => {
  const pdt = (first: number, times: string[]) => ['#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${first}`, ...times.flatMap((t, i) => [`#EXT-X-PROGRAM-DATE-TIME:${t}`, `#EXTINF:4,`, `s${first + i}.ts`])].join('\n');
  const [change] = playlistChanges([load(1, pdt(1, ['2026-01-01T00:00:00.000Z', '2026-01-01T00:00:04.000Z'])), load(2, pdt(2, ['2026-01-01T00:00:04.000Z', '2026-01-01T00:00:10.000Z']))]);
  assert.equal(change?.kind, ChangeKind.PdtJump);
  assert.match(change.what, /\+2\.000 s/);
});

const track = (kind: TrackKind, first: number): SegmentTrack => ({ kind, codec: kind === TrackKind.Video ? 'avc1' : 'mp4a', packets: 50, first, last: first + 2, duration: 2, kbps: 500 });
const segment = (no: number, extra: Partial<StreamRequest> = {}): StreamRequest => ({
  no, at: no * 2000, role: RequestRole.Segment, method: 'GET', url: `https://edge.example/s${no}.ts`, status: 200, documentId: 'v', sequence: no, duration: 2,
  timing: { firstByte: 40, download: 100, total: 140 }, cdn: { cache: CacheResult.Hit }, requestHeaders: {}, responseHeaders: {}, ...extra,
});

test('a jump in the container audio/video offset is flagged; small jitter is not', () => {
  const offsets = [0.01, 0.02, 0.01, 0.31, 0.32];
  const requests = offsets.map((o, i) => segment(i + 1, { tracks: [track(TrackKind.Video, i * 2), track(TrackKind.Audio, i * 2 + o)] }));
  const { points, flags } = avOffsets(requests, () => '720p');
  assert.equal(points.length, 5);
  assert.deepEqual(flags.map((f) => [f.kind, f.no]), [[AvFlagKind.Jump, 4]]);
  assert.match(flags[0]!.text, /\+10 ms to \+310 ms at sequence 4/);
});

test('a steady drift in the offset is flagged once', () => {
  const requests = Array.from({ length: 8 }, (_, i) => segment(i + 1, { tracks: [track(TrackKind.Video, i * 2), track(TrackKind.Audio, i * 2 + i * 0.03)] }));
  assert.deepEqual(avOffsets(requests, () => '720p').flags.map((f) => f.kind), [AvFlagKind.Drift]);
});

test('a POP switch next to a rebuffer, followed by cache misses', () => {
  const pop = (no: number, location: string, cache: CacheResult) => segment(no, { server: '192.0.2.1:443', cdn: { name: 'SomeCDN', location, cache } });
  const requests = [pop(1, 'AAA', CacheResult.Hit), pop(2, 'AAA', CacheResult.Hit), pop(3, 'BBB', CacheResult.Miss), pop(4, 'BBB', CacheResult.Miss), pop(5, 'BBB', CacheResult.Miss), pop(6, 'BBB', CacheResult.Hit)];
  const [move, ...rest] = edgeSwitches(requests, [{ start: 7000, end: 9000, position: 6, ongoing: false }]).switches;
  assert.equal(rest.length, 0);
  assert.equal(move?.kind, SwitchKind.Pop);
  assert.deepEqual([move.from, move.to, move.no, move.previousNo, move.missesAfter, move.stall?.start], ['AAA', 'BBB', 3, 2, 3, 7000]);
});

test('signed key and init URIs and per-segment IVs are no key rotation or init change; a new key path is', () => {
  const key = (query: string, iv: string, path = 'k1') => `#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/${path}?token=${query}",IV=0x${iv}`;
  const map = (query: string) => `#EXT-X-MAP:URI="init.mp4?token=${query}",BYTERANGE="700@0"`;
  const text = (query: string, iv: string, path?: string) => live(10, 3, `${map(query)}\n${key(query, iv, path)}`);
  assert.deepEqual(playlistChanges([load(1, text('a', '01')), load(2, text('b', '02'))]), []);
  const [rotated] = playlistChanges([load(1, text('a', '01')), load(2, text('b', '02', 'k2'))]);
  assert.equal(rotated?.kind, ChangeKind.KeyRotation);
  assert.match(rotated.what, /URI=https:\/\/keys\.example\/k2$/);
});

test('DNS round-robin and IPv4/IPv6 alternation are no edge switches, and are told once', () => {
  const at = (no: number, server: string) => segment(no, { server });
  const [a, b, v6] = ['192.0.2.1:443', '192.0.2.2:443', '[2001:db8::1]:443'];
  const alternating = edgeSwitches([a, b, a, b, v6, a, v6, a].map((s, i) => at(i + 1, s)), []);
  assert.deepEqual(alternating, { switches: [], unsettled: ['edge.example'] });
  const settled = edgeSwitches([a, a, b, b, b].map((s, i) => at(i + 1, s)), []);
  assert.deepEqual(settled.switches.map((x) => [x.kind, x.from, x.to, x.no]), [[SwitchKind.Edge, '192.0.2.1', '192.0.2.2', 3]]);
  assert.deepEqual(settled.unsettled, []);
});
