import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StreamRequest } from '../src/shared/capture.ts';
import { CacheResult, RequestRole } from '../src/shared/constants.ts';
import { PlayerEventKind as K, qoeOf, sessionQoe, stallCauses, type PlayerEvent } from '../src/shared/playback.ts';

const e = (at: number, kind: PlayerEvent['kind'], height = 720, position = at / 1000): PlayerEvent => ({ at, kind, position, height });

test('works out startup, rebuffering, seeks and switches the way Mux Data does', () => {
  const qoe = qoeOf([
    e(1000, K.Play), e(1200, K.Waiting), e(2000, K.Resize, 360), e(2500, K.Playing, 360), // startup 1.5 s, not a rebuffer
    e(10_000, K.Resize, 720), e(20_000, K.Waiting), e(22_000, K.Playing), // a 2 s rebuffer and one upshift
    e(30_000, K.Seeking), e(30_100, K.Waiting), e(30_900, K.Seeked), e(31_000, K.Playing), // a seek, not a rebuffer
    e(40_000, K.Pause), e(50_000, K.Play), e(51_000, K.Resize, 480), e(60_000, K.Waiting), // a downshift, then a stall still open
  ], 61_000);
  assert.equal(qoe.startupMs, 1500);
  assert.equal(qoe.watchS, 39 + 11, 'pauses do not count');
  assert.deepEqual(qoe.stalls.map((s) => [s.start, s.end, s.ongoing]), [[20_000, 22_000, false], [60_000, 61_000, true]]);
  assert.equal(qoe.rebufferS, 3);
  assert.equal(qoe.rebufferPercent.toFixed(1), '6.0');
  assert.deepEqual([qoe.seekCount, qoe.seekLatencyMs, qoe.upshifts, qoe.downshifts], [1, 900, 1, 1]);
});

const request = (no: number, at: number, total: number, extra: Partial<StreamRequest> = {}): StreamRequest => ({
  no, at, role: RequestRole.Segment, method: 'GET', url: `https://cdn.example/s${no}.ts`, status: 200, duration: 2, timing: { total, firstByte: 50 }, cdn: { cache: CacheResult.Unknown }, requestHeaders: {}, responseHeaders: {}, ...extra,
});

test('names the requests that were failing or still downloading when a stall began', () => {
  const stall = { start: 20_000, end: 23_000, position: 18, ongoing: false };
  const causes = stallCauses(stall, [
    request(1, 10_000, 500), // done long before
    request(2, 18_000, 4500), // still downloading at 20 s, done at 22.5 s
    request(3, 21_000, 100, { status: 404 }),
    request(4, 19_000, 9000, { fetchedBy: 'bitdog' }), // BitDog's own, not the player's
    request(5, 21_500, 2000, { timing: { total: 2000, firstByte: 1800 } }),
  ]);
  assert.deepEqual(causes.map((c) => c.no), [3, 2, 5]);
  assert.match(causes[1]!.reason, /finished 2\.5 s later, took 4\.5 s, 2\.3× its 2 s of media/);
});

test('reports the content, not an ad playing in another element, and never counts a seek as a rebuffer', () => {
  const ad = [e(0, K.Play, 360), e(100, K.Playing, 360), e(200, K.Waiting, 360), e(5000, K.Ended, 360)].map((x) => ({ ...x, video: '2.1' }));
  const content = [
    e(5000, K.Play), e(6000, K.Playing), e(20_000, K.Seeking), e(20_400, K.Seeked, 720, 100), e(20_500, K.Waiting, 720, 100), e(23_000, K.Playing, 720, 100),
  ].map((x) => ({ ...x, video: '1.1' }));
  const qoe = sessionQoe({ playback: [...content, ...ad].toReversed() }, 30_000);
  assert.deepEqual([qoe.startupMs, qoe.rebufferCount, qoe.seekCount, qoe.seekLatencyMs, qoe.watchS], [1000, 0, 1, 3000, 25]);
});

test('a pause before the first frame starts startup again from the next play', () => {
  assert.equal(qoeOf([e(0, K.Play), e(100, K.Pause), e(9000, K.Play), e(9500, K.Playing)], 10_000).startupMs, 500);
});

test('counts a request the player gave up on, and finds causes far into a long list', () => {
  const filler = Array.from({ length: 50_000 }, (_, i) => request(i + 1, i * 10, 5));
  const stall = { start: 600_000, end: 603_000, position: 590, ongoing: false };
  const causes = stallCauses(stall, [...filler, request(50_001, 599_000, 2500, { error: 'net::ERR_ABORTED', status: undefined })]);
  assert.deepEqual(causes.map((c) => c.no), [50_001]);
  assert.match(causes[0]!.reason, /given up by the player while the stall began/);
});
