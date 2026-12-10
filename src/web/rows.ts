import { filter, parse } from 'liqe';
import type { StreamRequest } from '../shared/capture.ts';
import { readCmcd } from '../shared/cmcd.ts';
import { deliveryName, networkLabel } from '../shared/networks.ts';
import type { Session } from '../shared/session.ts';
import type { ThrottleChange } from '../shared/constants.ts';
import { findIssues, limitAt, Severity, type Issue } from '../shared/issues.ts';
import { rungName, type Stream, type StreamPlaylist } from '../shared/streams.ts';
import { TrackKind } from '../shared/tracks.ts';

/** One line of the request list. Its field names are the words the filter understands. */
export type Row = {
  no: number; time: number; by: string; type: string; rung: string; seq?: number; status: string | number; size?: number; ttfb?: number; download?: number;
  /** Seconds of media per second of download. */
  speed?: number;
  network: string; mbps?: number; codec: string; res: string; fps?: number; kbps?: number; gop?: number; cache: string; cdn: string; protocol: string; server: string;
  audio: boolean; issue: string; file: string; host: string;
  /** The CMCD session id the player sent, `yes` for CMCD without one, `hidden` when BitDog hid its headers. */
  cmcd: string;
  request: StreamRequest; issues: Issue[];
};

/** What the filter offers as examples. */
export const FILTER_HINT = 'Filter: type:segment  status:>=400  ttfb:>500  rung:1080p50  issue:*keyframe*  cache:miss';

/** The rung or track a playlist plays, by document id. */
export function playlistsById(streams: Stream[]): Map<string, StreamPlaylist> {
  return new Map(streams.flatMap((s) => s.playlists).flatMap((p) => (p.document ? [[p.document.id, p] as const] : [])));
}

/** `extra` adds findings that need more than one request, such as the timing checks, to the request they point at. `throttle` is the session's network limits. */
/** `networks`: the session's PeeringDB entries by ASN. */
export function toRows(requests: StreamRequest[], streams: Stream[], extra: Map<number, Issue[]> = new Map(), throttle?: ThrottleChange[], networks?: Session['networks']): Row[] {
  const playlists = playlistsById(streams);
  return requests.map((r) => {
    const playlist = r.documentId ? playlists.get(r.documentId) : undefined;
    // A row is built again only when its rung, its extra findings or its network's name change.
    const key = `${playlist ? rungName(playlist) : ''}|${playlist?.variant?.bandwidth}|${extra.get(r.no)?.map((i) => i.name).join() ?? ''}|${limitAt(throttle, r.at)}|${r.cdn.asn !== undefined && Boolean(networks?.[r.cdn.asn])}`;
    const cached = built.get(r);
    if (cached?.key === key) return cached.row;
    const row = toRow(r, playlist, extra.get(r.no) ?? [], throttle, networks);
    built.set(r, { key, row });
    return row;
  });
}

const built = new WeakMap<StreamRequest, { key: string; row: Row }>();

function toRow(r: StreamRequest, playlist: StreamPlaylist | undefined, extra: Issue[], throttle: ThrottleChange[] | undefined, networks: Session['networks']): Row {
  const listed = r.cdn.asn === undefined ? undefined : networks?.[r.cdn.asn];
  const video = r.tracks?.find((t) => t.kind === TrackKind.Video);
  const issues = [...findIssues(r, playlist?.variant, throttle), ...extra];
  const { total, download } = r.timing;
  const url = new URL(r.url);
  return {
    no: r.no, time: r.at / 1000, by: r.fetchedBy === 'bitdog' ? 'BitDog' : 'player', type: r.role, rung: playlist ? rungName(playlist) : '', seq: r.sequence, status: r.status ?? (r.error === 'net::ERR_ABORTED' ? 'cancelled' : 'failed'),
    size: r.bytes, ttfb: r.timing.firstByte, download, speed: r.duration && total ? (r.duration * 1000) / total : undefined,
    mbps: r.bytes && download ? (r.bytes * 8) / download / 1000 : undefined, codec: r.tracks?.map((t) => t.codec).join(', ') ?? '',
    res: video ? `${video.width}×${video.height}` : '', fps: video?.fps, kbps: r.tracks?.length ? r.tracks.reduce((sum, t) => sum + t.kbps, 0) : undefined, gop: gopOf(video),
    cache: r.cdn.cache === 'unknown' ? '' : r.cdn.cache, cdn: [deliveryName(r, networks) ?? networkLabel(r), r.cdn.location].filter(Boolean).join(' '),
    network: [networkLabel(r), listed?.name && `PeeringDB: ${listed.name}${listed.type ? `, ${listed.type.toLowerCase()} network` : ''}`].filter(Boolean).join(' · '), protocol: r.protocol ?? '', server: r.server ?? '',
    audio: playlist?.rendition?.type === 'AUDIO', issue: issues.map((i) => i.name).join(', '), file: url.pathname.split('/').at(-1) || url.pathname, host: url.host, request: r, issues, cmcd: cmcdOf(r),
  };
}

function cmcdOf(r: StreamRequest): string {
  const { fields, unreadable } = readCmcd(r);
  return fields.find((f) => f.key === 'sid')?.value ?? (fields.length ? 'yes' : unreadable.length ? 'hidden' : '');
}

/** Seconds between keyframes inside the segment, or the whole segment when it holds one at its start. */
function gopOf(video: NonNullable<StreamRequest['tracks']>[number] | undefined): number | undefined {
  const keys = video?.keyframes;
  if (!video || !keys?.length) return undefined;
  if (keys.length > 1) return Number(((keys.at(-1)! - keys[0]!) / (keys.length - 1)).toFixed(3));
  // One keyframe, at the start: the next one opens the next segment (Spec checks 7.4 shows whether they all do).
  return video.startsWithKeyframe ? video.duration : undefined;
}

/** Throws the parser's message while the filter is half typed. */
export function filterRows(rows: Row[], query: string): Row[] {
  if (!query.trim()) return rows;
  const ast = parse(query);
  // Nested objects would be searched too, and a bare word would then match headers.
  const visible = new Map(rows.map(({ request: _request, issues: _issues, ...fields }) => [fields, fields.no]));
  const kept = new Set(filter(ast, [...visible.keys()]).map((fields) => fields.no));
  return rows.filter((row) => kept.has(row.no));
}

export function rowClass(row: Row): string {
  if (row.status === 'cancelled' || row.by === 'BitDog') return 'row-aborted';
  if (row.issues.some((i) => i.severity === Severity.Error)) return 'row-error';
  if (row.issues.length) return 'row-warning';
  if (row.type === 'manifest' || row.type === 'playlist') return 'row-manifest';
  return row.audio ? 'row-audio' : '';
}
