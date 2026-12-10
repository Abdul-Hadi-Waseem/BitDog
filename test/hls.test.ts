import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DocumentKind, SegmentFormat } from '../src/shared/constants.ts';
import { documentKey, documentKind, isDrmKey, parseMaster, parseMedia } from '../src/shared/hls.ts';

const BASE = 'https://cdn.example/live/master.m3u8?token=1';

test('tells master, media, DASH and other text apart', () => {
  assert.equal(documentKind('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\na.m3u8'), DocumentKind.HlsMaster);
  assert.equal(documentKind('﻿#EXTM3U\r\n#EXT-X-TARGETDURATION:4\r\n'), DocumentKind.HlsMedia);
  assert.equal(documentKind('<?xml version="1.0"?>\n<!-- made by x -->\n<MPD type="static">'), DocumentKind.Dash);
  assert.equal(documentKind('#EXTM3U\n# just a music list\nsong.mp3'), null);
  assert.equal(documentKind('<html>#EXTM3U</html>'), null);
});

test('reads the ladder and audio groups with their raw lines', () => {
  const master = parseMaster([
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English, main",LANGUAGE="en",DEFAULT=YES,CHANNELS="2",URI="a/en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,AVERAGE-BANDWIDTH=4000000,RESOLUTION=1920x1080,FRAME-RATE=50.000,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"',
    '# a comment between the tag and its address',
    'v/1080.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=64000',
    'https://other.example/audio-only.m3u8',
  ].join('\r\n'), BASE);
  assert.deepEqual(master.variants[0], {
    line: 3, url: 'https://cdn.example/live/v/1080.m3u8', bandwidth: 5_000_000, averageBandwidth: 4_000_000,
    width: 1920, height: 1080, fps: 50, codecs: 'avc1.640028,mp4a.40.2', audioGroup: 'aud',
  });
  assert.equal(master.variants[1]?.width, undefined);
  assert.equal(master.variants[1]?.url, 'https://other.example/audio-only.m3u8');
  assert.deepEqual(master.renditions[0], {
    line: 2, type: 'AUDIO', groupId: 'aud', name: 'English, main', language: 'en', channels: '2', isDefault: true, url: 'https://cdn.example/live/a/en.m3u8',
  });
});

test('reads a live fMP4 playlist', () => {
  const media = parseMedia([
    '#EXTM3U', '#EXT-X-TARGETDURATION:4', '#EXT-X-MEDIA-SEQUENCE:100', '#EXT-X-MAP:URI="init.mp4"',
    '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T00:00:00.000Z', '#EXTINF:4.000,', 's100.m4s',
    '#EXT-X-DISCONTINUITY', '#EXTINF:3.5,title', 's101.m4s',
  ].join('\n'), BASE);
  assert.deepEqual(media.format, { value: SegmentFormat.Fmp4, line: 4 });
  assert.deepEqual(media.targetDuration, { value: 4, line: 2 });
  assert.equal(media.windowSeconds, 7.5);
  assert.equal(media.endList, null);
  assert.equal(media.programDateTime?.line, 5);
  assert.deepEqual(media.discontinuities, [8]);
  assert.deepEqual(media.segments.map((s) => [s.sequence, s.discontinuity]), [[100, false], [101, true]]);
});

test('names the format without EXT-X-MAP', () => {
  const format = (name: string) => parseMedia(`#EXTM3U\n#EXTINF:4,\n${name}`, BASE).format?.value;
  assert.equal(format('a.ts'), SegmentFormat.Ts);
  assert.equal(format('odd-name?x=.vtt'), SegmentFormat.Ts);
  assert.equal(format('a.aac?x=1'), SegmentFormat.PackedAudio);
  assert.equal(format('a.vtt'), SegmentFormat.WebVtt);
});

test('tells DRM from plain encryption', () => {
  const keys = parseMedia([
    '#EXTM3U', '#EXT-X-KEY:METHOD=NONE', '#EXT-X-KEY:METHOD=AES-128,URI="k"', '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://1",KEYFORMAT="com.apple.streamingkeydelivery"',
  ].join('\n'), BASE).keys;
  assert.deepEqual(keys.map(isDrmKey), [false, true]);
});

test('one playlist keeps one identity across low-latency reloads', () => {
  assert.equal(documentKey('https://a.example/p.m3u8?t=1&_HLS_msn=5&_HLS_part=2'), documentKey('https://a.example/p.m3u8?t=1'));
  assert.equal(documentKey('https://a.example/p.m3u8?hdnts=exp=1~acl=/*~hmac=ab&_HLS_msn=5'), 'https://a.example/p.m3u8?hdnts=exp=1~acl=/*~hmac=ab');
  assert.notEqual(documentKey('https://a.example/p.m3u8?rung=1'), documentKey('https://a.example/p.m3u8?rung=2'));
});
