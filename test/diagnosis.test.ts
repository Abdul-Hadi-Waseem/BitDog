import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PlayerSample, StreamRequest } from '../src/shared/capture.ts';
import { CacheResult, DocumentKind, FetchedBy, IncidentSource, RequestRole, SESSION_VERSION, SessionStatus, THROTTLE_PRESETS, ThrottlePreset } from '../src/shared/constants.ts';
import { diagnose, Layer, Rule, Strength, type DiagnosisInput } from '../src/shared/diagnosis.ts';
import { PlayerEventKind } from '../src/shared/playback.ts';
import { MseEventKind, type Session } from '../src/shared/session.ts';
import { TimingCheck } from '../src/shared/timing.ts';
import { TrackKind } from '../src/shared/tracks.ts';

const STARTED = '2026-01-01T00:00:00.000Z';
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\nhi.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlo.m3u8\n';
const doc = (id: string, kind: DocumentKind, url: string, text = '') => ({ id, kind, requestedUrl: url, url, text, fetchedBy: FetchedBy.Player, firstSeenAt: STARTED, textAt: STARTED, playerLoads: 1 });

function session(extra: Partial<Session> = {}): Session {
  return {
    version: SESSION_VERSION, id: 's', input: { url: 'https://site.example/watch', kind: 'page' }, status: SessionStatus.Recording, startedAt: STARTED,
    players: [], drmKeysAttached: false, drmSystems: [], incidents: [], playback: [], packetCapture: { available: false }, servers: [], timing: { findings: [], behindLive: [] },
    documents: [doc('m', DocumentKind.HlsMaster, 'https://cdn.example/master.m3u8', MASTER), doc('hi', DocumentKind.HlsMedia, 'https://cdn.example/hi.m3u8'), doc('lo', DocumentKind.HlsMedia, 'https://cdn.example/lo.m3u8')],
    failures: [], ...extra,
  };
}

let no = 0;
/** A 2 s segment of the 720p rung that arrived quickly, unless `extra` says otherwise. */
const seg = (at: number, extra: Partial<StreamRequest> = {}): StreamRequest => ({
  no: ++no, at, role: RequestRole.Segment, method: 'GET', url: `https://cdn.example/hi_${no}.m4s`, status: 200, documentId: 'hi', sequence: no, duration: 2, bytes: 500_000,
  timing: { firstByte: 40, download: 200, total: 250 }, cdn: { cache: CacheResult.Hit }, requestHeaders: {}, responseHeaders: {}, ...extra,
});
const input = (requests: StreamRequest[], extra: Partial<Session> = {}, samples: PlayerSample[] = []): DiagnosisInput => {
  requests.forEach((r, i) => (r.no = i + 1));
  return { session: session(extra), requests, samples };
};
const find = (input: DiagnosisInput, rule: Rule) => diagnose(input).incidents.filter((i) => i.rule === rule);

test('a healthy session has no incidents and says what was checked', () => {
  const result = diagnose(input([seg(0), seg(2000), seg(4000)]));
  assert.deepEqual(result.incidents, []);
  assert.match(result.checked.join(' '), /3 player requests, none failed/);
});

test('manifest 403 on an expired signed address: entitlement, with the expiry as evidence', () => {
  const expired = Date.parse(STARTED) / 1000 - 60;
  const [found] = find(input([seg(0, { role: RequestRole.Manifest, url: `https://cdn.example/master.m3u8?expires=${expired}&sig=abc`, status: 403, documentId: 'm' })]), Rule.Refused);
  assert.equal(found?.layer, Layer.Drm);
  assert.equal(found.strength, Strength.Strong);
  assert.match(found.headline, /refused \(HTTP 403\).*expired/);
  assert.ok(found.clearing.some((x) => x.layer === Layer.Player));
});

test('segments 5xx on a cache MISS: the origin first, the CDN as the alternative, never a global claim', () => {
  const failed = [1, 2, 3].map((i) => seg(i * 2000, { status: 503, cdn: { name: 'SomeCDN', cache: CacheResult.Miss, cacheFrom: 'x-cache' }, responseHeaders: { 'x-cache': 'MISS', 'content-type': 'text/html' }, bytes: 900 }));
  const [found] = find(input([seg(0), ...failed]), Rule.MediaFailed);
  assert.equal(found?.layer, Layer.Origin);
  assert.ok(found.alternatives.some((a) => a.layer === Layer.Cdn));
  assert.match(found.headline, /on this route/);
  assert.match(found.supporting[0]!.text, /MISS.*origin.*HTML page/);
  assert.ok(found.supporting.every((e) => e.requestNo !== undefined));
});

test('a 5xx served from the CDN cache points at the CDN', () => {
  const [found] = find(input([seg(0, { status: 500, responseHeaders: { age: '30' } })]), Rule.MediaFailed);
  assert.equal(found?.layer, Layer.Cdn);
});

test('slow segments under BitDog\'s own limit are never blamed on the CDN or network', () => {
  const throttle = [{ at: 0, ...THROTTLE_PRESETS[ThrottlePreset.Slow3g] }];
  const slow = [0, 1, 2, 3, 4].map((i) => seg(i * 2000, { timing: { firstByte: 1500, download: 4000, total: 5500 } }));
  const result = diagnose(input(slow, { throttle }));
  assert.ok(!result.incidents.some((i) => i.rule === Rule.SlowFirstByte || i.rule === Rule.LowThroughput || i.rule === Rule.MissSlow), JSON.stringify(result.incidents.map((i) => i.rule)));
  assert.match(result.checked.join(' '), /5 requests under BitDog's own network limit/);
});

test('high first byte across requests: CDN suspected, the route cleared by packets', () => {
  const slow = [0, 1, 2, 3, 4].map((i) => seg(i * 2000, { server: '10.0.0.1:443', timing: { firstByte: 1400, download: 100, total: 1500 } }));
  const servers = [{ server: '10.0.0.1:443', quic: false, rttMedian: 12, rttSamples: 40, retransmits: 0, lost: 0 }];
  const [found] = find(input(slow, { servers }), Rule.SlowFirstByte);
  assert.equal(found?.layer, Layer.Cdn);
  assert.ok(found.clearing.some((x) => x.layer === Layer.Network && /12 ms/.test(x.text)));
});

test('low throughput with a quick first byte: the client network', () => {
  const slow = [0, 1, 2].map((i) => seg(i * 3000, { timing: { firstByte: 50, download: 2600, total: 2650 } }));
  const [found] = find(input(slow), Rule.LowThroughput);
  assert.equal(found?.layer, Layer.Network);
  assert.match(found.supporting[0]!.text, /declared at 3\.0 Mbps/);
});

test('cache MISS slow and HIT fast in the same rung: origin fetch', () => {
  const requests = [
    ...[0, 1, 2].map((i) => seg(i * 2000, { cdn: { cache: CacheResult.Miss }, timing: { firstByte: 900, download: 100, total: 1000 } })),
    ...[3, 4, 5].map((i) => seg(i * 2000, { timing: { firstByte: 30, download: 100, total: 130 } })),
  ];
  const [found] = find(input(requests), Rule.MissSlow);
  assert.equal(found?.layer, Layer.Origin);
  assert.match(found.supporting[0]!.text, /720p: MISS median 900 ms over 3, HIT median 30 ms over 3/);
});

test('timestamp faults from the timing checks: the packager, and not the player', () => {
  const finding = { check: TimingCheck.CutAudioFrame, severity: 'error' as const, rung: 'audio', measured: 'last frame written as 0.005 s', expected: '', meaning: 'Chromium may freeze.', at: 4000, requestNo: 1 };
  const [found] = find(input([seg(4000)], { timing: { findings: [finding], behindLive: [] } }), Rule.MediaTiming);
  assert.equal(found?.layer, Layer.Origin);
  assert.equal(found.strength, Strength.Strong);
  assert.ok(found.clearing.some((x) => x.layer === Layer.Player));
});

test('the playlist stopped advancing: origin or packager', () => {
  const finding = { check: TimingCheck.Stalled, severity: 'error' as const, rung: '720p', measured: 'no new segment for 9 s', expected: '', meaning: '', at: 9000, requestNo: 1 };
  const [found] = find(input([seg(9000, { role: RequestRole.Playlist, cdn: { cache: CacheResult.Unknown } })], { timing: { findings: [finding], behindLive: [] } }), Rule.PlaylistStalled);
  assert.equal(found?.layer, Layer.Origin);
});

test('downloads fine but MSE append fails: player and browser, with the CDN cleared', () => {
  const requests = [seg(0, { tracks: [{ kind: TrackKind.Video, codec: 'avc1', packets: 50, first: 0, last: 2, duration: 2, kbps: 800, width: 1280, height: 720 }] }), seg(2000)];
  const mse = { appends: 3, appendedBytes: 1000, events: [{ at: 3000, kind: MseEventKind.AppendError, mime: 'video/mp4; codecs="avc1.4d401f"', bytes: 500_000, message: 'parse failed' }] };
  const [found] = find(input(requests, { mse }), Rule.AppendFailed);
  assert.equal(found?.layer, Layer.Player);
  assert.equal(found.strength, Strength.Strong);
  assert.ok(found.clearing.some((x) => x.layer === Layer.Cdn && /Not a CDN issue/.test(x.text)));
  assert.ok(found.clearing.some((x) => x.layer === Layer.Origin));
  assert.match(found.supporting[0]!.text, /avc1\.4d401f.*500,000 bytes/);
});

test('QuotaExceededError: the player filled the buffer', () => {
  const mse = { appends: 3, appendedBytes: 1000, events: [{ at: 3000, kind: MseEventKind.AppendRefused, message: 'QuotaExceededError: full' }] };
  assert.equal(find(input([seg(0)], { mse }), Rule.BufferFull)[0]?.layer, Layer.Player);
  assert.equal(find(input([seg(0)], { mse }), Rule.AppendFailed).length, 0);
});

test('append succeeds but the decoder fails: player, with codec compatibility as the alternative', () => {
  const incidents = [{ id: 'i', source: IncidentSource.Video, message: 'MEDIA_ERR_DECODE: bad frame', firstAt: '2026-01-01T00:00:03.000Z', lastAt: '2026-01-01T00:00:03.000Z', count: 1 }];
  const [found] = find(input([seg(0), seg(2000)], { incidents, mse: { appends: 4, appendedBytes: 9, events: [] } }), Rule.DecodeFailed);
  assert.equal(found?.strength, Strength.Strong);
  assert.ok(found.alternatives.some((a) => a.layer === Layer.Origin));
});

test('a licence failure is DRM, and the segments clear the CDN', () => {
  const requests = [seg(0), seg(1000, { role: RequestRole.Licence, method: 'POST', status: 403, documentId: undefined })];
  const [found] = find(input(requests), Rule.Licence);
  assert.equal(found?.layer, Layer.Drm);
  assert.ok(found.clearing.some((x) => x.layer === Layer.Cdn));
});

const sample = (at: number, extra: Partial<PlayerSample> = {}): PlayerSample => ({ at, position: at / 1000, buffer: 10, width: 1280, height: 720, paused: false, dropped: 0, frames: at / 40, ...extra });
const events = (start: number, end: number) => [
  { at: 0, kind: PlayerEventKind.Play, position: 0, height: 720 }, { at: 500, kind: PlayerEventKind.Playing, position: 0, height: 720 },
  { at: start, kind: PlayerEventKind.Waiting, position: start / 1000, height: 720 }, { at: end, kind: PlayerEventKind.Playing, position: start / 1000, height: 720 },
];

test('buffer falls despite healthy downloads: the player stopped asking', () => {
  const [found] = find(input([seg(0), seg(1000)], { playback: events(20_000, 22_000) }, [sample(19_000, { buffer: 0.2 })]), Rule.Stall);
  assert.equal(found?.layer, Layer.Player);
  assert.equal(found.strength, Strength.Strong);
  assert.match(found.headline, /buffer ran out although downloads were healthy/);
});

test('a freeze with media buffered and a cut audio frame nearby: the packager', () => {
  const finding = { check: TimingCheck.CutAudioFrame, severity: 'error' as const, rung: 'audio', measured: 'cut', expected: '', meaning: '', at: 18_000, requestNo: 1 };
  const [found] = find(input([seg(18_000)], { playback: events(20_000, 22_000), timing: { findings: [finding], behindLive: [] } }, [sample(19_000, { buffer: 6 })]), Rule.Stall);
  assert.equal(found?.layer, Layer.Origin);
  assert.match(found.headline, /6\.0 s still buffered: a freeze without a network cause/);
});

test('buffer healthy but frames stop: decoder or rendering', () => {
  const samples = [sample(1000), ...[2000, 3000, 4000, 5000].map((at) => sample(at, { frames: 25 }))];
  const [found] = find(input([seg(0)], {}, samples), Rule.FramesStopped);
  assert.equal(found?.layer, Layer.Player);
});

test('only one rendition malformed: the ladder or packager, strongly', () => {
  const video = (height: number, startsWithKeyframe: boolean) => [{ kind: TrackKind.Video, codec: 'avc1', packets: 50, first: 0, last: 2, duration: 2, kbps: 500, width: height * 16 / 9, height, startsWithKeyframe }];
  const requests = [seg(0, { tracks: video(720, false) }), seg(2000, { documentId: 'lo', tracks: video(360, true) })];
  const [found] = find(input(requests), Rule.Rendition);
  assert.equal(found?.layer, Layer.Origin);
  assert.equal(found.strength, Strength.Strong);
  assert.match(found.headline, /^Only 720p: no keyframe at the start/);
});

test('no behind-live answer for on-demand media', () => {
  assert.ok(!diagnose(input([seg(0, { documentId: 'lo' })], {}, [sample(9000, { seekableEnd: 20, position: 16 })])).answers.some((a) => /behind live/.test(a.question)));
});

test('answers: behind live split into publish delay and player offset; stuck at a rung', () => {
  const behind = [{ at: 9000, rung: '720p', seconds: 6 }];
  const live = { playback: 'Live' as const, segments: 6, windowSeconds: 12, programDateTime: true, discontinuities: 0, keys: [], independentSegments: false };
  const documents = session().documents.map((d) => (d.id === 'lo' ? { ...d, facts: live } : d));
  const { answers } = diagnose(input([seg(0, { documentId: 'lo' })], { documents, timing: { findings: [], behindLive: behind } }, [sample(9000, { height: 360, seekableEnd: 20, position: 16, shownWidth: 640, shownHeight: 360 })]));
  assert.match(answers.find((a) => /behind live/.test(a.question))!.answer, /About 10\.0 s behind live.*publish delay.*4\.0 s behind/);
  assert.match(answers.find((a) => /360p/.test(a.question))!.answer, /next rung, 720p, declares 3\.0 Mbps.*shown 640×360/);
});

test('a refused manifest whose address has a broken % sequence is still diagnosed', () => {
  const requests = [seg(0, { role: RequestRole.Manifest, url: 'https://cdn.example/master.m3u8?q=%E0%A4%A', status: 403, documentId: 'm' })];
  assert.equal(find(input(requests), Rule.Refused).length, 1);
});

test('endOfStream(network) is the player blaming delivery, not a refused append', () => {
  const mse = { appends: 3, appendedBytes: 1000, events: [{ at: 3000, kind: MseEventKind.EndedWithError, message: "endOfStream('network')" }] };
  const result = input([seg(0)], { mse });
  assert.equal(find(result, Rule.AppendFailed).length, 0);
  const [found] = find(result, Rule.MediaFailed);
  assert.equal(found?.layer, Layer.Network);
  const decode = { ...mse, events: [{ ...mse.events[0]!, message: "endOfStream('decode')" }] };
  assert.equal(find(input([seg(0)], { mse: decode }), Rule.DecodeFailed)[0]?.layer, Layer.Player);
});

test('a stall behind a request that got no answer blames the network, like the failed request itself', () => {
  const reset = { status: undefined, error: 'net::ERR_CONNECTION_RESET', timing: {} };
  const result = input([seg(0), seg(19_000, reset)], { playback: events(20_000, 22_000) }, [sample(19_500, { buffer: 0.2 })]);
  const [stall] = find(result, Rule.Stall);
  const [failed] = find(result, Rule.MediaFailed);
  assert.equal(stall?.layer, Layer.Network);
  assert.equal(failed?.layer, Layer.Network);
  assert.ok(stall.alternatives.some((a) => a.layer === Layer.Cdn));
});

test('requests with no answer under BitDog\'s own limit are not blamed on the network', () => {
  const throttle = [{ at: 0, ...THROTTLE_PRESETS[ThrottlePreset.Slow3g] }];
  const [found] = find(input([seg(1000, { status: undefined, error: 'net::ERR_TIMED_OUT', timing: {} })], { throttle }), Rule.MediaFailed);
  assert.equal(found?.strength, Strength.Weak);
  assert.match(found.headline, /under BitDog's own network limit/);
});

test('Chrome media log: only decoder errors are the decoder; network ones go to the network, others stay weak', () => {
  const chrome = (message: string) => ({ incidents: [{ id: 'i', source: IncidentSource.Chrome, message, firstAt: '2026-01-01T00:00:03.000Z', lastAt: '2026-01-01T00:00:03.000Z', count: 1 }] });
  assert.match(find(input([seg(0)], chrome('PIPELINE_ERROR_DECODE: bad frame')), Rule.DecodeFailed)[0]!.headline, /decoder failed/);
  assert.equal(find(input([seg(0)], chrome('PIPELINE_ERROR_NETWORK')), Rule.MediaFailed)[0]?.layer, Layer.Network);
  const [other] = find(input([seg(0)], chrome('PipelineStatus 9')), Rule.DecodeFailed);
  assert.equal(other?.strength, Strength.Weak);
  assert.doesNotMatch(other.headline, /decoder/);
});

test('a sequence gap under BitDog\'s limit labels its alternative as the player', () => {
  const throttle = [{ at: 0, ...THROTTLE_PRESETS[ThrottlePreset.Slow3g] }];
  const finding = { check: TimingCheck.SequenceGap, severity: 'warning' as const, rung: '720p', measured: 'skipped 3', expected: '', meaning: '', at: 4000, requestNo: 1 };
  const [found] = find(input([seg(4000)], { throttle, timing: { findings: [finding], behindLive: [] } }), Rule.MediaTiming);
  assert.equal(found?.layer, Layer.Network);
  assert.match(found.headline, /BitDog's own limit/);
  assert.ok(found.alternatives.every((a) => a.layer !== Layer.Player || !/limit \(/.test(a.text)));
});

test('frames that stop while the window is hidden are not a frozen picture, and checked says so', () => {
  const samples = [sample(1000), ...[2000, 3000, 4000, 5000].map((at) => sample(at, { frames: 25, hidden: true }))];
  const result = diagnose(input([seg(0)], {}, samples));
  assert.ok(!result.incidents.some((i) => i.rule === Rule.FramesStopped));
  assert.match(result.checked.join(' '), /4 samples taken with the capture window hidden/);
  assert.match(result.checked.join(' '), /MSE in a worker are not observed/);
});
