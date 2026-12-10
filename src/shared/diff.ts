import type { PlayerSample, StreamRequest } from './capture.ts';
import { CacheResult, RequestRole } from './constants.ts';
import { diagnose } from './diagnosis.ts';
import { Severity } from './issues.ts';
import { describeFault } from './faults.ts';
import { sessionQoe, type Qoe } from './playback.ts';
import type { Session } from './session.ts';
import { groupStreams, rungName, type StreamPlaylist } from './streams.ts';
import { TimingCheck } from './timing.ts';
import { TrackKind } from './tracks.ts';

/** A saved session with everything it captured. */
export type ComparedSession = { session: Session; requests: StreamRequest[]; samples: PlayerSample[] };

/** What a difference is about, in the order they are ranked: what the viewer or the stream engineer feels first. */
export const DiffArea = {
  Delivery: 'delivery', Diagnosis: 'diagnosis', Qoe: 'viewer experience', Ladder: 'ladder', Media: 'media', Edge: 'edge and cache', Playlist: 'playlist', Timing: 'timing', Environment: 'environment',
} as const;
export type DiffArea = (typeof DiffArea)[keyof typeof DiffArea];
const RANK: readonly DiffArea[] = Object.values(DiffArea);

/** How segments of the two captures were matched: same rung and media sequence, same rung and PROGRAM-DATE-TIME, or not at all. */
export const AlignedBy = { Sequence: 'sequence', Pdt: 'program date time', None: 'none' } as const;
export type AlignedBy = (typeof AlignedBy)[keyof typeof AlignedBy];

/** `evidence`: request numbers in capture A and in capture B. */
export type Difference = { area: DiffArea; what: string; a: string; b: string; why: string; evidence: { a: number[]; b: number[] } };
/** The earliest aligned segment where the captures disagree, with everything that differs there. */
export type Divergence = { rung: string; sequenceA?: number; sequenceB?: number; pdt?: number; differences: Difference[] };
export type SessionDiff = { alignedBy: AlignedBy; alignedSegments: number; first: Divergence | null; differences: Difference[]; note: string };
/** Which saved captures were compared, and how they differ: what the engine answers on COMPARE_API. */
export type ComparedSide = Pick<Session, 'id' | 'startedAt'> & { url: string };
export type CompareResult = { a: ComparedSide; b: ComparedSide; diff: SessionDiff };

/** `${COMPARE_API}/:a/:b` compares two saved sessions; `${COMPARE_API}/:id/requests/:no` is one request of either. */
export const COMPARE_API = '/api/compare';

export const DIFF_NOTE = 'Differences between these two captures, each seen from one machine on its own route and at its own time. A difference here is not shown to cause any other; read each with its evidence.';

const MAX_REFS = 5;
const ABORTED = 'net::ERR_ABORTED';
/** Two PROGRAM-DATE-TIMEs this close name the same segment. */
const PDT_STEP_MS = 100;
/** Same sequence, clocks this far apart: the numbers were reused for other media, so they cannot align the captures. */
const PDT_SLACK_MS = 1000;
/** A timing difference counts when one side is at least this many times the other, and this many ms apart. */
const SLOWER = 2;
const SLOWER_MS = 200;
const CADENCE_SHARE = 0.5;
const CADENCE_MS = 1000;
const MIN_LOADS = 3;
const STARTUP_MS = 1000;
const REBUFFER_POINTS = 1;
const NETWORK_CHECKS: ReadonlySet<string> = new Set([TimingCheck.Stalled, TimingCheck.SequenceGap, TimingCheck.BehindLive]);

const ms = (value: number) => `${Math.round(value).toLocaleString('en')} ms`;
const kbps = (bps: number | undefined) => (bps === undefined ? 'not stated' : `${Math.round(bps / 1000).toLocaleString('en')} kbps`);
const median = (values: number[]) => {
  const sorted = values.toSorted((x, y) => x - y);
  return sorted.length ? (sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2 : undefined;
};
const ok = (r: StreamRequest) => r.status !== undefined && r.status < 400;
const video = (r: StreamRequest) => r.tracks?.find((t) => t.kind === TrackKind.Video);
const refs = (requests: StreamRequest[]) => requests.slice(0, MAX_REFS).map((r) => r.no);
/** The value seen most often. */
const mode = (values: string[]) => [...Map.groupBy(values, (v) => v)].toSorted((x, y) => y[1].length - x[1].length)[0]?.[0] ?? '';

/** One per-segment field, compared on segments both captures fetched. Undefined means it was not measured. */
type Field = { area: DiffArea; what: string; why: string; value: (r: StreamRequest) => string | undefined };
const FIELDS: Field[] = [
  { area: DiffArea.Delivery, what: 'Segment response', why: 'The same segment was answered differently in the two captures: a failure in one only points at delivery on that route at that time.', value: (r) => (r.status !== undefined ? `HTTP ${r.status}` : (r.error ?? 'no answer')) },
  { area: DiffArea.Media, what: 'Segment size', why: 'The same segment carried a different number of bytes: a different object was served, so the packager or a cache may hold other content.', value: (r) => (ok(r) && r.bytes && !r.fromCache ? `${r.bytes.toLocaleString('en')} bytes` : undefined) },
  { area: DiffArea.Media, what: 'Resolution', why: 'The same segment decoded to a different picture size: the rung did not hold the same encode in both captures.', value: (r) => { const v = video(r); return v?.width ? `${v.width}×${v.height}` : undefined; } },
  { area: DiffArea.Media, what: 'Frame rate', why: 'The same segment decoded at a different frame rate.', value: (r) => (video(r)?.fps ? `${video(r)!.fps} fps` : undefined) },
  { area: DiffArea.Media, what: 'Keyframes', why: 'The GOP inside the same segment differs: players switch rungs and start cleanly only at keyframes.', value: (r) => { const v = video(r); return v?.keyframes ? `${v.keyframes.length} keyframes, ${v.startsWithKeyframe ? 'starts with one' : 'does not start with one'}` : undefined; } },
  { area: DiffArea.Edge, what: 'Edge server', why: 'A different server answered: a fault seen on one edge may not exist on another.', value: (r) => r.server },
  { area: DiffArea.Edge, what: 'CDN cache result', why: 'One capture was served from the CDN cache and the other was not: a MISS goes back to the origin and is often slower.', value: (r) => (r.cdn.cache === CacheResult.Unknown ? undefined : r.cdn.cache.toUpperCase()) },
];

type Pair = [StreamRequest, StreamRequest];
type Side = { c: ComparedSession; playlists: Map<string, StreamPlaylist>; rung: (r: StreamRequest) => string };

function side(c: ComparedSession): Side {
  const [stream] = groupStreams(c.session);
  const all = stream ? (stream.playlists.length ? stream.playlists : [{ url: stream.root.url, document: stream.root }]) : [];
  const playlists = new Map(all.map((p) => [rungName(p), p]));
  const byDocument = new Map(all.flatMap((p) => (p.document ? [[p.document.id, rungName(p)] as const] : [])));
  return { c, playlists, rung: (r) => (r.documentId && byDocument.get(r.documentId)) || '' };
}

/**
 * Each segment once, by rung and `by`. A segment fetched again keeps its failure, so a retry does not hide it.
 * Requests BitDog's own fault injection changed are left out: they are told as an environment difference.
 */
function keyed(s: Side, by: (r: StreamRequest) => number | undefined): Map<string, StreamRequest> {
  const map = new Map<string, StreamRequest>();
  for (const r of s.c.requests) {
    const key = by(r);
    if (r.role !== RequestRole.Segment || r.error === ABORTED || r.injected || key === undefined) continue;
    const id = `${s.rung(r)}|${key}`;
    const held = map.get(id);
    if (!held || ok(held)) map.set(id, r);
  }
  return map;
}

function align(a: Side, b: Side): { by: AlignedBy; pairs: Pair[] } {
  const pairsBy = (by: (r: StreamRequest) => number | undefined): Pair[] => {
    const right = keyed(b, by);
    return [...keyed(a, by)].flatMap(([id, r]) => (right.has(id) ? [[r, right.get(id)!] as Pair] : [])).toSorted((x, y) => x[0].at - y[0].at);
  };
  const bySequence = pairsBy((r) => r.sequence);
  const clocked = bySequence.filter(([x, y]) => x.pdt !== undefined && y.pdt !== undefined);
  const reused = clocked.filter(([x, y]) => Math.abs(x.pdt! - y.pdt!) > PDT_SLACK_MS).length > clocked.length / 2;
  if (bySequence.length && !reused) return { by: AlignedBy.Sequence, pairs: bySequence };
  const byPdt = pairsBy((r) => (r.pdt === undefined ? undefined : Math.round(r.pdt / PDT_STEP_MS)));
  return byPdt.length ? { by: AlignedBy.Pdt, pairs: byPdt } : { by: AlignedBy.None, pairs: [] };
}

function segmentDifferences(a: Side, pairs: Pair[]): Difference[] {
  return [...Map.groupBy(pairs, ([x]) => a.rung(x))].flatMap(([rung, own]) => {
    const fields = FIELDS.flatMap((field) => {
      const differing = own.filter(([x, y]) => { const [vx, vy] = [field.value(x), field.value(y)]; return vx !== undefined && vy !== undefined && vx !== vy; });
      if (!differing.length) return [];
      return [{
        area: field.area, what: `${field.what}, ${rung || 'stream'}: differs on ${differing.length} of ${own.length} aligned segments`,
        a: mode(differing.map(([x]) => field.value(x)!)), b: mode(differing.map(([, y]) => field.value(y)!)), why: field.why,
        evidence: { a: refs(differing.map(([x]) => x)), b: refs(differing.map(([, y]) => y)) },
      }];
    });
    const both = own.filter(([x, y]) => ok(x) && ok(y));
    const timing = (['firstByte', 'download'] as const).flatMap((step) => {
      const [ma, mb] = [median(both.flatMap(([x]) => x.timing[step] ?? [])), median(both.flatMap(([, y]) => y.timing[step] ?? []))];
      if (ma === undefined || mb === undefined || Math.abs(ma - mb) < SLOWER_MS || Math.max(ma, mb) < SLOWER * Math.min(ma, mb)) return [];
      const name = step === 'firstByte' ? 'time to first byte' : 'download time';
      return [{
        area: DiffArea.Timing, what: `Median ${name}, ${rung || 'stream'}, over ${both.length} aligned segments`, a: ms(ma), b: ms(mb),
        why: step === 'firstByte' ? 'The edge took longer to start answering the same segments: cache misses, a busy edge or the route to it.' : 'The same bytes took longer to arrive: throughput on the route, or a network limit.',
        evidence: { a: refs(both.map(([x]) => x)), b: refs(both.map(([, y]) => y)) },
      }];
    });
    return [...fields, ...timing];
  });
}

/** The earliest aligned segment where any per-segment field differs. Timing is left out: it differs on every request. */
function firstDivergence(pairs: Pair[], rungOf: (r: StreamRequest) => string): Divergence | null {
  for (const [x, y] of pairs) {
    const differences = FIELDS.flatMap((field) => {
      const [vx, vy] = [field.value(x), field.value(y)];
      return vx !== undefined && vy !== undefined && vx !== vy ? [{ area: field.area, what: field.what, a: vx, b: vy, why: field.why, evidence: { a: [x.no], b: [y.no] } }] : [];
    });
    if (differences.length) return { rung: rungOf(x), sequenceA: x.sequence, sequenceB: y.sequence, pdt: x.pdt, differences };
  }
  return null;
}

/** Declared rungs, codecs and bitrates, and what each rung's newest playlist says. */
function ladderDifferences(a: Side, b: Side): Difference[] {
  const out: Difference[] = [];
  const add = (area: DiffArea, what: string, va: string, vb: string, why: string) => { if (va !== vb) out.push({ area, what, a: va, b: vb, why, evidence: { a: [], b: [] } }); };
  for (const name of new Set([...a.playlists.keys(), ...b.playlists.keys()])) {
    const [pa, pb] = [a.playlists.get(name), b.playlists.get(name)];
    if (!pa || !pb) {
      add(DiffArea.Ladder, `Rung ${name}`, pa ? 'listed' : 'not listed', pb ? 'listed' : 'not listed', 'The manifests offer different rungs: the player can pick a rung in one capture that the other never had.');
      continue;
    }
    const [va, vb] = [pa.variant, pb.variant];
    add(DiffArea.Ladder, `CODECS, ${name}`, va?.codecs ?? 'not stated', vb?.codecs ?? 'not stated', 'Declared codecs differ: a player that cannot decode one profile will skip or fail that rung.');
    add(DiffArea.Ladder, `BANDWIDTH, ${name}`, kbps(va?.bandwidth), kbps(vb?.bandwidth), 'Declared peak bitrate differs: players choose rungs by it.');
    const [fa, fb] = [pa.document?.facts, pb.document?.facts];
    if (!fa || !fb) continue;
    add(DiffArea.Playlist, `Playlist type, ${name}`, fa.playback, fb.playback, 'One capture saw a live playlist and the other did not.');
    add(DiffArea.Playlist, `Target duration, ${name}`, `${fa.targetDuration ?? '?'} s`, `${fb.targetDuration ?? '?'} s`, 'The segment target sets how often live players reload and how much they buffer.');
    add(DiffArea.Playlist, `Segment format, ${name}`, fa.format ?? 'unknown', fb.format ?? 'unknown', 'The packaging differs between the two captures.');
    if (Math.abs(fa.windowSeconds - fb.windowSeconds) >= (fa.targetDuration ?? 1)) {
      add(DiffArea.Playlist, `Live window, ${name}`, `${Math.round(fa.windowSeconds)} s`, `${Math.round(fb.windowSeconds)} s`, 'A shorter window leaves a late player less room before segments leave it.');
    }
  }
  return out;
}

/** How often each rung's playlist was reloaded, and the timing checks found in one capture but not the other. */
function playlistDifferences(a: Side, b: Side): Difference[] {
  const loads = (s: Side) => Map.groupBy(s.c.requests.filter((r) => r.role === RequestRole.Playlist), (r) => s.rung(r));
  const [la, lb] = [loads(a), loads(b)];
  const gap = (list: StreamRequest[]) => median(list.slice(1).map((r, i) => r.at - list[i]!.at));
  const cadence = [...la].flatMap(([rung, own]): Difference[] => {
    const other = lb.get(rung) ?? [];
    const [ga, gb] = [gap(own), gap(other)];
    if (own.length < MIN_LOADS || other.length < MIN_LOADS || ga === undefined || gb === undefined) return [];
    if (Math.abs(ga - gb) < Math.max(CADENCE_MS, CADENCE_SHARE * Math.min(ga, gb))) return [];
    return [{ area: DiffArea.Playlist, what: `Playlist reload interval, ${rung || 'stream'} (median)`, a: ms(ga), b: ms(gb), why: 'Reloading less often lets a live player fall behind or miss segments; more often can mean a playlist that does not advance.', evidence: { a: refs(own), b: refs(other) } }];
  });
  const found = (s: Side) => Map.groupBy(s.c.session.timing.findings.filter((f) => f.severity !== Severity.Info), (f) => `${f.check}|${f.rung}`);
  const [fa, fb] = [found(a), found(b)];
  const checks = [...new Set([...fa.keys(), ...fb.keys()])].flatMap((key): Difference[] => {
    const [xa, xb] = [fa.get(key) ?? [], fb.get(key) ?? []];
    if (Boolean(xa.length) === Boolean(xb.length)) return [];
    const [f] = xa.length ? xa : xb;
    const count = (list: typeof xa) => (list.length ? `${list.length}× (${list[0]!.measured})` : 'not found');
    return [{
      area: NETWORK_CHECKS.has(f!.check) ? DiffArea.Playlist : DiffArea.Media, what: `${f!.check}${f!.rung ? `, ${f!.rung}` : ''}`, a: count(xa), b: count(xb), why: f!.meaning,
      evidence: { a: xa.flatMap((x) => x.requestNo ?? []).slice(0, MAX_REFS), b: xb.flatMap((x) => x.requestNo ?? []).slice(0, MAX_REFS) },
    }];
  });
  return [...cadence, ...checks];
}

function qoeDifferences(a: ComparedSession, b: ComparedSession): Difference[] {
  if (!a.session.playback?.length && !b.session.playback?.length) return [];
  const [qa, qb] = [a, b].map((c) => sessionQoe(c.session, c.samples.at(-1)?.at)) as [Qoe, Qoe];
  const out: Difference[] = [];
  const add = (what: string, va: string, vb: string, why: string) => out.push({ area: DiffArea.Qoe, what, a: va, b: vb, why, evidence: { a: [], b: [] } });
  const startup = (q: Qoe) => (q.startupMs === undefined ? 'no first frame seen' : ms(q.startupMs));
  if ((qa.startupMs === undefined) !== (qb.startupMs === undefined) || Math.abs((qa.startupMs ?? 0) - (qb.startupMs ?? 0)) >= STARTUP_MS) add('Startup time', startup(qa), startup(qb), 'How long the viewer waited for the first frame.');
  if (qa.rebufferCount !== qb.rebufferCount || Math.abs(qa.rebufferPercent - qb.rebufferPercent) >= REBUFFER_POINTS) {
    add('Rebuffering', `${qa.rebufferCount}×, ${qa.rebufferPercent.toFixed(1)}% of watch time`, `${qb.rebufferCount}×, ${qb.rebufferPercent.toFixed(1)}% of watch time`, 'Stalls after the first frame: what viewers notice most.');
  }
  if (qa.downshifts !== qb.downshifts) add('Quality drops', `${qa.downshifts} down`, `${qb.downshifts} down`, 'The player stepped down the ladder more often in one capture.');
  return out;
}

function diagnosisDifferences(a: ComparedSession, b: ComparedSession): Difference[] {
  const [da, db] = [a, b].map((c) => new Map(diagnose(c).incidents.map((i) => [i.id, i])));
  return [...new Set([...da!.keys(), ...db!.keys()])].flatMap((id): Difference[] => {
    const [ia, ib] = [da!.get(id), db!.get(id)];
    if (ia && ib) return [];
    const i = (ia ?? ib)!;
    const nos = i.supporting.flatMap((e) => e.requestNo ?? []).slice(0, MAX_REFS);
    return [{ area: DiffArea.Diagnosis, what: `Diagnosis: ${i.headline}`, a: ia ? `raised (${ia.strength} evidence)` : 'not raised', b: ib ? `raised (${ib.strength} evidence)` : 'not raised', why: i.symptom, evidence: { a: ia ? nos : [], b: ib ? nos : [] } }];
  });
}

function environmentDifferences(a: Session, b: Session): Difference[] {
  const rows: [string, (s: Session) => string, string][] = [
    ['Opened as', (s) => s.input.kind, 'A page runs the site\'s player in Chrome; a manifest address is read by BitDog alone, with no player.'],
    ['Network limit', (s) => s.throttle?.map((t) => t.name).join(' → ') || 'none', 'A network limit set in BitDog slows every request in that capture.'],
    ['Extra headers sent', (s) => s.input.headerNames?.join(', ') || 'none', 'CDNs that check headers may answer differently.'],
    ['Packet capture', (s) => (s.packetCapture.available ? 'on' : 'off'), 'Round-trip, retransmit and loss figures exist only with a packet capture.'],
    ['Player', (s) => s.players.map((p) => p.name).join(', ') || 'not identified', 'A different player library makes different requests and buffering choices.'],
    ['Faults injected by BitDog', (s) => s.faults?.rules.filter((f) => f.used > 0).map(describeFault).join('; ') || 'none', 'Requests BitDog changed on purpose are left out of the segment comparison; what follows them is the player\'s reaction to a test.'],
    ['Session format', (s) => String(s.version), 'Recorded by different versions of BitDog: some fields may be missing in the older one.'],
  ];
  return rows.flatMap(([what, value, why]) => (value(a) === value(b) ? [] : [{ area: DiffArea.Environment, what, a: value(a), b: value(b), why, evidence: { a: [], b: [] } }]));
}

/** Two saved captures side by side: where they first part, then every difference that matters, most important first. Pure. */
export function compareSessions(a: ComparedSession, b: ComparedSession): SessionDiff {
  const [sa, sb] = [side(a), side(b)];
  const { by, pairs } = align(sa, sb);
  const differences = [
    ...segmentDifferences(sa, pairs), ...ladderDifferences(sa, sb), ...playlistDifferences(sa, sb), ...qoeDifferences(a, b), ...diagnosisDifferences(a, b), ...environmentDifferences(a.session, b.session),
  ].toSorted((x, y) => RANK.indexOf(x.area) - RANK.indexOf(y.area));
  return { alignedBy: by, alignedSegments: pairs.length, first: firstDivergence(pairs, sa.rung), differences, note: DIFF_NOTE };
}
