import HLS from 'hls-parser';
import { DocumentKind, SegmentFormat } from './constants.ts';

// BitDog is given broken playlists on purpose, so the parser reads what it can instead of refusing.
HLS.setOptions({ strictMode: false, silent: true });

/** A value and the 1-based line of the raw text it came from. */
export type Sourced<T> = { value: T; line: number };

export type Variant = {
  line: number;
  url: string;
  bandwidth?: number;
  averageBandwidth?: number;
  width?: number;
  height?: number;
  fps?: number;
  codecs?: string;
  audioGroup?: string;
};

export type Rendition = {
  line: number;
  type: string;
  groupId: string;
  name: string;
  language?: string;
  channels?: string;
  isDefault: boolean;
  /** Absent when the media is inside the video segments. */
  url?: string;
};

export type EncryptionKey = { line: number; method: string; keyFormat: string };

/** `error` says why the text could not be parsed; everything else is then empty. */
/** `iFramePlaylists`: how many EXT-X-I-FRAME-STREAM-INF tags it lists. */
export type MasterPlaylist = { variants: Variant[]; renditions: Rendition[]; keys: EncryptionKey[]; iFramePlaylists: number; independentSegments: boolean; error?: string };

export type ByteRange = { offset: number; length: number };
/** `parts` are the low-latency pieces of a segment, each fetched on its own. */
export type Segment = { url: string; sequence: number; duration: number; programDateTime?: Date; discontinuity: boolean; range?: ByteRange; parts: string[] };

export type MediaPlaylist = {
  format: Sourced<SegmentFormat> | null;
  /** The init segment, for fMP4. */
  initUrl: string | null;
  initRange?: ByteRange;
  targetDuration: Sourced<number> | null;
  mediaSequence: Sourced<number> | null;
  playlistType: Sourced<string> | null;
  endList: Sourced<true> | null;
  programDateTime: Sourced<string> | null;
  /** Lines with EXT-X-DISCONTINUITY. */
  discontinuities: number[];
  keys: EncryptionKey[];
  /** Addresses of plain key files; DRM systems use other schemes. */
  keyUrls: string[];
  segments: Segment[];
  /** Low latency: the segment still being made, with the parts listed so far and the hinted next part. */
  unfinished: { sequence: number; parts: string[] } | null;
  firstSegmentLine?: number;
  /** Segments a low-latency delta update left out of this text (EXT-X-SKIP). */
  skippedSegments: number;
  independentSegments: boolean;
  /** Seconds of media listed. */
  windowSeconds: number;
  /** Null unless the playlist has EXT-X-PART-INF or EXT-X-SERVER-CONTROL. */
  lowLatency: LowLatency | null;
  error?: string;
};

/** Low-latency HLS (RFC 8216bis): the playlist's promises, and the newest part it lists. Seconds. */
export type LowLatency = {
  partTarget?: number;
  canBlockReload: boolean;
  holdBack?: number;
  partHoldBack?: number;
  canSkipUntil?: number;
  /** Parts in the last finished segment that has any. */
  partsPerSegment?: number;
  longestPart?: number;
  /** The newest part: its parent segment's sequence and its index in that segment. */
  lastPart?: { msn: number; part: number };
  /** EXT-X-PRELOAD-HINT TYPE=PART: the part the server will send next. */
  preloadHint?: string;
  renditionReports: { url: string; lastMsn?: number; lastPart?: number }[];
};

const NO_ENCRYPTION = 'NONE';
const DEFAULT_KEY_FORMAT = 'identity';
const PACKED_AUDIO = /\.(aac|mp3|ac3|ec3)$/i;
const MPEG_TS = /\.ts$/i;
const WEBVTT = /\.(vtt|webvtt)$/i;

export function documentKind(text: string): DocumentKind | null {
  const start = text.trimStart();
  if (start.startsWith('#EXTM3U')) {
    return /^#EXT-X-(STREAM-INF|MEDIA|I-FRAME-STREAM-INF):/m.test(start) ? DocumentKind.HlsMaster
      : /^#(EXTINF|EXT-X-TARGETDURATION):/m.test(start) ? DocumentKind.HlsMedia : null;
  }
  return /^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<MPD[\s>]/.test(start) ? DocumentKind.Dash : null;
}

/** One playlist keeps one identity across reloads: low-latency players add `_HLS_…` parameters to every request. */
export function documentKey(url: string): string {
  // Cut from the text as it stands: URLSearchParams would re-encode the rest and change signed tokens.
  const { origin, pathname, search } = new URL(url);
  const query = search.slice(1).split('&').filter((pair) => pair && !pair.startsWith('_HLS_')).join('&');
  return origin + pathname + (query && `?${query}`);
}

export function parseMaster(text: string, baseUrl: string): MasterPlaylist {
  const playlist = parse(text);
  const tags = findTags(text);
  const keys = readKeys(tags('EXT-X-SESSION-KEY'));
  if (playlist instanceof Error || !playlist.isMasterPlaylist) return { variants: [], renditions: [], keys, iFramePlaylists: 0, independentSegments: false, error: errorOf(playlist) };
  const { variants } = playlist as HLS.types.MasterPlaylist;
  const variantTags = tags('EXT-X-STREAM-INF');
  const mediaTags = tags('EXT-X-MEDIA');
  // The parser hangs each track on every variant that uses it; here each is listed once.
  const renditions = new Map(variants.flatMap((v) => [...v.audio, ...v.video, ...v.subtitles, ...v.closedCaptions]).map((r) => [`${r.type} ${r.groupId} ${r.name}`, r]));
  return {
    keys, iFramePlaylists: tags('EXT-X-I-FRAME-STREAM-INF').length, independentSegments: tags('EXT-X-INDEPENDENT-SEGMENTS').length > 0,
    variants: variants.filter((v) => !v.isIFrameOnly).map((v, index) => ({
      line: variantTags[index]?.line ?? 1, url: resolveUrl(v.uri, baseUrl), bandwidth: v.bandwidth, averageBandwidth: v.averageBandwidth,
      width: v.resolution?.width, height: v.resolution?.height, fps: v.frameRate, codecs: v.codecs, audioGroup: v.audio[0]?.groupId,
    })),
    renditions: [...renditions.values()].map((r) => ({
      line: mediaTags.find((t) => attribute(t.value, 'GROUP-ID') === r.groupId && attribute(t.value, 'NAME') === r.name)?.line ?? 1,
      type: r.type, groupId: r.groupId, name: r.name, language: r.language, channels: r.channels, isDefault: Boolean(r.isDefault),
      url: r.uri ? resolveUrl(r.uri, baseUrl) : undefined,
    })),
  };
}

export function parseMedia(text: string, baseUrl: string): MediaPlaylist {
  const playlist = parse(text);
  const tags = findTags(text);
  const sourced = <T>(tag: string, value: T | undefined): Sourced<T> | null => {
    const line = tags(tag)[0]?.line;
    return line === undefined || value === undefined ? null : { value, line };
  };
  const media = playlist instanceof Error || playlist.isMasterPlaylist ? undefined : (playlist as HLS.types.MediaPlaylist);
  // A low-latency playlist ends with parts of a segment not finished yet: they are not a segment of their own.
  const finished = (media?.segments ?? []).filter((s) => s.uri);
  const segments = finished.map((s): Segment => ({
    url: resolveUrl(s.uri, baseUrl), sequence: s.mediaSequenceNumber, duration: s.duration, programDateTime: s.programDateTime, discontinuity: Boolean(s.discontinuity),
    range: s.byterange ?? undefined, parts: (s.parts ?? []).map((part) => resolveUrl(part.uri, baseUrl)),
  }));
  const open = media?.segments.findLast((s) => !s.uri && s.parts?.length);
  const map = media?.segments.find((s) => s.map)?.map;
  const initUri = map?.uri;
  const initUrl = initUri ? resolveUrl(initUri, baseUrl) : null;
  const firstSegmentLine = segments.length ? tags('EXTINF')[0]?.line : undefined;
  const formatLine = initUrl ? tags('EXT-X-MAP')[0]?.line : firstSegmentLine;
  return {
    format: formatLine === undefined ? null : { value: formatOf(initUrl, segments[0]?.url ?? ''), line: formatLine },
    initUrl, initRange: map?.byterange ?? undefined, segments, firstSegmentLine,
    unfinished: open ? { sequence: open.mediaSequenceNumber, parts: open.parts.map((part) => resolveUrl(part.uri, baseUrl)) } : null,
    targetDuration: sourced('EXT-X-TARGETDURATION', media?.targetDuration),
    mediaSequence: sourced('EXT-X-MEDIA-SEQUENCE', media?.mediaSequenceBase),
    playlistType: sourced<string>('EXT-X-PLAYLIST-TYPE', media?.playlistType),
    endList: sourced<true>('EXT-X-ENDLIST', true),
    programDateTime: sourced('EXT-X-PROGRAM-DATE-TIME', tags('EXT-X-PROGRAM-DATE-TIME')[0]?.value),
    discontinuities: tags('EXT-X-DISCONTINUITY').map((t) => t.line),
    keys: readKeys(tags('EXT-X-KEY')),
    keyUrls: tags('EXT-X-KEY').flatMap((t) => attribute(t.value, 'URI') ?? []).map((uri) => resolveUrl(uri, baseUrl)).filter((url) => url.startsWith('http')),
    skippedSegments: media?.skip ?? 0,
    independentSegments: tags('EXT-X-INDEPENDENT-SEGMENTS').length > 0,
    windowSeconds: segments.reduce((sum, s) => sum + s.duration, 0),
    lowLatency: media ? lowLatencyOf(media, baseUrl) : null,
    error: media ? undefined : errorOf(playlist),
  };
}

function lowLatencyOf(media: HLS.types.MediaPlaylist, baseUrl: string): LowLatency | null {
  const { partTargetDuration: partTarget, lowLatencyCompatibility: control, renditionReports } = media;
  if (partTarget === undefined && !control) return null;
  // The last segment may be unfinished: only its parts are listed so far, then the hint for the next one.
  const parts = media.segments.flatMap((s) => s.parts.filter((p) => !p.hint).map((p, index) => ({ ...p, msn: s.mediaSequenceNumber, index })));
  const last = parts.at(-1);
  const hint = media.segments.at(-1)?.parts.find((p) => p.hint);
  const durations = parts.flatMap((p) => p.duration ?? []);
  return {
    partTarget, canBlockReload: Boolean(control?.canBlockReload), holdBack: control?.holdBack, partHoldBack: control?.partHoldBack, canSkipUntil: control?.canSkipUntil,
    partsPerSegment: media.segments.findLast((s) => s.uri && s.parts.length)?.parts.length, longestPart: durations.length ? Math.max(...durations) : undefined,
    lastPart: last && { msn: last.msn, part: last.index }, preloadHint: hint && resolveUrl(hint.uri, baseUrl),
    renditionReports: renditionReports.map((r) => ({ url: resolveUrl(r.uri, baseUrl), lastMsn: r.lastMSN, lastPart: r.lastPart })),
  };
}

/** A key format other than the plain default means a DRM system; plain AES-128 is encryption without DRM. */
/** What the dashboard needs to know about a media playlist, without its text. */
export type MediaFacts = {
  playback: 'Live' | 'Live event' | 'On-demand';
  format?: SegmentFormat;
  targetDuration?: number;
  segments: number;
  windowSeconds: number;
  firstSequence?: number;
  lastSequence?: number;
  programDateTime: boolean;
  discontinuities: number;
  /** Seconds: the longest EXTINF listed. */
  longestSegment?: number;
  independentSegments: boolean;
  keys: Pick<EncryptionKey, 'method' | 'keyFormat'>[];
  lowLatency?: LowLatency;
  error?: string;
};

export function mediaFacts(media: MediaPlaylist): MediaFacts {
  return {
    playback: media.endList || media.playlistType?.value === 'VOD' ? 'On-demand' : media.playlistType?.value === 'EVENT' ? 'Live event' : 'Live',
    format: media.format?.value, targetDuration: media.targetDuration?.value, segments: media.segments.length + media.skippedSegments, windowSeconds: media.windowSeconds,
    firstSequence: media.segments[0]?.sequence, lastSequence: media.segments.at(-1)?.sequence, programDateTime: media.programDateTime !== null,
    discontinuities: media.discontinuities.length, longestSegment: media.segments.length ? Math.max(...media.segments.map((s) => s.duration)) : undefined,
    independentSegments: media.independentSegments, keys: media.keys.map(({ method, keyFormat }) => ({ method, keyFormat })),
    lowLatency: media.lowLatency ?? undefined, error: media.error,
  };
}

export function isDrmKey(key: Pick<EncryptionKey, 'keyFormat'>): boolean {
  return key.keyFormat !== DEFAULT_KEY_FORMAT;
}

/** One file can hold several segments: the byte range tells them apart. `range` is a header value or a playlist range. */
export function rangeKey(url: string, range?: ByteRange | string): string {
  if (!range) return url;
  return typeof range === 'string' ? `${url}#${range.replace(/\s/g, '')}` : `${url}#bytes=${range.offset}-${range.offset + range.length - 1}`;
}

function parse(text: string) {
  try {
    return HLS.parse(text.trimStart());
  } catch (err) {
    return err as Error;
  }
}

function errorOf(result: unknown): string {
  return result instanceof Error ? result.message : 'It is not the kind of playlist it looked like';
}

/** HLS requires EXT-X-MAP for fMP4 and allows it for MPEG-TS; without one a segment is MPEG-TS unless its name says otherwise. */
function formatOf(initUrl: string | null, segmentUrl: string): SegmentFormat {
  if (initUrl) return MPEG_TS.test(pathOf(initUrl)) ? SegmentFormat.Ts : SegmentFormat.Fmp4;
  if (PACKED_AUDIO.test(pathOf(segmentUrl))) return SegmentFormat.PackedAudio;
  return WEBVTT.test(pathOf(segmentUrl)) ? SegmentFormat.WebVtt : SegmentFormat.Ts;
}

type Tag = { line: number; value: string };

/** Where each tag stands in the raw text. hls-parser does not report lines, and it keeps only the last of several DRM keys. */
function findTags(text: string): (name: string) => Tag[] {
  const found = Map.groupBy(text.split(/\r\n|\n|\r/).flatMap((raw, index) => {
    const match = /^\s*#(EXT[A-Z0-9-]*)(?::(.*))?$/.exec(raw);
    return match ? [{ name: match[1]!, line: index + 1, value: (match[2] ?? '').trim() }] : [];
  }), (tag) => tag.name);
  return (name) => found.get(name) ?? [];
}

function readKeys(tags: Tag[]): EncryptionKey[] {
  return tags.map(({ line, value }) => ({ line, method: attribute(value, 'METHOD') ?? NO_ENCRYPTION, keyFormat: attribute(value, 'KEYFORMAT') ?? DEFAULT_KEY_FORMAT }))
    .filter((key) => key.method !== NO_ENCRYPTION);
}

export function attribute(list: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|,)\\s*${name}=(?:"([^"]*)"|([^,]*))`).exec(list);
  return match?.[1] ?? match?.[2];
}

function pathOf(url: string): string {
  return url.split(/[?#]/)[0] ?? '';
}

function resolveUrl(uri: string, baseUrl: string): string {
  return URL.canParse(uri, baseUrl) ? new URL(uri, baseUrl).href : uri;
}
