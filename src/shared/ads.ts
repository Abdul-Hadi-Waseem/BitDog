import HLS from 'hls-parser';
import { SCTE35 } from 'scte35';
import { DocumentKind } from './constants.ts';
// Imported for its parser settings too: BitDog reads broken playlists instead of refusing them.
import { documentKind } from './hls.ts';

/** The ad tags BitDog reads. hls-parser hands them over on the segment they come before. */
export const CueTag = {
  Out: 'EXT-X-CUE-OUT', Cont: 'EXT-X-CUE-OUT-CONT', In: 'EXT-X-CUE-IN', DateRange: 'EXT-X-DATERANGE', Oatcls: 'EXT-OATCLS-SCTE35', Scte35: 'EXT-X-SCTE35',
} as const;
export type CueTag = (typeof CueTag)[keyof typeof CueTag];

export const Direction = { Out: 'out', In: 'in' } as const;
export type Direction = (typeof Direction)[keyof typeof Direction];

/** BitDog's own heuristics, not rules from a standard. */
export const AdFlag = {
  NoCueIn: 'no CUE-IN after the planned duration',
  EarlyCueIn: 'CUE-IN before the planned duration',
  NoDiscontinuity: 'no DISCONTINUITY at the break edge',
  CrossRung: 'not in every rung',
} as const;
export type AdFlag = (typeof AdFlag)[keyof typeof AdFlag];

/** SCTE-35 splice_command_type names (SCTE 35 table 7). */
const COMMANDS: Readonly<Record<number, string>> = { 0: 'splice_null', 4: 'splice_schedule', 5: 'splice_insert', 6: 'time_signal', 7: 'bandwidth_reservation', 255: 'private_command' };
/** segmentation_type_id values that open or close a whole break (SCTE 35 table 23); single ads inside a break are left out. */
const SEGMENTATION: Readonly<Record<number, [name: string, direction: Direction]>> = {
  0x22: ['Break Start', Direction.Out], 0x23: ['Break End', Direction.In],
  0x34: ['Provider Placement Opportunity Start', Direction.Out], 0x35: ['Provider Placement Opportunity End', Direction.In],
  0x36: ['Distributor Placement Opportunity Start', Direction.Out], 0x37: ['Distributor Placement Opportunity End', Direction.In],
};
const TICKS_PER_S = 90_000;
const PDT_MATCH_MS = 1000;

/** What a SCTE-35 payload says. Durations are in seconds. */
export type Scte35 = { command: string; eventId?: number; outOfNetwork?: boolean; breakDuration?: number; segmentationTypeId?: number; segmentation?: string; direction?: Direction; error?: string };

/** One ad tag. `planned` is the break length it announces, in seconds. */
export type Cue = { tag: CueTag; value: string; direction?: Direction; planned?: number; scte35?: Scte35 };

/** A segment with the ad tags before it. `pdt` is in ms since 1970. */
export type AdSegment = { sequence: number; duration: number; pdt?: number; discontinuity: boolean; cues: Cue[] };

/** `actual` sums EXTINF from the OUT up to the IN. `startSeen` is false when the capture joined mid-break. */
export type AdBreak = {
  rung: string; startSequence: number; startPdt?: number; planned?: number; actual: number; closed: boolean; startSeen: boolean;
  cues: Cue[]; scte35?: Scte35; flags: AdFlag[]; missingIn: string[];
};

/** Decodes a SCTE-35 section given as bytes, `0x…` hex, or base64. */
export function decodeScte35(payload: string | Uint8Array): Scte35 {
  try {
    const parser = new SCTE35();
    const hex = typeof payload === 'string' ? /^0x([0-9a-f]+)$/i.exec(payload.trim())?.[1] : Array.from(payload, (b) => b.toString(16).padStart(2, '0')).join('');
    const section = hex ? parser.parseFromHex(hex) : parser.parseFromB64(String(payload).trim());
    const command = section.spliceCommand as { spliceEventId?: number; outOfNetworkIndicator?: boolean; breakDuration?: { duration: number } } | undefined;
    const segmentation = section.descriptors?.find((d) => 'segmentationTypeId' in d && d.segmentationTypeId !== undefined) as { segmentationTypeId: number; segmentationEventId: number; segmentationDuration?: number } | undefined;
    const type = segmentation && SEGMENTATION[segmentation.segmentationTypeId];
    const duration = command?.breakDuration?.duration ?? segmentation?.segmentationDuration;
    return {
      command: COMMANDS[section.spliceCommandType ?? -1] ?? `type ${section.spliceCommandType}`, eventId: command?.spliceEventId ?? segmentation?.segmentationEventId,
      outOfNetwork: command?.outOfNetworkIndicator, breakDuration: duration === undefined ? undefined : duration / TICKS_PER_S,
      segmentationTypeId: segmentation?.segmentationTypeId, segmentation: type?.[0],
      direction: command?.outOfNetworkIndicator === undefined ? type?.[1] : command.outOfNetworkIndicator ? Direction.Out : Direction.In,
    };
  } catch (err) {
    return { command: 'unreadable', error: (err as Error).message };
  }
}

/** The segments of one media playlist load, with their ad tags. Empty when the text is not a media playlist. */
export function adSegments(text: string): AdSegment[] {
  if (documentKind(text) !== DocumentKind.HlsMedia) return [];
  let playlist;
  try {
    playlist = HLS.parse(text.trimStart());
  } catch {
    return [];
  }
  if (playlist.isMasterPlaylist) return [];
  // PROGRAM-DATE-TIME is worked forward from the last one stated.
  let clock: number | undefined;
  const ranges = dateRangesBySegment(text);
  return (playlist as HLS.types.MediaPlaylist).segments.flatMap((s, i) => {
    if (!s.uri) return [];
    const pdt = s.programDateTime?.getTime() ?? clock;
    clock = pdt === undefined ? undefined : pdt + s.duration * 1000;
    return [{ sequence: s.mediaSequenceNumber, duration: s.duration, pdt, discontinuity: Boolean(s.discontinuity), cues: [...s.markers.map(markerCue), ...(ranges[i] ?? []).map(dateRangeCue)] }];
  });
}

/** hls-parser keeps only the last DATERANGE before a segment, so each one is parsed on its own, grouped by the segment (URI line) it comes before. */
function dateRangesBySegment(text: string): HLS.types.DateRange[][] {
  const groups: HLS.types.DateRange[][] = [[]];
  for (const line of text.split(/\r?\n/).map((l) => l.trim())) {
    if (line.startsWith(`#${CueTag.DateRange}:`)) {
      const range = (HLS.parse(`#EXTM3U\n#EXT-X-TARGETDURATION:1\n${line}\n#EXTINF:1,\nx`) as HLS.types.MediaPlaylist).segments[0]?.dateRange;
      if (range) groups.at(-1)!.push(range);
    } else if (line && !line.startsWith('#')) groups.push([]);
  }
  return groups;
}

function markerCue(marker: HLS.types.SpliceInfo): Cue {
  // hls-parser reads a bare CUE-OUT as duration 0: that means unknown, not a zero-length break.
  if (marker.type === 'OUT') return { tag: CueTag.Out, value: marker.duration ? String(marker.duration) : '', direction: Direction.Out, planned: marker.duration || undefined };
  if (marker.type === 'IN') return { tag: CueTag.In, value: '', direction: Direction.In };
  const tag = (Object.values(CueTag) as string[]).includes(marker.tagName ?? '') ? (marker.tagName as CueTag) : CueTag.Scte35;
  const value = marker.value ?? '';
  const payload = tag === CueTag.Oatcls ? value : attribute(value, tag === CueTag.Cont ? 'SCTE35' : 'CUE');
  const scte35 = payload ? decodeScte35(payload) : undefined;
  // CUE-OUT-CONT comes as `elapsed/duration` or `ElapsedTime=…,Duration=…`.
  const planned = tag === CueTag.Cont ? Number(attribute(value, 'Duration') ?? /^[\d.]+\/([\d.]+)/.exec(value)?.[1]) || undefined : scte35?.breakDuration;
  // A continuation only restates a break; a bare signal counts when it opens or closes a whole break.
  return { tag, value, planned, scte35, direction: tag === CueTag.Cont ? undefined : scte35?.direction };
}

function dateRangeCue(range: HLS.types.DateRange): Cue {
  const { 'SCTE35-OUT': out, 'SCTE35-IN': back, 'SCTE35-CMD': cmd } = range.attributes as Record<string, Uint8Array | undefined>;
  const scte35 = out ?? back ?? cmd ? decodeScte35((out ?? back ?? cmd)!) : undefined;
  const value = [`ID=${range.id}`, range.classId && `CLASS=${range.classId}`, range.start && `START-DATE=${new Date(range.start).toISOString()}`].filter(Boolean).join(',');
  return { tag: CueTag.DateRange, value, scte35, planned: range.plannedDuration ?? range.duration ?? scte35?.breakDuration, direction: out ? Direction.Out : back ? Direction.In : scte35?.direction };
}

function attribute(list: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|,)\\s*${name}=(?:"([^"]*)"|([^,]*))`, 'i').exec(list);
  return match?.[1] ?? match?.[2];
}

/**
 * Every load of one playlist as one timeline: a live window moves on, so each load adds the segments it newly lists.
 * Of two copies of a segment the one with more tags wins: the tags before the first segment of a window often drop out.
 */
export function mergeLoads(loads: AdSegment[][]): AdSegment[] {
  const merged = new Map<number, AdSegment>();
  for (const load of loads) addLoad(merged, load);
  return [...merged.values()].sort((a, b) => a.sequence - b.sequence);
}

/** Adds one load to a timeline kept by sequence number, so a long session holds each segment once. */
export function addLoad(timeline: Map<number, AdSegment>, load: AdSegment[]): void {
  for (const s of load) if ((timeline.get(s.sequence)?.cues.length ?? -1) < s.cues.length) timeline.set(s.sequence, s);
}

/** Ad breaks per rung, with BitDog's heuristic flags. */
export function adBreaks(rungs: { name: string; segments: AdSegment[] }[]): AdBreak[] {
  const breaks = rungs.flatMap(({ name, segments }) => breaksOf(name, segments));
  for (const item of breaks) {
    const same = (other: AdBreak) => (item.startPdt !== undefined && other.startPdt !== undefined ? Math.abs(item.startPdt - other.startPdt) < PDT_MATCH_MS : item.startSequence === other.startSequence);
    const covers = (s: AdSegment) => (item.startPdt !== undefined && s.pdt !== undefined ? s.pdt <= item.startPdt && item.startPdt < s.pdt + s.duration * 1000 : s.sequence === item.startSequence);
    item.missingIn = rungs.filter((r) => r.name !== item.rung && r.segments.some(covers) && !breaks.some((b) => b.rung === r.name && same(b))).map((r) => r.name);
    if (item.missingIn.length) item.flags.push(AdFlag.CrossRung);
  }
  return breaks;
}

function breaksOf(rung: string, segments: AdSegment[]): AdBreak[] {
  const breaks: AdBreak[] = [];
  let open: AdBreak | undefined;
  let longest = 0;
  const close = (closed: boolean, next?: AdSegment) => {
    if (!open) return;
    open.closed = closed;
    if (closed && !next?.discontinuity && !open.flags.includes(AdFlag.NoDiscontinuity)) open.flags.push(AdFlag.NoDiscontinuity);
    if (closed && open.startSeen && open.planned !== undefined && open.planned - open.actual >= longest) open.flags.push(AdFlag.EarlyCueIn);
    if (!closed && open.planned !== undefined && open.actual >= open.planned) open.flags.push(AdFlag.NoCueIn);
    breaks.push(open);
    open = undefined;
  };
  for (const segment of segments) {
    // Tags that name a direction outright win over a SCTE-35 signal on the same segment.
    const explicit = segment.cues.filter((c) => c.tag === CueTag.Out || c.tag === CueTag.In || c.tag === CueTag.DateRange);
    const directed = (explicit.some((c) => c.direction) ? explicit : segment.cues).filter((c) => c.direction);
    if (open && directed.some((c) => c.direction === Direction.In)) close(true, segment);
    const out = directed.filter((c) => c.direction === Direction.Out);
    const cont = segment.cues.find((c) => c.tag === CueTag.Cont);
    if (!open && (out.length || cont)) {
      const cues = out.length ? segment.cues : [cont!];
      // The playlist's own planned duration wins over the one inside SCTE-35.
      open = {
        rung, startSequence: segment.sequence, startPdt: segment.pdt, planned: [...explicit, ...cues].find((c) => c.planned !== undefined)?.planned, actual: 0, closed: false, startSeen: out.length > 0,
        cues, scte35: cues.find((c) => c.scte35)?.scte35, flags: out.length && !segment.discontinuity ? [AdFlag.NoDiscontinuity] : [], missingIn: [],
      };
      longest = 0;
    }
    if (open) {
      open.actual += segment.duration;
      longest = Math.max(longest, segment.duration);
    }
  }
  close(false);
  return breaks;
}
