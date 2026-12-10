import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StreamRequest } from '../src/shared/capture.ts';
import { CacheResult, RequestRole } from '../src/shared/constants.ts';
import { timingFindings, TimingCheck } from '../src/shared/timing.ts';

let no = 0;
const load = (at: number, first: number, count: number, pdt?: string): StreamRequest => ({
  no: ++no, at, role: RequestRole.Playlist, method: 'GET', url: 'https://cdn.example/v.m3u8', status: 200, documentId: 'v', timing: {}, cdn: { cache: CacheResult.Unknown }, requestHeaders: {}, responseHeaders: {},
  text: ['#EXTM3U', '#EXT-X-TARGETDURATION:4', `#EXT-X-MEDIA-SEQUENCE:${first}`, ...(pdt ? [`#EXT-X-PROGRAM-DATE-TIME:${pdt}`] : []), ...Array.from({ length: count }, (_, i) => `#EXTINF:4,\ns${first + i}.ts`)].join('\n'),
});
const run = (requests: StreamRequest[], startedAt = 0) => timingFindings({ requests, rungOf: () => '1080p', startedAt });

test('notices segments that left the window between reloads, and a playlist that stopped', () => {
  const { findings } = run([load(0, 10, 3), load(4000, 11, 3), load(30_000, 20, 3), load(34_000, 20, 3), load(43_000, 20, 3)]);
  assert.deepEqual(findings.map((f) => f.check), [TimingCheck.SequenceGap, TimingCheck.Stalled]);
  assert.match(findings[0]!.measured, /^6 segments/);
  assert.match(findings[1]!.measured, /13 s/);
});

test('measures how far the newest segment is behind the clock', () => {
  const startedAt = Date.parse('2026-01-01T00:01:00Z');
  const { behindLive, findings } = run([load(0, 1, 3, '2026-01-01T00:00:00Z')], startedAt);
  assert.deepEqual(behindLive.map((p) => p.seconds), [48]);
  assert.equal(findings[0]?.check, TimingCheck.BehindLive);
});
