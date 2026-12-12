import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PlayerSample, StreamRequest } from '../src/shared/capture.ts';
import { CacheResult, DocumentKind, FetchedBy, IncidentSource, RequestRole, SESSION_VERSION, SessionStatus, THROTTLE_PRESETS, ThrottlePreset } from '../src/shared/constants.ts';
import { diagnose, Layer, Rule, Strength, type DiagnosisInput } from '../src/shared/diagnosis.ts';
import { ANY_RUNG, FaultAction, type ActiveFault, type FaultRule, type InjectedFault } from '../src/shared/faults.ts';
import { Severity } from '../src/shared/issues.ts';
import { PlayerEventKind } from '../src/shared/playback.ts';
import { MseEventKind, type Session } from '../src/shared/session.ts';
import { TimingCheck } from '../src/shared/timing.ts';
import { TrackKind } from '../src/shared/tracks.ts';

const STARTED = '2026-01-01T00:00:00.000Z';
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\nhi.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=640x360\nlo.m3u8\n';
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

test('dropped frames are judged per sample: hidden stretches are left out instead of skipping the session', () => {
  // Visible: 25 frames a second, none dropped. Hidden: heavy drops, which say nothing about the decoder.
  const visible = Array.from({ length: 20 }, (_, i) => sample((i + 1) * 1000, { frames: (i + 1) * 25 }));
  const hidden = [21, 22, 23, 24].map((i) => sample(i * 1000, { frames: i * 25, dropped: (i - 20) * 20, hidden: true }));
  assert.equal(find(input([seg(0)], {}, [...visible, ...hidden]), Rule.DroppedFrames).length, 0);
  // Visible again, dropping a third of its frames: counted although the window was hidden earlier.
  const after = Array.from({ length: 12 }, (_, i) => sample((25 + i) * 1000, { frames: 600 + (i + 1) * 25, dropped: 80 + (i + 1) * 9 }));
  const [found] = find(input([seg(0)], {}, [...visible, ...hidden, ...after]), Rule.DroppedFrames);
  assert.match(found!.headline, /^\d+% of frames dropped while the window was visible \(99 of 775\)/);
});

test('a POP switch next to a rebuffer and a run of cache misses is a CDN hypothesis on this route', () => {
  const at = (n: number, location: string, cache: CacheResult) => seg(n * 2000, { cdn: { name: 'SomeCDN', location, cache } });
  const requests = [at(0, 'AAA', CacheResult.Hit), at(1, 'AAA', CacheResult.Hit), ...[2, 3, 4].map((n) => at(n, 'BBB', CacheResult.Miss)), at(5, 'BBB', CacheResult.Hit)];
  const [found] = find(input(requests, { playback: events(5000, 7000) }), Rule.EdgeSwitch);
  assert.equal(found?.layer, Layer.Cdn);
  assert.equal(found.strength, Strength.Moderate);
  assert.match(found.headline, /^The rebuffer at 5 s coincided with a move from POP AAA to BBB on cdn\.example; the next 3 segments were cache MISS on this route/);
});

test('the audio/video timestamp answer says it is the container offset, not lip sync', () => {
  const tracks = (o: number, i: number) => [{ kind: TrackKind.Video, codec: 'avc1', packets: 50, first: i * 2, last: i * 2 + 2, duration: 2, kbps: 800 }, { kind: TrackKind.Audio, codec: 'mp4a', packets: 90, first: i * 2 + o, last: i * 2 + 2, duration: 2, kbps: 96 }];
  const { answers } = diagnose(input([0.01, 0.01, 0.4].map((o, i) => seg(i * 2000, { sequence: i + 1, tracks: tracks(o, i) }))));
  const answer = answers.find((a) => /audio and video timestamps/.test(a.question))!;
  assert.match(answer.answer, /^Container timestamp offset, not measured lip sync\. 720p: audio minus video 10 to 400 ms over 3 segments\..*went from \+10 ms to \+400 ms/);
  assert.equal(answer.evidence[0]?.requestNo, 3);
});

/** One rule that changed `requests`: each is marked as injected and logged at its own time. */
const faulted = (rule: FaultRule, requests: StreamRequest[]): Session['faults'] => {
  const active: ActiveFault = { ...rule, id: 'r1', addedAt: 0, used: requests.length };
  requests.forEach((r) => (r.injected = active.id));
  const injected: InjectedFault[] = requests.map((r) => ({ at: r.at, ruleId: active.id, what: 'test fault', url: r.url, role: rule.role, rung: '' }));
  return { rules: [active], injected };
};

test('an injected 404 on a segment: no CDN or origin verdict, an Injected note, and the stall reads as the player\'s reaction', () => {
  const missing = seg(19_000, { status: 404 });
  const faults = faulted({ target: ANY_RUNG, role: RequestRole.Segment, action: FaultAction.Status, status: 404, count: 1 }, [missing]);
  const incidents = [{ id: 'n', source: IncidentSource.Network, message: 'HTTP 404', firstAt: STARTED, lastAt: STARTED, count: 1, url: missing.url, status: 404 }];
  const result = diagnose(input([seg(0), missing], { faults, incidents, playback: events(20_000, 22_000) }, [sample(19_500, { buffer: 0.2 })]));
  assert.ok(!result.incidents.some((i) => i.rule === Rule.MediaFailed), JSON.stringify(result.incidents.map((i) => i.rule)));
  const [note] = result.incidents.filter((i) => i.rule === Rule.Injected);
  assert.equal(note?.severity, Severity.Info);
  assert.match(note.headline, /BitDog injected 1 fault: HTTP 404 on segment \(next 1\)/);
  const [stall] = result.incidents.filter((i) => i.rule === Rule.Stall);
  assert.equal(stall?.layer, Layer.Player);
  assert.match(stall.headline, /test fault, recovered within 2 s/);
  assert.ok([Layer.Cdn, Layer.Origin, Layer.Network].every((layer) => stall.clearing.some((x) => x.layer === layer && /BitDog injected this/.test(x.text))));
  assert.match(result.checked.join(' '), /1 request changed by BitDog's own fault injection/);
});

test('injected delays are never a slow-first-byte CDN verdict', () => {
  const slow = [0, 1, 2, 3, 4].map((i) => seg(i * 2000, { timing: { firstByte: 3000, download: 100, total: 3100 } }));
  const faults = faulted({ target: ANY_RUNG, role: RequestRole.Segment, action: FaultAction.Delay, delayMs: 3000, count: 5 }, slow);
  assert.deepEqual(find(input(slow, { faults }), Rule.SlowFirstByte), []);
});

test('an injected licence 503 is no DRM failure verdict', () => {
  const failed = seg(1000, { role: RequestRole.Licence, method: 'POST', status: 503, documentId: undefined });
  const faults = faulted({ target: ANY_RUNG, role: RequestRole.Licence, action: FaultAction.Status, status: 503, count: 1 }, [failed]);
  const incidents = [{ id: 'd', source: IncidentSource.Drm, message: 'licence request failed', firstAt: '2026-01-01T00:00:01.200Z', lastAt: '2026-01-01T00:00:01.200Z', count: 1 }];
  assert.deepEqual(find(input([seg(0), failed], { faults, incidents }), Rule.Licence), []);
});

test('the player giving up or its decoder failing right after an injected fault is its reaction to a test, not a delivery verdict', () => {
  const cut = seg(2000, { status: undefined, error: 'net::ERR_CONNECTION_RESET', timing: {} });
  const faults = faulted({ target: ANY_RUNG, role: RequestRole.Segment, action: FaultAction.Abort, count: 1 }, [cut]);
  const mse = { appends: 3, appendedBytes: 1000, events: [{ at: 3000, kind: MseEventKind.EndedWithError, message: "endOfStream('network')" }] };
  const [ended] = find(input([seg(0), cut], { faults, mse }), Rule.MediaFailed);
  assert.equal(ended?.severity, Severity.Warning);
  assert.equal(ended.layer, Layer.Player);
  assert.match(ended.headline, /after a fault BitDog injected on purpose$/);
  assert.ok([Layer.Cdn, Layer.Origin, Layer.Network].every((layer) => ended.clearing.some((x) => x.layer === layer && /BitDog injected this/.test(x.text))));
  const log = [{ id: 'c', source: IncidentSource.Chrome, message: 'PIPELINE_ERROR_DECODE', firstAt: '2026-01-01T00:00:03.000Z', lastAt: '2026-01-01T00:00:03.000Z', count: 1 }];
  const [decode] = find(input([seg(0), cut], { faults, incidents: log }), Rule.DecodeFailed);
  assert.equal(decode?.severity, Severity.Warning);
  // Without the fault the same evidence keeps its verdict.
  assert.equal(find(input([seg(0)], { mse }), Rule.MediaFailed)[0]?.severity, Severity.Error);
});

test('a stall is the reaction to an injected fault only when that fault is behind it', () => {
  const licence = seg(15_000, { role: RequestRole.Licence, method: 'POST', status: 503, documentId: undefined });
  const faults = faulted({ target: ANY_RUNG, role: RequestRole.Licence, action: FaultAction.Status, status: 503, count: 1 }, [licence]);
  const slow = seg(19_000, { timing: { firstByte: 2500, download: 2500, total: 5000 } });
  const [stall] = find(input([seg(0), licence, slow], { faults, playback: events(20_000, 22_000) }, [sample(19_500, { buffer: 0.2 })]), Rule.Stall);
  assert.equal(stall?.severity, Severity.Error);
  assert.doesNotMatch(stall.headline, /injected/);
  assert.match(stall.headline, /still downloading/);
});

test('verdict ids hold across captures, so a comparison matches the same verdict', () => {
  const refused = (documentId?: string) => find(input([seg(0, { role: RequestRole.Manifest, url: 'https://cdn.example/master.m3u8', status: 403, documentId })]), Rule.Refused)[0]?.id;
  assert.equal(refused('m'), refused(undefined));
});

test('a reload gap that is only a note gives no player, origin or network verdict', () => {
  const findings = [{ check: TimingCheck.SequenceGap, severity: Severity.Info, rung: '240p', measured: 'BitDog\'s own view', expected: 'none', meaning: '', at: 1000 }];
  assert.deepEqual(find(input([seg(0)], { timing: { findings, behindLive: [] } }), Rule.MediaTiming), []);
});

test('a bitrate spike in one rung is an encode finding, read from the segments, with the delivery and player cleared', () => {
  const video = (kbps: number) => [{ kind: TrackKind.Video, codec: 'avc1', packets: 50, first: 0, last: 2, duration: 2, kbps, width: 1280, height: 720, fps: 25, startsWithKeyframe: true }];
  const requests = [2000, 2100, 1900, 5000, 2000, 2050].map((kbps, i) => seg(i * 2000, { tracks: video(kbps) }));
  const [found] = find(input(requests), Rule.MediaQuality);
  assert.equal(found?.layer, Layer.Origin);
  assert.match(found.headline, /^Bitrate spike \(720p\)/);
  assert.deepEqual(found.supporting.map((e) => e.requestNo), [4]);
  assert.deepEqual(found.clearing.map((x) => x.layer), [Layer.Cdn, Layer.Player]);
});
