import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mediaFacts, parseMaster, parseMedia } from '../src/shared/hls.ts';
import { SpecStatus, specChecks, type SpecRung } from '../src/shared/spec.ts';

const MASTER = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2"', 'v360.m3u8'].join('\n');
const live = (count: number, extinf: number) =>
  mediaFacts(parseMedia(['#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXT-X-MEDIA-SEQUENCE:1', ...Array.from({ length: count }, (_, i) => `#EXTINF:${extinf},\ns${i}.ts`)].join('\n'), 'https://cdn.example/v360.m3u8'));
const status = (checks: ReturnType<typeof specChecks>, source: string) => checks.find((c) => c.source === source)?.status;

test('checks a live ladder against Apple’s authoring rules', () => {
  const master = parseMaster(MASTER, 'https://cdn.example/master.m3u8');
  const rung: SpecRung = { name: '360p', variant: master.variants[0], facts: live(4, 5), video: true, segmentBitrates: [1_200_000, 1_300_000, 1_400_000], segmentsStartWithKeyframe: true };
  const checks = specChecks(master, [rung]);
  assert.equal(status(checks, '9.1'), SpecStatus.Pass);
  assert.equal(status(checks, '9.15'), SpecStatus.Fail, 'FRAME-RATE is missing');
  assert.equal(status(checks, '9.14'), SpecStatus.Fail, 'AVERAGE-BANDWIDTH is missing');
  assert.equal(status(checks, '6.1'), SpecStatus.Fail, 'no I-frame playlist');
  assert.equal(status(checks, '7.7'), SpecStatus.Fail, '5 s segments against a 4 s target');
  assert.equal(status(checks, '8.11'), SpecStatus.Fail, 'only 4 segments live');
  assert.equal(status(checks, '8.4'), SpecStatus.Fail, 'no PROGRAM-DATE-TIME');
  assert.match(checks.find((c) => c.source === '1.29')!.detail, /1,400 kbps against 1,000 kbps/);
});

test('waits for segments before judging bitrates', () => {
  const master = parseMaster(MASTER, 'https://cdn.example/master.m3u8');
  const checks = specChecks(master, [{ name: '360p', variant: master.variants[0], facts: live(8, 4), video: true, segmentBitrates: [] }]);
  assert.equal(status(checks, '1.29'), SpecStatus.Unknown);
  assert.equal(status(checks, '7.4'), SpecStatus.Unknown);
  assert.equal(status(checks, '8.11'), SpecStatus.Pass);
  assert.equal(status(checks, '9.11'), SpecStatus.Unknown, 'no keyframe read yet');
});

test('does not call a partly played VOD rung below its declared rate', () => {
  const master = parseMaster(MASTER, 'https://cdn.example/master.m3u8');
  const vod = mediaFacts(parseMedia(['#EXTM3U', '#EXT-X-TARGETDURATION:4', ...Array.from({ length: 10 }, (_, i) => `#EXTINF:4,\ns${i}.ts`), '#EXT-X-ENDLIST'].join('\n'), 'https://cdn.example/v360.m3u8'));
  const rung = (segmentBitrates: number[]): SpecRung => ({ name: '360p', variant: master.variants[0], facts: vod, video: false, segmentBitrates });
  assert.equal(status(specChecks(master, [rung([700_000, 720_000, 710_000])]), '1.27'), SpecStatus.Pass);
  assert.equal(status(specChecks(master, [rung(Array(10).fill(700_000))]), '1.27'), SpecStatus.Fail);
  assert.equal(status(specChecks(master, [{ ...rung([]), variant: { ...master.variants[0]!, height: undefined } }]), '9.2'), SpecStatus.Fail, 'avc1 in CODECS means video');
});
