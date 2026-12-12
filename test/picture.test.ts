import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { StreamRequest } from '../src/shared/capture.ts';
import { CacheResult, InputKind, RequestRole } from '../src/shared/constants.ts';
import { Severity } from '../src/shared/issues.ts';
import { PictureCheck, pictureFindings, PictureSkip, type PictureScores } from '../src/shared/picture.ts';
import { TrackKind } from '../src/shared/tracks.ts';
import { findFfmpeg, PictureChecker, scorePicture } from '../src/server/picture.ts';
import { Recorder } from '../src/server/recorder.ts';
import { hasQualityModel, QUALITY_FRAME_BYTES, qualityFilter, rgbFrames, toChw } from '../src/server/quality.ts';

const ffmpeg = findFfmpeg();
const skip = !ffmpeg && 'FFmpeg is not installed';

/** A 4 s fragmented MP4 made in memory: `video` and `audio` are lavfi sources. Nothing is written to disk. */
function clip(video: string, audio: string): Uint8Array {
  return execFileSync(ffmpeg!, [
    '-v', 'error', '-f', 'lavfi', '-i', video, '-f', 'lavfi', '-i', audio, '-t', '4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ], { maxBuffer: 16 * 1024 * 1024 });
}
const PICTURE = 'testsrc2=s=320x180:r=25';
const TONE = 'sine=f=440:r=48000';
const MUTE = 'anullsrc=r=48000:cl=stereo';

test('a moving picture with sound has blur and blocking scores and nothing black, frozen or silent', { skip }, async () => {
  const scores = await scorePicture(ffmpeg!, clip(PICTURE, TONE), 4);
  assert.equal(scores.frames, 8);
  assert.ok(scores.blur! > 0 && scores.block! > 0);
  assert.deepEqual([scores.black, scores.frozen, scores.silent], [[], [], []]);
});

test('a black, silent segment is black and silent the whole way, and has no blur score', { skip }, async () => {
  const scores = await scorePicture(ffmpeg!, clip('color=black:s=320x180:r=25', MUTE), 4);
  assert.deepEqual(scores.black, [[0, 4]]);
  assert.equal(scores.silent.length, 1);
  // Measured to the last sample: AAC's padding makes the sound slightly longer than the 4 s asked for.
  assert.ok(scores.silent[0]![0] < 0.1 && scores.silent[0]![1] >= 4 && scores.silent[0]![1] < 4.1, JSON.stringify(scores.silent));
  assert.equal(scores.blur, undefined);
});

test('a still picture is frozen to the end of the segment', { skip }, async () => {
  const scores = await scorePicture(ffmpeg!, clip(`${PICTURE}:d=0.04,loop=loop=-1:size=1,setpts=N/25/TB`, TONE), 4);
  assert.deepEqual(scores.frozen, [[0, 4]]);
  assert.deepEqual(scores.black, []);
});

test('bytes FFmpeg cannot read are kept as the reason, not thrown', { skip }, async () => {
  const picture = await new PictureChecker().check(new Uint8Array(1000), [track(4)]);
  assert.ok('skipped' in picture && picture.skipped.startsWith('Not checked: '));
});

test('segments that arrive while two wait are not checked, and say why', { skip }, async () => {
  const checker = new PictureChecker();
  const bytes = clip(PICTURE, TONE);
  const results = await Promise.all([0, 1, 2, 3].map(() => checker.check(bytes, [track(4)], 60_000)));
  assert.deepEqual(results.map((p) => 'skipped' in p ? p.skipped : 'checked'), ['checked', 'checked', 'checked', PictureSkip.Busy]);
});

test('stopping ends running and waiting checks as not checked because the capture ended', { skip }, async () => {
  const checker = new PictureChecker();
  const bytes = clip(PICTURE, TONE);
  const pending = [checker.check(bytes, [track(4)]), checker.check(bytes, [track(4)])];
  checker.stop();
  const results = await Promise.all([...pending, checker.check(bytes, [track(4)])]);
  assert.deepEqual(results, Array(3).fill({ skipped: PictureSkip.Ended }));
});

test('rows wait in order behind a segment FFmpeg is checking, and are all kept when the capture ends', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bitdog-picture-'));
  try {
    const recorder = new Recorder(dataDir, 'https://example.test/live.m3u8', InputKind.Manifest, [], { onChange: () => {}, onCapture: () => {} });
    const row = (role: RequestRole, url: string) => ({ at: 0, role, method: 'GET', url, timing: {}, cdn: { cache: CacheResult.Unknown }, requestHeaders: {}, responseHeaders: {} });
    recorder.addRequest(row(RequestRole.Segment, 'https://example.test/1.m4s'), new Promise(() => {}));
    recorder.addRequest(row(RequestRole.Playlist, 'https://example.test/live.m3u8'));
    assert.equal(recorder.rows.requests.length, 0);
    recorder.end();
    assert.deepEqual(recorder.rows.requests.map((r) => [r.no, r.role, r.picture]), [[1, RequestRole.Segment, { skipped: PictureSkip.Ended }], [2, RequestRole.Playlist, undefined]]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('raw RGB frames become the model’s planar input in [-1, 1], frame by frame', () => {
  const plane = QUALITY_FRAME_BYTES / 3;
  const raw = new Uint8Array(QUALITY_FRAME_BYTES * 2);
  raw.set([0, 255, 51], 0);
  raw.set([255, 0, 102], QUALITY_FRAME_BYTES + 3);
  const out = new Float32Array(QUALITY_FRAME_BYTES);
  toChw(raw, 0, out);
  assert.deepEqual([out[0], out[plane], out[2 * plane]!.toFixed(3)], [-1, 1, (51 / 127.5 - 1).toFixed(3)]);
  toChw(raw, QUALITY_FRAME_BYTES, out);
  assert.deepEqual([out[1], out[plane + 1], out[2 * plane + 1]!.toFixed(3)], [1, -1, (102 / 127.5 - 1).toFixed(3)]);
});

test('a portrait picture is turned before it is scaled to the model’s 1080p', () => {
  assert.match(qualityFilter(true), /^transpose=2,fps=1:.*scale=w=1920:h=1080/);
  assert.doesNotMatch(qualityFilter(false), /transpose/);
});

const modelSkip = skip || (!hasQualityModel() && 'The quality model is not downloaded');
test('the quality model scores a clean picture above the same picture starved of bitrate', { skip: modelSkip }, async () => {
  const encode = (kbps: string) => execFileSync(ffmpeg!, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=25', '-t', '2', '-c:v', 'libx264', '-b:v', kbps, '-pix_fmt', 'yuv420p', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1',
  ], { maxBuffer: 16 * 1024 * 1024 });
  const tracks = [{ ...track(2), width: 1280, height: 720 }];
  const [clean, starved] = await Promise.all([encode('4000k'), encode('60k')].map((bytes) => new PictureChecker().check(bytes, tracks)));
  const quality = [clean, starved].map((p) => ('quality' in p! ? p.quality : undefined));
  assert.ok(quality.every((q) => q !== undefined && q > 0 && q < 6), JSON.stringify([clean, starved]));
  assert.ok(quality[0]! > quality[1]!, JSON.stringify(quality));
});

test('raw frames are cut from chunks of any size into one reused frame, and a partial frame is dropped', async () => {
  const bytes = new Uint8Array(QUALITY_FRAME_BYTES * 2 + 100).map((_, i) => i % 251);
  async function* chunks() {
    for (let i = 0; i < bytes.length; i += 999_983) yield bytes.subarray(i, i + 999_983);
  }
  const seen: Uint8Array[] = [];
  const firsts: number[] = [];
  for await (const frame of rgbFrames(chunks())) {
    seen.push(frame);
    firsts.push(frame[0]!, frame[QUALITY_FRAME_BYTES - 1]!);
  }
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1], 'one buffer, whatever the input length');
  assert.deepEqual(firsts, [0, (QUALITY_FRAME_BYTES - 1) % 251, QUALITY_FRAME_BYTES % 251, (2 * QUALITY_FRAME_BYTES - 1) % 251]);
});

test('a check that runs past its deadline gives up and says so', { skip }, async () => {
  const picture = await new PictureChecker().check(clip(PICTURE, TONE), [track(4)], 1);
  assert.deepEqual(picture, { skipped: PictureSkip.Late });
});

test('silence is measured to its end, not stretched to the end of the segment as sampled video is', { skip }, async () => {
  const scores = await scorePicture(ffmpeg!, clip(PICTURE, `${TONE},volume=enable='between(t,1,3.7)':volume=0`), 4);
  assert.equal(scores.silent.length, 1);
  assert.ok(scores.silent[0]![1] > 3.5 && scores.silent[0]![1] < 3.9, JSON.stringify(scores.silent));
});

test('a file longer than a segment is not given to the quality model, and says why', { skip: modelSkip }, async () => {
  const picture = await new PictureChecker().check(clip(PICTURE, TONE), [{ ...track(20), width: 320, height: 180 }]);
  assert.ok('frames' in picture && picture.qualitySkipped === PictureSkip.TooLong && picture.quality === undefined, JSON.stringify(picture));
});

test('a segment waiting for its check already counts as decoded, so it is not fetched again', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bitdog-picture-'));
  try {
    const recorder = new Recorder(dataDir, 'https://example.test/live.m3u8', InputKind.Manifest, [], { onChange: () => {}, onCapture: () => {} });
    recorder.addRequest({ ...segment('v', 7, scores()), no: undefined } as never, new Promise(() => {}));
    assert.equal(recorder.rows.requests.length, 0);
    assert.ok(recorder.hasDecoded('v', 7));
    recorder.end();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});


// The findings, on scores made up for each case.
let no = 0;
const track = (duration: number) => ({ kind: TrackKind.Video, codec: 'avc1', packets: 100, first: 0, last: duration, duration, kbps: 1000 });
const scores = (extra: Partial<PictureScores> = {}): PictureScores => ({ frames: 8, blur: 5, block: 10, black: [], frozen: [], silent: [], ms: 100, ...extra });
const segment = (documentId: string, sequence: number, picture: PictureScores, height = 720): StreamRequest => ({
  no: ++no, at: sequence * 4000, role: RequestRole.Segment, method: 'GET', url: `https://cdn.example/${documentId}/${sequence}.m4s`, status: 200, documentId, sequence,
  timing: {}, cdn: { cache: CacheResult.Unknown }, requestHeaders: {}, responseHeaders: {}, picture, tracks: [{ ...track(4), height, width: (height * 16) / 9 }],
});
const run = (requests: StreamRequest[]) => pictureFindings({ requests, rungOf: (id) => `${id}p` });

test('black time joins across consecutive segments and turns into an error once long', () => {
  const black = scores({ black: [[0, 4]] });
  const findings = run([segment('720', 1, scores({ black: [[3, 4]] })), segment('720', 2, black), segment('720', 3, black), segment('720', 4, black), segment('720', 5, scores())]);
  assert.deepEqual(findings.map((f) => [f.check, f.severity, f.measured]), [[PictureCheck.Black, Severity.Error, '13 s in sequence 1–4']]);
});

test('a short freeze or a gap between sequences does not join', () => {
  const frozen = scores({ frozen: [[2.5, 4]] });
  assert.deepEqual(run([segment('720', 1, frozen), segment('720', 3, frozen)]), []);
});

test('a higher rung no sharper than the one below it is information from two shared sequences and a warning from three', () => {
  const pair = (sequence: number, high: number, low: number) => [segment('1080', sequence, scores({ blur: high }), 1080), segment('720', sequence, scores({ blur: low }))];
  const two = run([...pair(1, 5.3, 5.3), ...pair(2, 5.2, 5.4)]);
  assert.deepEqual(two.map((f) => [f.check, f.severity, f.rung]), [[PictureCheck.NotSharper, Severity.Info, '1080p']]);
  assert.match(two[0]!.measured, /over 2 shared sequences \(fewer than 3, so information only\)$/);
  assert.match(two[0]!.meaning, /only compares them with the same rung or with other rungs/);
  assert.deepEqual(run([...pair(1, 5.3, 5.3), ...pair(2, 5.2, 5.4), ...pair(3, 5.3, 5.3)]).map((f) => f.severity), [Severity.Warning]);
});

test('two rungs of one height are each compared with the nearest lower height', () => {
  const findings = run([segment('720a', 1, scores({ blur: 5 }), 720), segment('720b', 1, scores({ blur: 5 }), 720), segment('540', 1, scores({ blur: 5 }), 540)]);
  assert.deepEqual(findings.map((f) => [f.rung, f.measured.split(',')[0]]), [['720ap', 'blur 1× 540p’s'], ['720bp', 'blur 1× 540p’s']]);
});

test('a sharper higher rung is fine', () => {
  assert.deepEqual(run([segment('1080', 1, scores({ blur: 4.6 }), 1080), segment('720', 1, scores({ blur: 5.3 }))]), []);
});

test('blocking far above the rung’s own median is noted, as information only', () => {
  const findings = run([1, 2, 3, 4, 5].map((s) => segment('720', s, scores({ block: s === 4 ? 40 : 10 }))));
  assert.deepEqual(findings.map((f) => [f.check, f.severity]), [[PictureCheck.BlockRise, Severity.Info]]);
  assert.match(findings[0]!.measured, /^1 of 5 segments .* worst 40 in sequence 4$/);
});

test('a higher rung the quality model scores less than 0.1 over the one below is flagged, and says it is a trend', () => {
  const findings = run([1, 2, 3].flatMap((s) => [segment('1080', s, scores({ blur: 4, quality: 3.11 }), 1080), segment('720', s, scores({ blur: 5, quality: 3.04 }))]));
  assert.deepEqual(findings.map((f) => [f.check, f.severity, f.measured]), [[PictureCheck.QualityNotBetter, Severity.Warning, 'quality 0.07 points over 720p’s, median over 3 shared sequences']]);
  assert.match(findings[0]!.meaning, /never as an absolute rating/);
});

test('a higher rung that leads the one below by 0.1 or more in quality is fine', () => {
  assert.deepEqual(run([segment('1080', 1, scores({ blur: 4, quality: 3.21 }), 1080), segment('720', 1, scores({ blur: 5, quality: 3.04 }))]), []);
});

test('black spans join across segments only where they touch', () => {
  const apart = run([segment('720', 1, scores({ black: [[0, 1.5]] })), segment('720', 2, scores({ black: [[0, 1.5]] }))]);
  assert.deepEqual(apart, []);
  const touching = run([segment('720', 1, scores({ black: [[3, 4]] })), segment('720', 2, scores({ black: [[0, 1]] }))]);
  assert.deepEqual(touching.map((f) => f.measured), ['2 s in sequence 1–2']);
});

test('a quality score well under the rung’s own median is noted, as information only', () => {
  const findings = run([1, 2, 3, 4, 5].map((s) => segment('720', s, scores({ quality: s === 2 ? 2.5 : 3.2 }))));
  assert.deepEqual(findings.map((f) => [f.check, f.severity]), [[PictureCheck.QualityDrop, Severity.Info]]);
  assert.match(findings[0]!.measured, /^1 of 5 segments past 0.3 under the rung’s median quality \(3.2\); worst 2.5 in sequence 2$/);
});
