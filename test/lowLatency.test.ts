import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StreamRequest } from '../src/shared/capture.ts';
import { RequestRole } from '../src/shared/constants.ts';
import { mediaFacts, parseMedia } from '../src/shared/hls.ts';
import { findIssues, Severity, timestampMapOf } from '../src/shared/issues.ts';
import { lowLatencyReport } from '../src/shared/lowLatency.ts';
import { SpecStatus } from '../src/shared/spec.ts';

const BASE = 'https://cdn.example/ll/v.m3u8';
const LL = (control: string, part2 = 0.5) => [
  '#EXTM3U', '#EXT-X-TARGETDURATION:2', '#EXT-X-VERSION:9', `#EXT-X-SERVER-CONTROL:${control}`, '#EXT-X-PART-INF:PART-TARGET=0.5', '#EXT-X-MEDIA-SEQUENCE:10',
  '#EXT-X-PART:DURATION=0.5,URI="p10.0.mp4",INDEPENDENT=YES', '#EXT-X-PART:DURATION=0.5,URI="p10.1.mp4"', '#EXT-X-PART:DURATION=0.5,URI="p10.2.mp4"', '#EXT-X-PART:DURATION=0.5,URI="p10.3.mp4"',
  '#EXTINF:2.0,', 's10.mp4',
  '#EXT-X-PART:DURATION=0.5,URI="p11.0.mp4",INDEPENDENT=YES', `#EXT-X-PART:DURATION=${part2},URI="p11.1.mp4"`,
  '#EXT-X-PRELOAD-HINT:TYPE=PART,URI="p11.2.mp4"', '#EXT-X-RENDITION-REPORT:URI="../a/a.m3u8",LAST-MSN=11,LAST-PART=1',
].join('\n');

const request = (no: number, at: number, role: StreamRequest['role'], url: string, extra: Partial<StreamRequest> = {}): StreamRequest => ({
  no, at, role, url, method: 'GET', status: 200, documentId: 'd', timing: { firstByte: 300, download: 5, total: 310 }, cdn: { cache: 'unknown' }, requestHeaders: {}, responseHeaders: {}, ...extra,
});

test('reads the low-latency facts of a playlist', () => {
  const facts = mediaFacts(parseMedia(LL('CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=1.5,CAN-SKIP-UNTIL=12'), BASE));
  assert.deepEqual(facts.lowLatency, {
    partTarget: 0.5, canBlockReload: true, holdBack: undefined, partHoldBack: 1.5, canSkipUntil: 12, partsPerSegment: 4, longestPart: 0.5,
    lastPart: { msn: 11, part: 1 }, preloadHint: 'https://cdn.example/ll/p11.2.mp4', renditionReports: [{ url: 'https://cdn.example/a/a.m3u8', lastMsn: 11, lastPart: 1 }],
  });
  assert.equal(facts.lastSequence, 10, 'the unfinished segment is not a segment yet');
  assert.equal(mediaFacts(parseMedia('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\ns.ts', BASE)).lowLatency, undefined);
});

test('checks the RFC 8216bis playlist rules', () => {
  const bad = mediaFacts(parseMedia(LL('CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=0.8,HOLD-BACK=4,CAN-SKIP-UNTIL=6', 0.7), BASE));
  const { checks } = lowLatencyReport([request(1, 0, RequestRole.Playlist, BASE, { facts: bad })]);
  const status = (rule: RegExp) => checks.find((c) => rule.test(c.rule))?.status;
  assert.equal(status(/^HOLD-BACK/), SpecStatus.Fail, '4 s is under 3 × 2 s');
  assert.equal(status(/PART-HOLD-BACK is at least 2/), SpecStatus.Fail, '0.8 s is under 2 × 0.5 s');
  assert.equal(status(/PART-HOLD-BACK is at least 3/), SpecStatus.Fail);
  assert.equal(status(/CAN-SKIP-UNTIL/), SpecStatus.Fail, '6 s is under 6 × 2 s');
  assert.equal(status(/No part is longer/), SpecStatus.Fail, '0.7 s part against 0.5 s');
  assert.equal(status(/present/), SpecStatus.Pass);
});

test('follows blocking reloads, preload hints and parts', () => {
  const facts = mediaFacts(parseMedia(LL('CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=1.5'), BASE));
  const report = lowLatencyReport([
    request(1, 0, RequestRole.Playlist, `${BASE}?_HLS_msn=11&_HLS_part=1`, { facts }),
    request(2, 100, RequestRole.Playlist, `${BASE}?_HLS_msn=11&_HLS_part=3`, { facts }),
    request(3, 400, RequestRole.Segment, 'https://cdn.example/ll/p11.2.mp4'),
    request(4, 500, RequestRole.Part, 'https://cdn.example/ll/p10.3.mp4', { timing: { firstByte: 10, download: 600, total: 610 } }),
  ]);
  assert.deepEqual(report.loads.map((l) => [l.asked, l.heldMs, l.contained]), [[{ msn: 11, part: 1 }, 300, true], [{ msn: 11, part: 3 }, 300, false]]);
  assert.deepEqual(report.hints.map((h) => [h.announcedBy.no, h.fetchedBy?.no, h.arrivedAfterMs]), [[1, 3, 400]]);
  assert.deepEqual(report.parts.map((p) => [p.request.no, p.partTarget]), [[4, 0.5]]);
  assert.equal(lowLatencyReport([request(1, 0, RequestRole.Playlist, BASE, { facts: mediaFacts(parseMedia('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\ns.ts', BASE)) })]).loads.length, 0);
});

test('a part past the last part of a finished segment waits for part 0 of the next one', () => {
  const finished = LL('CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=1.5').split('\n').slice(0, 12).concat('#EXT-X-PRELOAD-HINT:TYPE=PART,URI="p11.0.mp4"').join('\n');
  const facts = mediaFacts(parseMedia(finished, BASE));
  const contained = (part: number) => lowLatencyReport([request(1, 0, RequestRole.Playlist, `${BASE}?_HLS_msn=10&_HLS_part=${part}`, { facts })]).loads[0]!.contained;
  assert.equal(contained(3), true);
  assert.equal(contained(4), false, 'part 4 of a 4-part segment is part 0 of segment 11, not listed yet');
  assert.equal(lowLatencyReport([request(1, 0, RequestRole.Playlist, `${BASE}?_HLS_msn=10&_HLS_part=4`, { facts: mediaFacts(parseMedia(LL('CAN-BLOCK-RELOAD=YES'), BASE)) })]).loads[0]!.contained, true);
});

test('downgrades network-bound issues on requests made under BitDog’s own network limit', () => {
  const throttle = [{ at: 1000, name: 'Slow 3G', limit: { mbps: 0.4, latencyMs: 400 } }, { at: 5000, name: 'Off', limit: null }];
  const slow = (at: number) => findIssues(request(1, at, RequestRole.Segment, 'https://cdn.example/s.ts', { duration: 2, timing: { firstByte: 50, download: 2950, total: 3000 } }), undefined, throttle)[0]!;
  assert.equal(slow(500).severity, Severity.Error);
  assert.deepEqual([slow(2000).severity, slow(2000).measured], [Severity.Warning, '3.00 s while BitDog limited the network to Slow 3G']);
  assert.equal(slow(6000).severity, Severity.Error, 'the limit was lifted');
});

test('flags WebVTT segments without X-TIMESTAMP-MAP', () => {
  const head = (text: string) => Buffer.from(text).toString('base64');
  const withMap = head('WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:0');
  const without = head('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n');
  assert.deepEqual(timestampMapOf(withMap), { MPEGTS: 900000, LOCAL: 0 });
  assert.equal(timestampMapOf(without), null);
  assert.equal(timestampMapOf(head('\0\0\0\x18ftyp')), undefined);
  const segment = (h: string) => findIssues(request(1, 0, RequestRole.Segment, 'https://cdn.example/sub/s1.vtt', { head: h, tracksError: 'No audio or video was found in it' }), undefined).map((i) => i.name);
  assert.deepEqual(segment(without), ['No X-TIMESTAMP-MAP']);
  assert.deepEqual(segment(withMap), [], 'a subtitle segment is not media that failed to decode');
});
