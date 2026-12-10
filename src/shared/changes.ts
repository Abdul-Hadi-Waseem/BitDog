import { createPatch, OMIT_HEADERS } from 'diff';
import { adSegments, CueTag } from './ads.ts';
import type { StreamRequest } from './capture.ts';
import { CacheResult, DocumentKind, RequestRole } from './constants.ts';
import { attribute, documentKind, parseMaster, parseMedia, type Variant } from './hls.ts';
import { networkLabel } from './networks.ts';
import type { Stall } from './playback.ts';
import { TrackKind } from './tracks.ts';

/** What changed between two loads of the same playlist. */
export const ChangeKind = {
  Ladder: 'Ladder changed', TargetDuration: 'Target duration changed', SequenceBack: 'Media sequence went back', KeyRotation: 'Key rotated', InitChange: 'Init segment changed',
  TagAppeared: 'Tag appeared', TagGone: 'Tag disappeared', Discontinuity: 'Discontinuity', PdtJump: 'Program date time jumped', DurationPattern: 'Segment durations changed',
  AdMarker: 'Ad marker', LowLatency: 'Low-latency settings changed',
} as const;
export type ChangeKind = (typeof ChangeKind)[keyof typeof ChangeKind];

const MEANING: Readonly<Record<ChangeKind, string>> = {
  [ChangeKind.Ladder]: 'Players pick rungs from this list: a rung that goes away mid-session makes players on it switch, and a changed BANDWIDTH or CODECS changes what they choose or can play.',
  [ChangeKind.TargetDuration]: 'Players time their reloads by the target duration, and HLS does not allow it to change within a playlist: some players stall or reload too slowly.',
  [ChangeKind.SequenceBack]: 'The encoder or packager restarted: players may refuse the playlist, replay old media or jump.',
  [ChangeKind.KeyRotation]: 'A new key must be fetched before the next segments play: a slow or failing key request stalls playback here.',
  [ChangeKind.InitChange]: 'The player must load a new init segment: a codec or track change happens here, and players that miss it fail to decode.',
  [ChangeKind.TagAppeared]: 'The playlist started saying something it did not before.',
  [ChangeKind.TagGone]: 'The playlist stopped saying something it said before.',
  [ChangeKind.Discontinuity]: 'Timestamps or encoding change at this point (an ad, a source switch or a restart): players reset their decoder, and a glitch is common.',
  [ChangeKind.PdtJump]: 'The clock time of the new segment does not follow from the one before without a discontinuity: players and ad systems that place things by PROGRAM-DATE-TIME land them at the wrong moment.',
  [ChangeKind.DurationPattern]: 'The segments are cut to a new length: the encoder or packager settings changed.',
  [ChangeKind.AdMarker]: 'An ad break is signalled here; see Ads.',
  [ChangeKind.LowLatency]: 'Low-latency players time their part requests by these values.',
};

/** Tags whose presence alone is worth telling. EXT-X-DISCONTINUITY is told per new segment instead, as old ones leave the window. */
const WATCHED_TAGS = ['EXT-X-PROGRAM-DATE-TIME', 'EXT-X-KEY', 'EXT-X-MAP', 'EXT-X-SKIP', 'EXT-X-PART-INF', 'EXT-X-SERVER-CONTROL', 'EXT-X-ENDLIST'] as const;
const PDT_JUMP_MS = 500;
const DURATION_CHANGE = 0.1;
const DIFF_CONTEXT = 1;
/** Container timestamps: a step between segments larger than about two audio frames, and a slow move over a run. */
const AV_JUMP_S = 0.05;
const AV_DRIFT_S = 0.1;
/** A stall this close to a switch is reported beside it. */
const SWITCH_WINDOW_MS = 10_000;
/** A new edge address counts as a move once this many requests in a row come from it: DNS round-robin alternates. */
const EDGE_SETTLED = 3;
/**
 * What makes a key or init segment another one. The query of a signed URI changes on every load, and an IV may be
 * stated per segment, so neither counts.
 */
const TAG_IDENTITY: Readonly<Record<string, readonly string[]>> = { 'EXT-X-KEY': ['METHOD', 'KEYFORMAT', 'KEYFORMATVERSIONS', 'URI'], 'EXT-X-MAP': ['URI', 'BYTERANGE'] };

/** One load of a playlist with its text. `at`: ms since the session started. */
export type PlaylistText = { no: number; at: number; rung: string; documentId: string; url: string; text: string };
/** `diff`: the changed hunks of the two texts, unified format. */
export type PlaylistChange = { kind: ChangeKind; at: number; no: number; previousNo: number; rung: string; what: string; why: string; diff: string };

/** Meaningful changes between consecutive loads of each playlist, oldest first. Loads in the order they were made. */
export function playlistChanges(loads: PlaylistText[]): PlaylistChange[] {
  return [...Map.groupBy(loads, (l) => l.documentId).values()].flatMap((list) => list.slice(1).flatMap((now, i) => compare(list[i]!, now))).toSorted((a, b) => a.at - b.at);
}

function compare(before: PlaylistText, now: PlaylistText): PlaylistChange[] {
  if (before.text === now.text) return [];
  const kind = documentKind(now.text);
  const found = kind === DocumentKind.HlsMaster ? ladder(before, now) : kind === DocumentKind.HlsMedia ? media(before, now) : [];
  if (!found.length) return [];
  const diff = createPatch('playlist', before.text, now.text, undefined, undefined, { context: DIFF_CONTEXT, headerOptions: OMIT_HEADERS }).trim();
  return found.map(([change, what]) => ({ kind: change, what, why: MEANING[change], at: now.at, no: now.no, previousNo: before.no, rung: now.rung, diff }));
}

const pathOf = (url: string) => url.split(/[?#]/)[0]!;
const fileOf = (url: string) => pathOf(url).split('/').at(-1) || url;
const describe = (v: Variant) => [v.bandwidth && `BANDWIDTH=${v.bandwidth}`, v.width && `RESOLUTION=${v.width}x${v.height}`, v.codecs && `CODECS=${v.codecs}`].filter(Boolean).join(',');

function ladder(before: PlaylistText, now: PlaylistText): [ChangeKind, string][] {
  // By path: signed tokens in the query change on every load without changing the rung.
  const [old, fresh] = [before, now].map((l) => new Map(parseMaster(l.text, l.url).variants.map((v) => [pathOf(v.url), v])));
  return [
    ...[...old!].filter(([key]) => !fresh!.has(key)).map(([, v]) => `${fileOf(v.url)} removed (${describe(v)})`),
    ...[...fresh!].filter(([key]) => !old!.has(key)).map(([, v]) => `${fileOf(v.url)} added (${describe(v)})`),
    ...[...fresh!].filter(([key, v]) => old!.has(key) && describe(old!.get(key)!) !== describe(v)).map(([key, v]) => `${fileOf(v.url)}: ${describe(old!.get(key)!)} → ${describe(v)}`),
  ].map((what) => [ChangeKind.Ladder, what]);
}

const median = (values: number[]) => values.toSorted((a, b) => a - b)[values.length >> 1];
const tagLines = (text: string, tag: string) => new Set(text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith(`#${tag}:`)).map((l) => {
  const value = l.slice(tag.length + 2);
  return TAG_IDENTITY[tag]!.flatMap((name) => { const v = attribute(value, name); return v === undefined ? [] : [`${name}=${name === 'URI' ? pathOf(v) : v}`]; }).join(',');
}));

function media(before: PlaylistText, now: PlaylistText): [ChangeKind, string][] {
  const [a, b] = [before, now].map((l) => parseMedia(l.text, l.url)) as [ReturnType<typeof parseMedia>, ReturnType<typeof parseMedia>];
  if (a.error || b.error) return [];
  const out: [ChangeKind, string][] = [];
  const [targetA, targetB] = [a.targetDuration?.value, b.targetDuration?.value];
  if (targetA !== undefined && targetB !== undefined && targetA !== targetB) out.push([ChangeKind.TargetDuration, `EXT-X-TARGETDURATION ${targetA} → ${targetB}`]);
  const [seqA, seqB] = [a.mediaSequence?.value ?? a.segments[0]?.sequence, b.mediaSequence?.value ?? b.segments[0]?.sequence];
  const back = seqA !== undefined && seqB !== undefined && seqB < seqA;
  if (back) out.push([ChangeKind.SequenceBack, `EXT-X-MEDIA-SEQUENCE ${seqA} → ${seqB}`]);
  // A delta update leaves out old segments with their tags, so tag presence is only compared between full texts.
  if (!a.skippedSegments && !b.skippedSegments) {
    const [has, had] = [now, before].map((l) => new Set(l.text.match(/^#EXT[A-Z0-9-]*/gm)));
    for (const tag of WATCHED_TAGS) {
      if (had!.has(`#${tag}`) !== has!.has(`#${tag}`)) out.push(has!.has(`#${tag}`) ? [ChangeKind.TagAppeared, `${tag} appeared`] : [ChangeKind.TagGone, `${tag} disappeared`]);
    }
    for (const [tag, change] of [['EXT-X-KEY', ChangeKind.KeyRotation], ['EXT-X-MAP', ChangeKind.InitChange]] as const) {
      const old = tagLines(before.text, tag);
      const added = [...tagLines(now.text, tag)].filter((l) => !old.has(l));
      if (old.size && added.length) out.push([change, `new ${tag} ${added.join('; ')}`]);
    }
  } else if (Boolean(a.skippedSegments) !== Boolean(b.skippedSegments)) {
    out.push([ChangeKind.LowLatency, b.skippedSegments ? `delta update: EXT-X-SKIP left out ${b.skippedSegments} segments` : 'full playlist again, no EXT-X-SKIP']);
  }
  const [partA, partB] = [a.lowLatency?.partTarget, b.lowLatency?.partTarget];
  if (partA !== undefined && partB !== undefined && partA !== partB) out.push([ChangeKind.LowLatency, `PART-TARGET ${partA} → ${partB}`]);
  if (back) return out;
  // What this load added at the live edge.
  const last = a.segments.at(-1);
  const fresh = b.segments.filter((x) => x.sequence > (last?.sequence ?? -Infinity));
  const cut = fresh.filter((x) => x.discontinuity).map((x) => x.sequence);
  if (cut.length) out.push([ChangeKind.Discontinuity, `EXT-X-DISCONTINUITY before sequence ${cut.join(', ')}`]);
  const next = fresh[0];
  if (last?.programDateTime && next?.programDateTime && next.sequence === last.sequence + 1 && !next.discontinuity) {
    const expected = last.programDateTime.getTime() + last.duration * 1000;
    const off = next.programDateTime.getTime() - expected;
    if (Math.abs(off) > PDT_JUMP_MS) out.push([ChangeKind.PdtJump, `sequence ${next.sequence} at ${next.programDateTime.toISOString()}, ${off > 0 ? '+' : ''}${(off / 1000).toFixed(3)} s from the expected ${new Date(expected).toISOString()}`]);
  }
  const [was, is] = [median(a.segments.map((x) => x.duration)), median(fresh.map((x) => x.duration))];
  if (fresh.length >= 2 && was && is && Math.abs(is / was - 1) > DURATION_CHANGE) out.push([ChangeKind.DurationPattern, `new segments last ${is} s, earlier ones ${was} s`]);
  const cues = adSegments(now.text).filter((x) => x.sequence > (last?.sequence ?? -Infinity)).flatMap((x) => x.cues.filter((c) => c.tag !== CueTag.Cont).map((c) => `${c.tag} at sequence ${x.sequence}`));
  if (cues.length) out.push([ChangeKind.AdMarker, cues.join('; ')]);
  return out;
}

/** First audio timestamp minus first video timestamp of one segment holding both, in seconds. */
export type AvPoint = { rung: string; sequence: number; at: number; no: number; offset: number };
export const AvFlagKind = { Jump: 'jump', Drift: 'drift' } as const;
export type AvFlagKind = (typeof AvFlagKind)[keyof typeof AvFlagKind];
export type AvFlag = { kind: AvFlagKind; rung: string; at: number; no: number; text: string };
/** Said wherever these numbers are shown: they come from the container, not from what the viewer saw and heard. */
export const AV_LABEL = 'Container timestamp offset, not measured lip sync';

/** Per rung, from segments BitDog decoded that hold both audio and video. A discontinuity starts a new run. */
export function avOffsets(requests: StreamRequest[], rungOf: (r: StreamRequest) => string): { points: AvPoint[]; flags: AvFlag[] } {
  const ms = (x: number) => `${x > 0 ? '+' : ''}${Math.round(x * 1000)} ms`;
  const muxed = requests.filter((r) => r.role === RequestRole.Segment && r.sequence !== undefined && r.tracks?.some((t) => t.kind === TrackKind.Audio) && r.tracks.some((t) => t.kind === TrackKind.Video));
  const points: AvPoint[] = [];
  const flags: AvFlag[] = [];
  for (const list of Map.groupBy(muxed, (r) => r.documentId).values()) {
    const ordered = [...new Map(list.map((r) => [r.sequence!, r])).values()].toSorted((a, b) => a.sequence! - b.sequence!);
    let start: AvPoint | undefined;
    let before: AvPoint | undefined;
    let drifted = false;
    for (const r of ordered) {
      const first = (kind: TrackKind) => r.tracks!.find((t) => t.kind === kind)!.first;
      const point = { rung: rungOf(r), sequence: r.sequence!, at: r.at, no: r.no, offset: first(TrackKind.Audio) - first(TrackKind.Video) };
      points.push(point);
      const joined = before && !r.discontinuity && before.sequence === point.sequence - 1;
      if (!joined || !start) start = point;
      else if (Math.abs(point.offset - before!.offset) > AV_JUMP_S) {
        flags.push({ kind: AvFlagKind.Jump, rung: point.rung, at: point.at, no: point.no, text: `audio minus video went from ${ms(before!.offset)} to ${ms(point.offset)} at sequence ${point.sequence}` });
        start = point;
      } else if (!drifted && Math.abs(point.offset - start.offset) > AV_DRIFT_S) {
        drifted = true;
        flags.push({ kind: AvFlagKind.Drift, rung: point.rung, at: point.at, no: point.no, text: `audio minus video moved steadily from ${ms(start.offset)} at sequence ${start.sequence} to ${ms(point.offset)} at sequence ${point.sequence}` });
      }
      before = point;
    }
  }
  return { points, flags };
}

export const SwitchKind = { Cdn: 'CDN', Pop: 'POP', Edge: 'edge IP' } as const;
export type SwitchKind = (typeof SwitchKind)[keyof typeof SwitchKind];
/** A host started answering from another CDN, location or server. `stall`: a rebuffer near it. `missesAfter`: cache MISSes in a row from it on. */
export type EdgeSwitch = { kind: SwitchKind; host: string; at: number; no: number; previousNo: number; from: string; to: string; stall?: Stall; missesAfter: number };

const ipOf = (r: StreamRequest) => r.server?.replace(/^\[?(.*?)\]?:\d+$/, '$1');
const hostOf = (r: StreamRequest) => new URL(r.url).host;

/**
 * Mid-session moves per host, from the server address and the CDN's own headers. Requests in the order they were made.
 * An edge address counts only once it holds for EDGE_SETTLED requests and keeps the address family; `unsettled` names
 * the hosts whose address alternated instead (DNS round-robin, IPv4 and IPv6), told once rather than as moves.
 */
export function edgeSwitches(requests: StreamRequest[], stalls: Stall[]): { switches: EdgeSwitch[]; unsettled: string[] } {
  const answered = requests.filter((r) => r.status !== undefined).toSorted((a, b) => a.at - b.at);
  const last = new Map<string, { cdn?: string; pop?: string; ip?: string; no: number }>();
  const unsettled = new Set<string>();
  const out: EdgeSwitch[] = [];
  // Whether the next EDGE_SETTLED requests to this host all come from this address.
  const holds = (from: number, host: string, ip: string) => {
    let seen = 0;
    for (let j = from; j < answered.length && seen < EDGE_SETTLED; j++) {
      if (hostOf(answered[j]!) !== host || !ipOf(answered[j]!)) continue;
      if (ipOf(answered[j]!) !== ip) return false;
      seen++;
    }
    return seen === EDGE_SETTLED;
  };
  for (const [i, r] of answered.entries()) {
    const host = hostOf(r);
    const now = { cdn: networkLabel(r), pop: r.cdn.location, ip: ipOf(r) };
    const was = last.get(host);
    const otherIp = was?.ip && now.ip && was.ip !== now.ip;
    const edgeMoved = otherIp && was.ip!.includes(':') === now.ip!.includes(':') && holds(i, host, now.ip!);
    if (otherIp && !edgeMoved) unsettled.add(host);
    const moved = !was ? undefined
      : was.cdn && now.cdn && was.cdn !== now.cdn ? { kind: SwitchKind.Cdn, from: was.cdn, to: now.cdn }
        : was.pop && now.pop && was.pop !== now.pop ? { kind: SwitchKind.Pop, from: was.pop, to: now.pop }
          : edgeMoved ? { kind: SwitchKind.Edge, from: was.ip!, to: now.ip! } : undefined;
    if (moved) {
      const segments = answered.slice(i).filter((x) => x.role === RequestRole.Segment && new URL(x.url).host === host);
      const missesAfter = segments.findIndex((x) => x.cdn.cache !== CacheResult.Miss);
      const stall = stalls.find((x) => Math.abs(x.start - r.at) <= SWITCH_WINDOW_MS);
      out.push({ ...moved, host, at: r.at, no: r.no, previousNo: was!.no, stall, missesAfter: missesAfter === -1 ? segments.length : missesAfter });
    }
    // An address that has not settled is not taken as the host's edge.
    last.set(host, { cdn: now.cdn ?? was?.cdn, pop: now.pop ?? was?.pop, ip: !was?.ip || edgeMoved ? (now.ip ?? was?.ip) : was.ip, no: r.no });
  }
  return { switches: out, unsettled: [...unsettled] };
}
