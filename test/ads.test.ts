import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdFlag, adBreaks, adSegments, CueTag, decodeScte35, Direction, mergeLoads } from '../src/shared/ads.ts';

/** SCTE 35 sample 14.2: a splice_insert going out of network for 60.3 s, event id 0x4800008F. */
const INSERT_B64 = '/DAvAAAAAAAA///wFAVIAACPf+/+c2nALv4AUsz1AAAAAAAKAAhDVUVJAAABNWLbowo=';
const INSERT_HEX = '0xFC302F000000000000FFFFF014054800008F7FEFFE7369C02EFE0052CCF500000000000A0008435545490000013562DBA30A';
/** The scte35-js README sample: a time_signal with a segmentation descriptor of type 0x37. */
const SIGNAL_B64 = '/DBGAAET8J+pAP/wBQb+AAAAAAAwAi5DVUVJQAErgX+/CR9TSUdOQUw6OGlTdzllUWlGVndBQUFBQUFBQUJCQT09NwMDaJ6RZQ==';

const playlist = (first: number, body: string[]) => ['#EXTM3U', '#EXT-X-TARGETDURATION:6', `#EXT-X-MEDIA-SEQUENCE:${first}`, '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00.000Z', ...body].join('\n');
const seg = (name: string) => ['#EXTINF:6,', name];

test('decodes SCTE-35 from base64, hex and bytes alike', () => {
  const b64 = decodeScte35(INSERT_B64);
  assert.equal(b64.command, 'splice_insert');
  assert.equal(b64.eventId, 0x4800008f);
  assert.equal(b64.outOfNetwork, true);
  assert.equal(b64.direction, Direction.Out);
  assert.equal(b64.breakDuration?.toFixed(1), '60.3');
  assert.deepEqual(decodeScte35(INSERT_HEX), b64);
  const signal = decodeScte35(SIGNAL_B64);
  assert.equal(signal.command, 'time_signal');
  assert.equal(signal.segmentationTypeId, 0x37);
  assert.equal(signal.direction, Direction.In);
  assert.ok(decodeScte35('not scte').error);
});

test('reads a break from CUE-OUT to CUE-IN, with DATERANGE and OATCLS payloads', () => {
  const segments = adSegments(playlist(10, [
    ...seg('a.ts'),
    `#EXT-OATCLS-SCTE35:${INSERT_B64}`,
    `#EXT-X-DATERANGE:ID="ad1",CLASS="com.example.ad",START-DATE="2026-01-01T00:00:06.000Z",PLANNED-DURATION=30,SCTE35-OUT=${INSERT_HEX}`,
    '#EXT-X-CUE-OUT:30', '#EXT-X-DISCONTINUITY', ...seg('b.ts'),
    `#EXT-X-CUE-OUT-CONT:ElapsedTime=6,Duration=30,SCTE35=${INSERT_B64}`, ...seg('c.ts'),
    '#EXT-X-CUE-IN', '#EXT-X-DISCONTINUITY', ...seg('d.ts'),
  ]));
  assert.deepEqual(segments[1]!.cues.map((c) => c.tag), [CueTag.Oatcls, CueTag.Out, CueTag.DateRange]);
  assert.equal(segments[1]!.cues[2]!.scte35?.command, 'splice_insert');
  const [only, ...rest] = adBreaks([{ name: '360p', segments }]);
  assert.equal(rest.length, 0);
  assert.equal(only!.startSequence, 11);
  assert.equal(only!.startPdt, Date.parse('2026-01-01T00:00:06.000Z'));
  assert.equal(only!.planned, 30);
  assert.equal(only!.actual, 12);
  assert.equal(only!.closed, true);
  assert.deepEqual(only!.flags, [AdFlag.EarlyCueIn]);
});

test('flags a break with no return and no discontinuity, and one missing from another rung', () => {
  const open = adSegments(playlist(1, [...seg('a.ts'), '#EXT-X-CUE-OUT:DURATION=12', ...seg('b.ts'), ...seg('c.ts'), ...seg('d.ts')]));
  const plain = adSegments(playlist(1, [...seg('a.ts'), ...seg('b.ts'), ...seg('c.ts')]));
  const breaks = adBreaks([{ name: '720p', segments: open }, { name: '360p', segments: plain }]);
  assert.equal(breaks.length, 1);
  assert.equal(breaks[0]!.actual, 18);
  assert.deepEqual(breaks[0]!.flags, [AdFlag.NoDiscontinuity, AdFlag.NoCueIn, AdFlag.CrossRung]);
  assert.deepEqual(breaks[0]!.missingIn, ['360p']);
});

test('joins live reloads into one timeline, and finds no break where there are no markers', () => {
  const first = adSegments(playlist(1, [...seg('a.ts'), '#EXT-X-CUE-OUT:12', '#EXT-X-DISCONTINUITY', ...seg('b.ts')]));
  const second = adSegments(playlist(2, ['#EXT-X-DISCONTINUITY', ...seg('b.ts'), ...seg('c.ts'), '#EXT-X-CUE-IN', '#EXT-X-DISCONTINUITY', ...seg('d.ts')]));
  const merged = mergeLoads([first, second]);
  assert.deepEqual(merged.map((s) => s.sequence), [1, 2, 3, 4]);
  // The second load no longer shows the CUE-OUT before its first segment; the first load's copy keeps it.
  assert.equal(adBreaks([{ name: 'a', segments: merged }]).length, 1);
  assert.equal(adBreaks([{ name: 'a', segments: mergeLoads([first]) }])[0]!.closed, false);
  assert.deepEqual(adBreaks([{ name: 'a', segments: adSegments(playlist(1, seg('a.ts'))) }]), []);
});

test('reads every DATERANGE before a segment, not only the last one', () => {
  const out = `#EXT-X-DATERANGE:ID="ad1",START-DATE="2026-01-01T00:00:06.000Z",PLANNED-DURATION=12,SCTE35-OUT=${INSERT_HEX}`;
  const other = '#EXT-X-DATERANGE:ID="meta",CLASS="com.example",START-DATE="2026-01-01T00:00:06.000Z"';
  const segments = adSegments(playlist(1, [...seg('a.ts'), out, other, '#EXT-X-DISCONTINUITY', ...seg('b.ts'), ...seg('c.ts')]));
  assert.deepEqual(segments[1]!.cues.map((c) => c.direction), [Direction.Out, undefined]);
  assert.equal(adBreaks([{ name: 'a', segments }]).length, 1);
  // Back to back: one break ends and the next begins before the same segment.
  const back = `#EXT-X-DATERANGE:ID="ad1-in",START-DATE="2026-01-01T00:00:18.000Z",SCTE35-IN=${INSERT_HEX}`;
  const twice = adSegments(playlist(1, [...seg('a.ts'), out, '#EXT-X-DISCONTINUITY', ...seg('b.ts'), ...seg('c.ts'), back, out.replace('ad1', 'ad2'), '#EXT-X-DISCONTINUITY', ...seg('d.ts')]));
  assert.deepEqual(adBreaks([{ name: 'a', segments: twice }]).map((b) => [b.startSequence, b.closed]), [[2, true], [4, false]]);
});

test('a bare CUE-OUT has no planned duration, and CUE-OUT-CONT gives one in either form', () => {
  const bare = adBreaks([{ name: 'a', segments: adSegments(playlist(1, [...seg('a.ts'), '#EXT-X-CUE-OUT', '#EXT-X-DISCONTINUITY', ...seg('b.ts'), ...seg('c.ts')])) }]);
  assert.equal(bare[0]!.planned, undefined);
  assert.ok(!bare[0]!.flags.includes(AdFlag.NoCueIn));
  const planned = (cont: string) => adBreaks([{ name: 'a', segments: adSegments(playlist(1, [cont, ...seg('a.ts')])) }])[0]!.planned;
  assert.equal(planned('#EXT-X-CUE-OUT-CONT:6/30'), 30);
  assert.equal(planned('#EXT-X-CUE-OUT-CONT:ElapsedTime=6,Duration=30'), 30);
});
