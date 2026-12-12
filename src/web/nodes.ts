import type { SegmentTrack, StreamRequest } from '../shared/capture.ts';
import { CUSTOM_KEYS_NOTE, readCmcd } from '../shared/cmcd.ts';
import { DocumentKind } from '../shared/constants.ts';
import { documentKind, mediaFacts, parseMaster, parseMedia } from '../shared/hls.ts';
import { timestampMapOf } from '../shared/issues.ts';
import type { Picture, Span } from '../shared/picture.ts';
import { TrackKind } from '../shared/tracks.ts';
import { bitrate, bytes, ms, seconds } from './format.ts';
import type { Row } from './rows.ts';

/** One line of the decoded tree. `line` is where it stands in the raw text. */
export type Node = { id: string; label: string; value?: string; line?: number; tone?: 'error' | 'warn'; children?: Node[] };

type Field = [label: string, value: string | number | undefined, line?: number];

function group(id: string, label: string, fields: Field[], extra: Partial<Node> = {}): Node[] {
  const children = fields.filter(([, value]) => value !== undefined && value !== '').map(([name, value, line], i) => ({ id: `${id}.${i}`, label: name, value: String(value), line }));
  return children.length ? [{ id, label, children, ...extra }] : [];
}

export function requestNodes(row: Row): Node[] {
  const { request: r, issues } = row;
  const { timing: t, cdn } = r;
  return [
    ...issues.map((issue, i): Node => ({
      id: `issue${i}`, label: issue.name, value: `${issue.measured}, expected ${issue.expected}`, tone: issue.severity === 'error' ? 'error' : 'warn', children: [{ id: `issue${i}.why`, label: issue.meaning }],
    })),
    ...(r.tracks ?? []).flatMap((track, i) => trackNodes(track, i)),
    ...(r.tracksError ? [{ id: 'tracks', label: 'Media', value: r.tracksError }] : []),
    ...pictureNodes(r.picture),
    ...(r.text ? playlistNodes(r.text, r.url) : []),
    ...cmcdNodes(r),
    ...subtitleNodes(r.head),
    ...group('timing', 'Timing, measured by Chrome', [
      ['DNS lookup', ms(t.dns)], ['Connect', ms(t.connect)], ['of which TLS', ms(t.tls)], ['Wait for first byte', ms(t.firstByte)], ['Download', ms(t.download)], ['Total', ms(t.total)],
      ['Download speed', row.mbps && `${row.mbps.toFixed(1)} Mbps`], ['Against real time', row.speed && `${row.speed.toFixed(1)}×`], ['Connection', r.timing.connect === undefined ? 'reused' : 'new'],
    ]),
    ...group('server', 'Server, CDN and cache', [
      ['Server address', r.server], ['Protocol', r.protocol], ['CDN', row.cdn || 'not recognised'], ['Network', row.network], ['Location', cdn.location && `${cdn.location} (from ${cdn.locationFrom})`],
      ['Cache', cdn.cacheFrom ? `${cdn.cache} (from ${cdn.cacheFrom})` : 'not stated'], ['Age', r.responseHeaders.age && `${r.responseHeaders.age} s in cache`], ['Cache-Control', r.responseHeaders['cache-control']],
    ]),
    ...group('request', 'Request', [['Address', r.url], ['Method', r.method], ['Status', r.status ?? r.error], ['Type', r.role], ['Rung', row.rung], ['Sequence', r.sequence], ['Size', bytes(r.bytes)], ['Declared duration', r.duration && `${r.duration} s`]]),
    ...headerNodes('Response headers', r.responseHeaders), ...headerNodes('Request headers', r.requestHeaders),
  ];
}

/** WebVTT segments: the header line that ties cue times to the video's timestamps. */
function subtitleNodes(head: string | undefined): Node[] {
  const map = head ? timestampMapOf(head) : undefined;
  if (map === undefined) return [];
  return group('subtitles', 'Subtitles, read from the segment', [['X-TIMESTAMP-MAP', map ? `MPEGTS ${map.MPEGTS}, LOCAL ${map.LOCAL} s` : 'missing: cue time 0 is taken as timestamp 0']]);
}

function trackNodes(t: SegmentTrack, index: number): Node[] {
  const video = t.kind === TrackKind.Video;
  return group(`track${index}`, video ? 'Video track, read from the segment' : 'Audio track, read from the segment', [
    ['Codec', t.codec], ['Resolution', video ? `${t.width}×${t.height}` : undefined], ['Frame rate', t.fps && `${t.fps} fps`], ['Sample rate', t.sampleRate && `${t.sampleRate} Hz`], ['Channels', t.channels],
    ['Bitrate', bitrate(t.kbps * 1000)], [video ? 'Frames' : 'Audio frames', t.packets], ['Duration', `${t.duration} s`], ['First timestamp', `${t.first} s`], ['Last timestamp', `${t.last} s`],
    ['Starts with a keyframe', video ? (t.startsWithKeyframe ? 'yes' : 'no') : undefined], ['Keyframes at', t.keyframes && (t.keyframes.map((k) => `${k} s`).join(', ') || 'none')],
  ]);
}

/** FFmpeg's scores. Blur and blocking only mean something against other segments, so the text says so. */
function pictureNodes(p: Picture | undefined): Node[] {
  if (!p) return [];
  if ('skipped' in p) return [{ id: 'picture', label: 'Picture and sound', value: p.skipped }];
  const spans = (list: Span[]) => (list.length ? list.map(([start, end]) => `${start}–${end} s`).join(', ') : 'none');
  const video = p.frames > 0;
  return group('picture', 'Picture and sound, checked by FFmpeg', [
    ['Frames looked at', video ? `${p.frames}, sampled` : undefined], ['Blur', p.blur && `${p.blur} (higher is blurrier; compare with other rungs)`], ['Blocking', p.block && `${p.block} (higher is blockier; compare with other rungs)`],
    ['Quality score', p.quality === undefined ? p.qualitySkipped : `${p.quality} (UVQ 1.5, higher is better; a trend against other segments and rungs, not a rating)`],
    ['Black', video ? spans(p.black) : undefined], ['Frozen', video ? spans(p.frozen) : undefined], ['Silent', spans(p.silent)], ['FFmpeg took', ms(p.ms)],
  ], { tone: p.black.length || p.frozen.length || p.silent.length ? 'warn' : undefined });
}

function cmcdNodes(r: StreamRequest): Node[] {
  const { fields, unreadable, custom } = readCmcd(r);
  return group('cmcd', 'CMCD, sent by the player', [
    ...fields.map(({ key, label, value }): Field => [`${label} (${key})`, value]),
    ...unreadable.map(([name, value]): Field => [`${name}, not decoded`, value]),
    ...(custom ? [[`${custom} more`, CUSTOM_KEYS_NOTE] as Field] : []),
  ]);
}

function headerNodes(label: string, headers: StreamRequest['responseHeaders']): Node[] {
  return group(label, label, Object.entries(headers));
}

/** A manifest or playlist, decoded line by line. */
export function playlistNodes(text: string, url: string): Node[] {
  const kind = documentKind(text);
  if (kind === DocumentKind.HlsMaster) {
    const master = parseMaster(text, url);
    if (master.error) return [{ id: 'error', label: 'Could not be parsed', value: master.error, tone: 'error' }];
    return [
      { id: 'ladder', label: 'Ladder', value: `${master.variants.length} rungs`, children: master.variants.map((v, i) => ({
        id: `v${i}`, label: v.height ? `${v.width}×${v.height}` : 'No resolution', line: v.line,
        value: [v.fps && `${v.fps} fps`, `${bitrate(v.bandwidth)} peak`, v.averageBandwidth && `${bitrate(v.averageBandwidth)} average`, v.codecs, v.audioGroup && `audio group ${v.audioGroup}`].filter(Boolean).join(', '),
      })) },
      ...group('tracks', 'Audio, subtitles and captions', master.renditions.map((r): Field => [`${r.type.toLowerCase()} ${r.groupId}`, [r.name, r.language, r.channels && `${r.channels} ch`, r.isDefault && 'default', !r.url && 'inside the video'].filter(Boolean).join(', '), r.line])),
      ...group('keys', 'Encryption', master.keys.map((k): Field => [k.method, k.keyFormat, k.line])),
    ];
  }
  if (kind !== DocumentKind.HlsMedia) return [];
  const media = parseMedia(text, url);
  if (media.error) return [{ id: 'error', label: 'Could not be parsed', value: media.error, tone: 'error' }];
  const last = media.segments.at(-1);
  return [
    ...group('playlist', 'Playlist', [
      ['Live or on-demand', mediaFacts(media).playback, media.endList?.line ?? media.playlistType?.line], ['Segment format', media.format?.value, media.format?.line],
      ['Target duration', media.targetDuration && `${media.targetDuration.value} s`, media.targetDuration?.line] as Field, ['Segments listed', media.segments.length + media.skippedSegments, media.firstSegmentLine],
      ['Window', seconds(media.windowSeconds)], ['First sequence', media.segments[0]?.sequence, media.mediaSequence?.line], ['Last sequence', last?.sequence],
      ['Program date time', media.programDateTime?.value ?? 'not present', media.programDateTime?.line], ['Discontinuities', media.discontinuities.length, media.discontinuities[0]],
    ]),
    ...group('keys', 'Encryption', media.keys.map((k): Field => [k.method, k.keyFormat, k.line])),
  ];
}
