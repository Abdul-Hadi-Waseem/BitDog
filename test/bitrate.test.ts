import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BitrateCheck, bitrateFindings, rungBits } from '../src/shared/bitrate.ts';
import type { SegmentTrack, StreamRequest } from '../src/shared/capture.ts';
import { CacheResult, DocumentKind, RequestRole } from '../src/shared/constants.ts';
import type { CapturedDocument } from '../src/shared/session.ts';
import type { Stream } from '../src/shared/streams.ts';
import { TrackKind } from '../src/shared/tracks.ts';

type Spec = { id: string; height: number; bandwidth: number; codecs?: string };
const doc = (id: string, kind: DocumentKind = DocumentKind.HlsMedia) => ({ id, kind, url: `https://cdn.example/${id}.m3u8`, requestedUrl: `https://cdn.example/${id}.m3u8`, text: '' }) as CapturedDocument;
const stream = (rungs: Spec[]): Stream => ({
  root: doc('master', DocumentKind.HlsMaster), playerLoads: 1,
  playlists: rungs.map((r) => ({ url: `https://cdn.example/${r.id}.m3u8`, document: doc(r.id), variant: { line: 0, url: `https://cdn.example/${r.id}.m3u8`, bandwidth: r.bandwidth, width: (r.height * 16) / 9, height: r.height, fps: 25, codecs: r.codecs ?? 'avc1.64001f,mp4a.40.2' } })),
});

let no = 0;
const request = (documentId: string, role: RequestRole, tracks?: SegmentTrack[]): StreamRequest => ({
  no: ++no, at: no * 1000, role, method: 'GET', url: `https://cdn.example/${documentId}/${no}`, status: 200, documentId, sequence: no, timing: {}, cdn: { cache: CacheResult.Unknown }, requestHeaders: {}, responseHeaders: {}, tracks,
});
const video = (height: number, kbps: number, extra: Partial<SegmentTrack> = {}): SegmentTrack => ({
  kind: TrackKind.Video, codec: 'avc1.64001f', packets: 50, first: 0, last: 2, duration: 2, kbps, width: (height * 16) / 9, height, fps: 25, ...extra,
});
const segments = (id: string, height: number, kbpsList: number[], extra?: Partial<SegmentTrack>) => kbpsList.map((kbps) => request(id, RequestRole.Segment, [video(height, kbps, extra)]));

test('bits per pixel: flags the rung far above and the rung far below the ladder', () => {
  // 1280×720×25 = 23 Mpx/s: 2,300 kbps is 0.1 bpp. 360p at 0.1 bpp is 576 kbps; 540p at 0.1 is 1,296 kbps.
  const s = stream([{ id: 'a', height: 360, bandwidth: 1_000_000 }, { id: 'b', height: 540, bandwidth: 1_600_000 }, { id: 'c', height: 720, bandwidth: 2_500_000 }, { id: 'd', height: 1080, bandwidth: 4_000_000 }]);
  const requests = [...segments('a', 360, [1500]), ...segments('b', 540, [1300]), ...segments('c', 720, [2300]), ...segments('d', 1080, [2000])];
  assert.deepEqual(rungBits(requests, s).map((r) => [r.name, Number(r.bpp.toFixed(3))]), [['540p25', 0.1], ['360p25', 0.26], ['1080p25', 0.039], ['720p25', 0.1]]);
  const found = bitrateFindings(requests, s).filter((f) => f.check === BitrateCheck.BppHigh || f.check === BitrateCheck.BppLow);
  assert.deepEqual(found.map((f) => [f.check, f.rung]), [[BitrateCheck.BppHigh, '360p25'], [BitrateCheck.BppLow, '1080p25']]);
  assert.equal(found[0]!.requestNo, requests[0]!.no);
});

test('bits per pixel: needs three rungs of one codec, and compares codecs apart', () => {
  const s = stream([{ id: 'a', height: 360, bandwidth: 1_000_000 }, { id: 'b', height: 720, bandwidth: 2_000_000 }, { id: 'c', height: 1080, bandwidth: 3_000_000, codecs: 'hvc1.1.6.L120.90' }]);
  const requests = [...segments('a', 360, [2000]), ...segments('b', 720, [500]), ...segments('c', 1080, [3000], { codec: 'hvc1.1.6.L120.90' })];
  assert.deepEqual(bitrateFindings(requests, s).filter((f) => f.check === BitrateCheck.BppHigh || f.check === BitrateCheck.BppLow), []);
});

test('rung spacing: steps outside Apple\'s example ladders (1.25× to 2.6×) between neighbours of one codec', () => {
  const s = stream([{ id: 'a', height: 360, bandwidth: 850_000 }, { id: 'b', height: 480, bandwidth: 1_000_000 }, { id: 'c', height: 720, bandwidth: 3_000_000 }, { id: 'd', height: 1080, bandwidth: 5_000_000 }]);
  const master = request('master', RequestRole.Manifest);
  const found = bitrateFindings([master], s);
  assert.deepEqual(found.map((f) => [f.check, f.rung]), [[BitrateCheck.CloseStep, '360p25 → 480p25'], [BitrateCheck.BigJump, '480p25 → 720p25']]);
  assert.equal(found[0]!.requestNo, master.no);
  assert.match(found[1]!.measured, /1,000 kbps → 3,000 kbps declared, 3×/);
});

test('spikes: each segment over twice its rung\'s median, with its request number', () => {
  const s = stream([{ id: 'a', height: 720, bandwidth: 3_000_000 }]);
  const requests = segments('a', 720, [2000, 2100, 1900, 5000, 2000, 2050]);
  const found = bitrateFindings(requests, s);
  assert.deepEqual(found.map((f) => [f.check, f.requestNo]), [[BitrateCheck.Spike, requests[3]!.no]]);
  assert.match(found[0]!.measured, /^5,000 kbps in seq \d+, 2\.47× the rung's median 2,025 kbps$/);
  // Too few segments for a median to mean anything.
  assert.deepEqual(bitrateFindings(requests.slice(0, 4), s), []);
});

test('injected and failed segments are left out', () => {
  const s = stream([{ id: 'a', height: 720, bandwidth: 3_000_000 }]);
  const requests = segments('a', 720, [2000, 2000, 2000, 2000, 2000, 9000]);
  requests[5]!.injected = 'r1';
  assert.deepEqual(bitrateFindings(requests, s), []);
  assert.equal(rungBits(requests, s)[0]!.segments.length, 5);
});

test('keyframe cost: a note when keyframes take most of the video bytes', () => {
  const s = stream([{ id: 'a', height: 720, bandwidth: 3_000_000 }]);
  const found = bitrateFindings(segments('a', 720, [2000, 2000], { keyframeShare: 0.6 }), s);
  assert.deepEqual(found.map((f) => [f.check, f.measured]), [[BitrateCheck.KeyframeCost, '60% of the video bytes are keyframes (median over 2 segments)']]);
  assert.deepEqual(bitrateFindings(segments('a', 720, [2000, 2000], { keyframeShare: 0.2 }), s), []);
});
