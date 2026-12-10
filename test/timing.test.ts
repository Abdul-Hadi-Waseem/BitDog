import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StreamRequest } from '../src/shared/capture.ts';
import { CacheResult, FetchedBy, RequestRole } from '../src/shared/constants.ts';
import { Severity } from '../src/shared/issues.ts';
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

test('a playlist that stopped while BitDog limited the network is only a warning, and says so', () => {
  const requests = [load(0, 10, 3), load(4000, 11, 3), load(30_000, 20, 3), load(34_000, 20, 3), load(43_000, 20, 3)];
  const { findings } = timingFindings({ requests, rungOf: () => '1080p', startedAt: 0, throttle: [{ at: 35_000, name: 'Slow 3G', limit: { mbps: 0.4, latencyMs: 400 } }] });
  assert.deepEqual(findings.map((f) => [f.check, f.severity]), [[TimingCheck.SequenceGap, Severity.Error], [TimingCheck.Stalled, Severity.Warning]]);
  assert.match(findings[1]!.measured, /while BitDog limited the network to Slow 3G$/);
});

test('measures how far the newest segment is behind the clock', () => {
  const startedAt = Date.parse('2026-01-01T00:01:00Z');
  const { behindLive, findings } = run([load(0, 1, 3, '2026-01-01T00:00:00Z')], startedAt);
  assert.deepEqual(behindLive.map((p) => p.seconds), [48]);
  assert.equal(findings[0]?.check, TimingCheck.BehindLive);
});

test('playlist loads BitDog stalled on purpose are no stall, gap or behind-live finding', () => {
  const stale = [load(8000, 10, 3), load(12_000, 10, 3), load(16_000, 10, 3), load(30_000, 10, 3)];
  stale.forEach((r) => (r.injected = 'r1'));
  const { findings } = run([load(0, 10, 3), load(4000, 10, 3), ...stale, load(34_000, 20, 3)]);
  assert.deepEqual(findings, []);
});

test('a gap in BitDog\'s own reloads is never mixed with the player\'s, and is only a note', () => {
  const own = [load(0, 10, 3), load(30_000, 20, 3)].map((r) => ({ ...r, fetchedBy: FetchedBy.BitDog }));
  // The player's loads of the same playlist, between BitDog's, would have hidden or caused a gap if mixed.
  const { findings } = run([own[0]!, load(4000, 11, 3), load(8000, 12, 3), own[1]!]);
  assert.deepEqual(findings.map((f) => [f.check, f.severity]), [[TimingCheck.SequenceGap, Severity.Info]]);
  assert.match(findings[0]!.measured, /BitDog's own reloads: BitDog's own view of this rung has a gap; not a stream fault$/);
});

test('a gap across the viewer\'s seek or jump to live, or a stint on another rung, is no fault', () => {
  const seeked = timingFindings({ requests: [load(0, 10, 3), load(30_000, 20, 3)], rungOf: () => '1080p', startedAt: 0, seeks: [29_000] }).findings;
  assert.deepEqual(seeked.map((f) => f.severity), [Severity.Info]);
  assert.match(seeked[0]!.measured, /the viewer seeked or jumped to live at 29 s$/);
  const other: StreamRequest = { ...load(10_000, 0, 0), role: RequestRole.Segment, documentId: 'other', text: undefined };
  assert.deepEqual(run([load(0, 10, 3), other, load(30_000, 20, 3)]).findings.map((f) => f.severity), [Severity.Info]);
});

test('an unchanged reload whose text left the window still counts, and none is kept without its text', () => {
  const startedAt = Date.parse('2026-01-01T00:01:00Z');
  const first = load(0, 1, 3, '2026-01-01T00:00:00Z');
  const { text: _text, ...same } = { ...load(1000, 1, 3, '2026-01-01T00:00:00Z'), sameTextAs: first.no };
  // The recorder's own list: its oldest request leaves memory between checks.
  const requests: StreamRequest[] = [first, same];
  assert.equal(run(requests, startedAt).behindLive.length, 2);
  requests.splice(0, 1);
  assert.deepEqual(run(requests, startedAt).behindLive.map((p) => p.seconds), [49]);
  // A list never seen with that text: the reload is left out, not kept without a text.
  assert.deepEqual(run([{ ...same }], startedAt).behindLive, []);
});
