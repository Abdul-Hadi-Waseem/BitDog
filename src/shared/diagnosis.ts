import { byNo, type PlayerSample, type ServerStats, type StreamRequest } from './capture.ts';
import { BitrateCheck, bitrateFindings } from './bitrate.ts';
import { AV_LABEL, avOffsets, edgeSwitches, SwitchKind } from './changes.ts';
import { CacheResult, IncidentSource, RequestRole } from './constants.ts';
import { describeFault, type InjectedFault } from './faults.ts';
import { rangeKey } from './hls.ts';
import { findIssues, limitAt, Severity } from './issues.ts';
import { deliveryName } from './networks.ts';
import { PictureCheck, pictureFindings } from './picture.ts';
import { sessionQoe, stallCauses, type Stall } from './playback.ts';
import { MseEventKind, type Incident, type MseEvent, type Session } from './session.ts';
import { groupStreams, rungName, type StreamPlaylist } from './streams.ts';
import { TimingCheck, type Finding } from './timing.ts';
import { TrackKind } from './tracks.ts';

/** The five places a fault can sit, from the stream's source to the screen. */
export const Layer = { Origin: 'origin', Cdn: 'cdn', Network: 'network', Player: 'player', Drm: 'drm' } as const;
export type Layer = (typeof Layer)[keyof typeof Layer];
export const LAYER_NAMES: Readonly<Record<Layer, string>> = {
  [Layer.Origin]: 'Origin and packaging', [Layer.Cdn]: 'CDN delivery', [Layer.Network]: 'Client network', [Layer.Player]: 'Player and browser', [Layer.Drm]: 'DRM and entitlement',
};
/** How much the evidence supports a hypothesis. Not a probability: nothing here is validated against labelled incidents yet. */
export const Strength = { Strong: 'strong', Moderate: 'moderate', Weak: 'weak' } as const;
export type Strength = (typeof Strength)[keyof typeof Strength];
export const EvidenceKind = { Request: 'request', Finding: 'finding', Incident: 'incident', PlayerEvent: 'player-event', Sample: 'sample', Server: 'server', Mse: 'mse' } as const;
export type EvidenceKind = (typeof EvidenceKind)[keyof typeof EvidenceKind];
/** Who observed it: the browser itself (network, video element, MSE), the packet capture, BitDog reading the media, or a player adapter. */
export const EvidenceOrigin = { Browser: 'browser', Packets: 'packets', BitDog: 'bitdog', Adapter: 'adapter' } as const;
export type EvidenceOrigin = (typeof EvidenceOrigin)[keyof typeof EvidenceOrigin];
/** The dashboard section that shows each kind of evidence; requests open by number instead. */
export const EVIDENCE_SECTION: Readonly<Record<EvidenceKind, string | undefined>> = {
  [EvidenceKind.Request]: 'requests', [EvidenceKind.Finding]: 'timing', [EvidenceKind.Incident]: 'failures', [EvidenceKind.PlayerEvent]: 'player', [EvidenceKind.Sample]: 'player', [EvidenceKind.Server]: 'servers', [EvidenceKind.Mse]: undefined,
};
/** The rows of the decision matrix in docs/DIAGNOSIS.md that BitDog can check. */
export const Rule = {
  Refused: 'refused', PlaylistStalled: 'playlist-stalled', MediaFailed: 'media-failed', SlowFirstByte: 'slow-first-byte', LowThroughput: 'low-throughput',
  MissSlow: 'miss-slow', MediaTiming: 'media-timing', AppendFailed: 'append-failed', BufferFull: 'buffer-full', DecodeFailed: 'decode-failed', Licence: 'licence',
  Stall: 'stall', FramesStopped: 'frames-stopped', DroppedFrames: 'dropped-frames', Rendition: 'rendition', EdgeSwitch: 'edge-switch', Injected: 'injected', MediaQuality: 'media-quality',
} as const;
export type Rule = (typeof Rule)[keyof typeof Rule];

/** `at`: ms since the session started. `requestNo` opens that request. */
export type Evidence = { text: string; kind: EvidenceKind; origin: EvidenceOrigin; at?: number; requestNo?: number };
/** Why a layer is less likely: "Not a player issue: …". */
export type Clearing = { layer: Layer; text: string; evidence: Evidence[] };
export type Alternative = { layer: Layer; text: string };
export type DiagnosisIncident = {
  id: string; rule: Rule; severity: Severity; strength: Strength; layer: Layer;
  headline: string; symptom: string; supporting: Evidence[]; clearing: Clearing[]; alternatives: Alternative[]; next: string;
  /** ms since the session started. */
  from: number; to: number;
};
/** An engineer's question, answered from the evidence. */
export type Answer = { question: string; answer: string; evidence: Evidence[] };
/** `checked`: what was looked at, so a healthy result says what it rests on. */
export type Diagnosis = { incidents: DiagnosisIncident[]; answers: Answer[]; checked: string[] };
export type DiagnosisInput = { session: Session; requests: StreamRequest[]; samples: PlayerSample[] };

const SLOW_FIRST_BYTE_MS = 1000;
const SLOW_SHARE = 0.2;
const MISS_FACTOR = 2;
const MISS_SLOW_MS = 300;
const MIN_PER_CACHE = 2;
const LOOK_BACK_MS = 30_000;
const HIGH_RTT_MS = 150;
const LOW_BUFFER_S = 1;
const FROZEN_SAMPLES = 3;
const DROPPED_SHARE = 0.1;
const MIN_FRAMES = 250;
const MAX_EVIDENCE = 5;
/** Cache MISSes in a row after an edge switch that count as a burst. */
const MISS_BURST = 3;
const ABORTED = 'net::ERR_ABORTED';
const MEDIA: ReadonlySet<string> = new Set([RequestRole.Segment, RequestRole.Part, RequestRole.Init, RequestRole.Key]);
const MALFORMED: ReadonlySet<string> = new Set(['Cannot be decoded', 'No keyframe at the start', 'Resolution differs', 'Frame rate differs', 'Above the declared bitrate', 'Duration differs']);
/** Query parameters that carry an expiry time in seconds since 1970, in signed addresses of any CDN. */
const EXPIRY = /(?:^|[?&~])(?:exp|expires|expiry|e)=(\d{10})\b/i;
const SIGNED = /[?&](?:token|sig|signature|hdnts|policy|key-pair-id|hmac|auth|st)=/i;
/** Decoder and demuxer errors, as the video element (MEDIA_ERR_DECODE) and Chrome's media log (PIPELINE_ERROR_DECODE, DEMUXER_ERROR_*, CHUNK_DEMUXER_ERROR_*) name them. */
const DECODE_ERROR = /DECOD|DEMUX|SRC_NOT_SUPPORTED/i;
const PIPELINE_NETWORK = /NETWORK/i;
const REQUEST_ID = /request-id|ray|cf-id|trace-id|x-served-by|x-cache/i;

const s = (ms: number) => `${Number((ms / 1000).toFixed(1))} s`;
const msText = (ms: number) => `${Math.round(ms).toLocaleString()} ms`;
const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted.length ? (sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2 : 0;
};
const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
const failure = (r: StreamRequest) => (r.error && r.error !== ABORTED ? r.error : (r.status ?? 0) >= 400 ? `HTTP ${r.status}` : undefined);
const mbps = (r: StreamRequest) => (r.bytes && r.timing.download ? (r.bytes * 8) / r.timing.download / 1000 : undefined);

type Ctx = DiagnosisInput & {
  start: number; player: StreamRequest[]; playlists: Map<string, StreamPlaylist>; servers: Map<string, ServerStats>;
  rung: (r: StreamRequest) => string; limit: (at: number) => string | undefined; time: (iso: string) => number;
};

/** The session's faults as hypotheses per layer, each with the evidence for it and against the other layers. Pure. */
export function diagnose(input: DiagnosisInput): Diagnosis {
  const { requests } = input;
  // Requests BitDog's own fault injection changed are left out of every delivery verdict, like the browser's reports of them.
  const injectedUrls = new Set(input.session.faults?.injected.map((f) => rangeKey(f.url, f.range)));
  const session = { ...input.session, incidents: input.session.incidents.filter((i) => !(i.source === IncidentSource.Network && i.url && injectedUrls.has(rangeKey(i.url, i.range)))) };
  const playlists = new Map(groupStreams(session).flatMap((x) => x.playlists).flatMap((p) => (p.document ? [[p.document.id, p] as const] : [])));
  const start = Date.parse(session.startedAt);
  const c: Ctx = {
    ...input, session, start, playlists, servers: new Map(session.servers.map((x) => [x.server, x])),
    player: requests.filter((r) => !r.fetchedBy && !r.injected),
    rung: (r) => { const p = r.documentId ? playlists.get(r.documentId) : undefined; return p ? rungName(p) : ''; },
    limit: (at) => limitAt(session.throttle, at), time: (iso) => Date.parse(iso) - start,
  };
  const incidents = [
    ...refused(c), ...playlistStalled(c), ...mediaFailed(c), ...slowFirstByte(c), ...lowThroughput(c), ...missSlow(c), ...mediaTiming(c), ...mediaQuality(c),
    ...appendFailed(c), ...endedWithError(c), ...decodeFailed(c), ...licence(c), ...stalls(c), ...framesStopped(c), ...rendition(c), ...edgeSwitch(c), ...injected(c),
  ].toSorted((a, b) => Number(a.severity !== Severity.Error) - Number(b.severity !== Severity.Error) || b.to - a.to);
  return { incidents, answers: [slowest(c), stuckAtRung(c), behindLive(c), avTimestamps(c)].flatMap((a) => a ?? []), checked: checked(c) };
}

function fromRequest(c: Ctx, r: StreamRequest, text: string): Evidence {
  return { kind: EvidenceKind.Request, origin: EvidenceOrigin.Browser, at: r.at, requestNo: r.no, text: `#${r.no} ${[c.rung(r), r.role, r.sequence === undefined ? '' : `seq ${r.sequence}`].filter(Boolean).join(' ')}: ${text}` };
}
const fromFinding = (f: Pick<Finding, 'at' | 'requestNo' | 'rung' | 'measured'> & { check: string }): Evidence => ({ kind: EvidenceKind.Finding, origin: EvidenceOrigin.BitDog, at: f.at, requestNo: f.requestNo, text: `${f.check}${f.rung ? ` (${f.rung})` : ''}: ${f.measured}` });
const fromIncident = (c: Ctx, i: Incident): Evidence => ({ kind: EvidenceKind.Incident, origin: EvidenceOrigin.Browser, at: c.time(i.firstAt), text: `${i.message}${i.count > 1 ? ` (${i.count}×)` : ''}` });
const fromMse = (e: MseEvent): Evidence => ({
  kind: EvidenceKind.Mse, origin: EvidenceOrigin.Browser, at: e.at,
  text: `MSE ${e.kind} at ${s(e.at)}${e.mime ? ` on ${e.mime}` : ''}${e.bytes ? `, ${e.bytes.toLocaleString()} bytes` : ''}${e.message ? `: ${e.message}` : ''}`,
});
const fromServer = (text: string): Evidence => ({ kind: EvidenceKind.Server, origin: EvidenceOrigin.Packets, text });
const fromFault = (c: Ctx, f: InjectedFault): Evidence => {
  const r = c.requests.filter((x) => x.injected === f.ruleId && isFaulted(x, f)).toSorted((a, b) => Math.abs(a.at - f.at) - Math.abs(b.at - f.at))[0];
  return { kind: EvidenceKind.Request, origin: EvidenceOrigin.BitDog, at: f.at, requestNo: r?.no, text: `BitDog injected ${f.what} at ${s(f.at)} on ${[f.rung, f.role, f.sequence === undefined ? '' : `seq ${f.sequence}`].filter(Boolean).join(' ')}` };
};
/** The request a fault changed: the same address and, for a file cut into segments, the same byte range. */
const isFaulted = (r: StreamRequest, f: InjectedFault) => rangeKey(r.url, r.requestHeaders.range) === rangeKey(f.url, f.range);
const fromStall = (stall: Stall): Evidence => ({ kind: EvidenceKind.PlayerEvent, origin: EvidenceOrigin.Browser, at: stall.start, text: `Waited at ${s(stall.start)} for ${s(stall.end - stall.start)}${stall.ongoing ? ', still waiting' : ''}, playhead ${stall.position.toFixed(1)} s` });

function incident(rule: Rule, key: string, fields: Omit<DiagnosisIncident, 'id' | 'rule' | 'from' | 'to' | 'supporting'> & { supporting: Evidence[] }): DiagnosisIncident {
  const times = fields.supporting.flatMap((e) => e.at ?? []);
  return { id: `${rule}:${key}`, rule, ...fields, supporting: fields.supporting.slice(0, MAX_EVIDENCE * 2), from: Math.min(...times, Infinity), to: Math.max(...times, -Infinity) };
}

const notPlayer = (text: string, evidence: Evidence[] = []): Clearing => ({ layer: Layer.Player, text: `Not a player issue: ${text}`, evidence });
/** What BitDog injected on purpose clears every delivery layer. */
const injectedClears = (evidence: Evidence[]): Clearing[] => [Layer.Cdn, Layer.Origin, Layer.Network].map((layer) => ({ layer, text: 'BitDog injected this; not a CDN, origin or network fault.', evidence }));
/** A verdict on what followed a fault BitDog injected in the LOOK_BACK_MS before `at`: the player's reaction to a test. */
function afterInjected(c: Ctx, at: number, found: DiagnosisIncident): DiagnosisIncident {
  const faults = (c.session.faults?.injected ?? []).filter((f) => f.at <= at && f.at >= at - LOOK_BACK_MS);
  if (!faults.length) return found;
  const evidence = faults.slice(-MAX_EVIDENCE).map((f) => fromFault(c, f));
  return {
    ...found, severity: Severity.Warning, layer: Layer.Player, headline: `${found.headline}, after a fault BitDog injected on purpose`,
    supporting: [...found.supporting, ...evidence], clearing: [...found.clearing, ...injectedClears(evidence)],
  };
}
/** A request that got no answer at all (no HTTP status): the connection first, the edge second. Shared so every rule says the same. */
const NO_ANSWER = { layer: Layer.Network, alternative: { layer: Layer.Cdn, text: 'The edge reset or dropped the connection.' } } as const;

/** Segments around a moment arrived, and fast: the CDN and the network delivered. */
function deliveryClears(c: Ctx, at: number): Clearing[] {
  const near = c.player.filter((r) => (r.role === RequestRole.Segment || r.role === RequestRole.Part) && r.at >= at - LOOK_BACK_MS && r.at <= at);
  const ok = near.filter((r) => !failure(r) && r.status !== undefined);
  const speed = median(ok.flatMap((r) => (r.duration && r.timing.total ? [(r.duration * 1000) / r.timing.total] : [])));
  if (!ok.length || near.some((r) => failure(r)) || (speed && speed < 1)) return [];
  const text = `the ${plural(ok.length, 'segment')} fetched in the ${LOOK_BACK_MS / 1000} s before arrived with HTTP 2xx${speed ? ` at a median ${speed.toFixed(1)}× real time` : ''}.`;
  const evidence = ok.slice(-3).map((r) => fromRequest(c, r, `HTTP ${r.status} in ${msText(r.timing.total ?? 0)}`));
  return [{ layer: Layer.Cdn, text: `Not a CDN issue: ${text}`, evidence }, { layer: Layer.Network, text: `Not the network: ${text}`, evidence }];
}

/** What the packet capture says about the route to these requests' servers. */
function route(c: Ctx, list: StreamRequest[]): { supports?: Evidence; clears?: Clearing } {
  const stats = [...new Set(list.flatMap((r) => r.server ?? []))].flatMap((x) => c.servers.get(x) ?? []).filter((x) => x.rttSamples > 0);
  const bad = stats.find((x) => x.retransmits + x.lost > 0 || (x.rttMedian ?? 0) > HIGH_RTT_MS);
  if (bad) return { supports: fromServer(`Route to ${bad.server}: round trip ${msText(bad.rttMedian ?? 0)} median, ${bad.retransmits} retransmits, ${bad.lost} lost`) };
  const good = stats[0];
  return good ? { clears: { layer: Layer.Network, text: `Not the local route: round trip to ${good.server} was ${msText(good.rttMedian ?? 0)} with no retransmits or loss.`, evidence: [fromServer(`${good.server}: ${good.rttSamples} round trips measured`)] } } : {};
}

/** Manifest or playlist refused: an expired signed address, CDN policy, or the origin. */
function refused(c: Ctx): DiagnosisIncident[] {
  const list = c.player.filter((r) => (r.role === RequestRole.Manifest || r.role === RequestRole.Playlist) && [401, 403, 410].includes(r.status ?? 0));
  const first = list[0];
  if (!first) return [];
  // URLSearchParams decodes without throwing on a broken % sequence, which decodeURIComponent would.
  const query = [...new URLSearchParams(new URL(first.url).search)].map((pair) => pair.join('=')).join('&');
  const expiry = Number(EXPIRY.exec(query)?.[1]);
  const expired = expiry && expiry * 1000 < c.start + first.at ? expiry : undefined;
  const earlier = c.player.find((r) => r.documentId && r.documentId === first.documentId && r.status === 200 && r.at < first.at);
  const by = deliveryName(first, c.session.networks) ?? first.responseHeaders.server;
  const supporting = [
    ...list.slice(0, MAX_EVIDENCE).map((r) => fromRequest(c, r, `HTTP ${r.status}${by ? ` from ${by}` : ''}`)),
    ...(expired ? [fromRequest(c, first, `the address says it expired at ${new Date(expired * 1000).toISOString()}, ${s(c.start + first.at - expired * 1000)} before it was asked for`)] : []),
    ...(earlier ? [fromRequest(c, earlier, 'the same playlist loaded fine earlier, then was refused: typical of a token or session that ran out')] : []),
  ];
  const signed = Boolean(expiry) || SIGNED.test(first.url);
  // Keyed by what stays the same from one capture to the next, so a comparison matches the same verdict.
  return [incident(Rule.Refused, c.rung(first) || first.role, {
    severity: Severity.Error, layer: signed ? Layer.Drm : Layer.Cdn, strength: expired ? Strength.Strong : earlier || signed ? Strength.Moderate : Strength.Weak,
    headline: `The ${first.role} was refused (HTTP ${first.status})${list.length > 1 ? `, ${list.length} times` : ''}${expired ? ': its signed address had expired' : ''}`,
    symptom: first.role === RequestRole.Manifest ? 'Playback cannot start.' : 'The player loses this rung; a live stream stops when its buffer runs out.',
    supporting,
    clearing: [notPlayer('the server refused the request before any media reached the player.'), { layer: Layer.Network, text: `Not the network: the server answered (HTTP ${first.status}), so the connection worked.`, evidence: [] }],
    alternatives: [
      ...(signed ? [{ layer: Layer.Cdn, text: 'A CDN access rule (country, referrer or IP) refused it, not the token.' }] : [{ layer: Layer.Drm, text: 'An expired or missing token or login.' }]),
      { layer: Layer.Origin, text: 'The origin itself refused it and the CDN passed the answer on.' },
    ],
    next: 'Check the token or signed-address lifetime, then the CDN access rules (country, referrer, IP) for this address; ask the origin directly to see whether it refuses too.',
  })];
}

/** A live playlist kept being reloaded but listed nothing new: the encoder, packager or a stale cache. */
function playlistStalled(c: Ctx): DiagnosisIncident[] {
  const found = c.session.timing.findings.filter((f) => f.check === TimingCheck.Stalled);
  if (!found.length) return [];
  const loads = found.flatMap((f) => byNo(c.requests, f.requestNo ?? 0) ?? []);
  const cached = loads.find((r) => r.cdn.cache === CacheResult.Hit || Number(r.responseHeaders.age) > 0);
  const rungs = new Set(found.map((f) => f.rung));
  const all = new Set([...c.playlists.values()].filter((p) => p.document?.playerLoads).map(rungName));
  const limit = c.limit(found[0]!.at);
  return [incident(Rule.PlaylistStalled, [...rungs].join(), {
    severity: limit ? Severity.Warning : Severity.Error, layer: cached ? Layer.Cdn : Layer.Origin,
    strength: limit ? Strength.Weak : rungs.size > 1 || (all.size > 0 && rungs.size >= all.size) ? Strength.Strong : Strength.Moderate,
    headline: `The live playlist stopped advancing${rungs.size > 1 ? ` in ${rungs.size} rungs` : ` (${[...rungs][0]})`}: ${found[0]!.measured}`,
    symptom: 'Live viewers run out of buffer and stall.',
    supporting: [
      ...found.map(fromFinding),
      ...(cached ? [fromRequest(c, cached, `the unchanged playlist came from the CDN cache (${cached.cdn.cacheFrom ?? 'age'}: ${cached.responseHeaders[cached.cdn.cacheFrom ?? 'age']})`)] : []),
    ],
    clearing: [
      notPlayer('the player kept reloading the playlist, but the server listed no new segment.', loads.slice(0, 3).map((r) => fromRequest(c, r, `HTTP ${r.status}, nothing new`))),
      ...(limit ? [] : [{ layer: Layer.Network, text: 'Not the network: the reloads came back with HTTP 200.', evidence: [] }]),
    ],
    alternatives: [
      cached ? { layer: Layer.Origin, text: 'The packager stopped and the CDN only repeats its last copy.' } : { layer: Layer.Cdn, text: 'The CDN serves a stale cached copy of the playlist.' },
      ...(limit ? [{ layer: Layer.Network, text: `BitDog's own limit (${limit}) slowed the reloads.` }] : []),
    ],
    next: 'Check the encoder and packager, then ask the origin for the playlist directly (bypassing the CDN) to see whether it advances there.',
  })];
}

/** Hints in one failed response about who produced the error. */
function errorHints(r: StreamRequest): string[] {
  const h = r.responseHeaders;
  const type = h['content-type'] ?? '';
  return [
    r.cdn.cache === CacheResult.Miss ? `${r.cdn.cacheFrom} says MISS: the CDN asked the origin, so the error most likely came from there` : '',
    r.cdn.cache === CacheResult.Hit || Number(h.age) > 0 ? `served from the CDN cache${h.age ? ` (age ${h.age} s)` : ''}: the CDN stored an error` : '',
    r.status === 502 || r.status === 504 ? `HTTP ${r.status} is what an edge returns when the server behind it does not answer, or answers badly` : '',
    /text\/html/i.test(type) ? `the body is an HTML page${r.bytes ? ` (${r.bytes.toLocaleString()} bytes)` : ''}, an error page rather than media` : r.bytes === 0 ? 'the body was empty' : '',
    h.via ? `via: ${h.via}` : '', h.server ? `server: ${h.server}` : '',
  ].filter(Boolean);
}

/** Media requests that failed, by kind of failure. */
function mediaFailed(c: Ctx): DiagnosisIncident[] {
  const failed = c.player.filter((r) => MEDIA.has(r.role) && failure(r));
  const groups = Map.groupBy(failed, (r) => (r.status === undefined ? (c.limit(r.at) ? 'limited' : 'none') : r.status >= 500 ? '5xx' : r.status === 401 || r.status === 403 ? 'refused' : 'missing'));
  return [...groups].map(([group, list]) => {
    const first = list[0]!;
    const hints = list.flatMap(errorHints);
    const supporting = list.slice(0, MAX_EVIDENCE).map((r) => fromRequest(c, r, [failure(r)!, ...errorHints(r)].join('; ')));
    const ids = Object.entries(first.responseHeaders).filter(([name]) => REQUEST_ID.test(name)).map(([name, value]) => `${name}: ${value}`);
    const what = `${plural(list.length, `${first.role} request`)}`;
    const answered: Clearing[] = first.status === undefined ? [] : [
      notPlayer(`the server answered HTTP ${first.status}; the player never got the media.`),
      { layer: Layer.Network, text: `Not the local network: the server answered (HTTP ${first.status}), so the connection worked.`, evidence: [] },
    ];
    const next = `Look these requests up in the CDN edge logs${ids.length ? ` (${ids.slice(0, 2).join(', ')})` : ''}, then check origin errors at the same times.`;
    if (group === '5xx') {
      const cachedError = list.some((r) => r.cdn.cache === CacheResult.Hit || Number(r.responseHeaders.age) > 0);
      const towardOrigin = list.some((r) => r.cdn.cache === CacheResult.Miss || r.status === 502 || r.status === 504) || !list.some((r) => deliveryName(r, c.session.networks) || r.responseHeaders.via);
      return incident(Rule.MediaFailed, group, {
        severity: Severity.Error, layer: cachedError || !towardOrigin ? Layer.Cdn : Layer.Origin, strength: list.length >= 3 || hints.length ? Strength.Moderate : Strength.Weak,
        headline: `${what} failed with a server error (HTTP ${[...new Set(list.map((r) => r.status))].join(', ')}) on this route`,
        symptom: 'The player retries, switches rung or skips; viewers see a stall if it keeps happening.', supporting, clearing: answered,
        alternatives: [cachedError || !towardOrigin ? { layer: Layer.Origin, text: 'The origin failed and the edge passed its error on.' } : { layer: Layer.Cdn, text: 'The edge itself failed, or could not reach the origin.' }],
        next: `${next} Compare with a request straight to the origin.`,
      });
    }
    if (group === 'limited') {
      return incident(Rule.MediaFailed, group, {
        severity: Severity.Warning, layer: Layer.Network, strength: Strength.Weak,
        headline: `${what} got no answer under BitDog's own network limit (${c.limit(first.at)}) (${[...new Set(list.map((r) => r.error))].join(', ')})`,
        symptom: 'The player retries or stalls.', supporting,
        clearing: [{ layer: Layer.Cdn, text: 'Not counted against the CDN or the network: these requests ran under BitDog\'s own limit.', evidence: [] }], alternatives: [NO_ANSWER.alternative],
        next: 'Lift the limit in the toolbar and watch whether these requests still fail.',
      });
    }
    if (group === 'none') {
      const hosts = new Set(list.map((r) => new URL(r.url).host));
      const { supports, clears } = route(c, list);
      return incident(Rule.MediaFailed, group, {
        severity: Severity.Error, layer: NO_ANSWER.layer, strength: hosts.size > 1 || supports ? Strength.Moderate : Strength.Weak,
        headline: `${what} got no answer (${[...new Set(list.map((r) => r.error))].join(', ')})`,
        symptom: 'The player retries or stalls.', supporting: [...supporting, ...(supports ? [supports] : []), ...(hosts.size > 1 ? [{ kind: EvidenceKind.Request, origin: EvidenceOrigin.Browser, text: `failures on ${hosts.size} different hosts, which points at this machine's connection` }] : [])],
        clearing: clears ? [clears] : [], alternatives: [NO_ANSWER.alternative],
        next: 'Check DNS, the connection and any proxy or VPN on this machine; compare with another network.',
      });
    }
    return incident(Rule.MediaFailed, group, {
      severity: Severity.Error, layer: group === 'refused' ? Layer.Drm : Layer.Origin, strength: list.length >= 3 ? Strength.Moderate : Strength.Weak,
      headline: group === 'refused' ? `${what} refused (HTTP ${first.status})` : `${what} not found (HTTP ${first.status})`,
      symptom: 'The player skips this media or stalls.', supporting, clearing: answered,
      alternatives: group === 'refused'
        ? [{ layer: Layer.Cdn, text: 'A CDN access rule refused it.' }]
        : [{ layer: Layer.Cdn, text: 'The CDN cached a "not found" from before the segment was uploaded.' }, { layer: Layer.Player, text: 'The player asked too late, after the segment left the live window.' }],
      next: group === 'refused' ? 'Check the token or signed-address lifetime for media, and the CDN access rules.' : `${next} Check whether the packager uploads segments before listing them.`,
    });
  });
}

/** Requests the network could be blamed for: the player's own, not held open on purpose, not under BitDog's own limit. */
function measurable(c: Ctx): { counted: StreamRequest[]; limited: StreamRequest[] } {
  const timed = c.player.filter((r) => r.timing.firstByte !== undefined && !failure(r) && r.role !== RequestRole.Part && !/[?&]_HLS_(msn|part)=/.test(r.url) && r.role !== RequestRole.Licence);
  return { counted: timed.filter((r) => !c.limit(r.at)), limited: timed.filter((r) => c.limit(r.at)) };
}

const limitedClearing = (c: Ctx, limited: StreamRequest[]): Clearing[] => (limited.length ? [{
  layer: Layer.Cdn, text: `Not counted against the CDN: ${plural(limited.length, 'request')} ran under BitDog's own network limit (${c.limit(limited[0]!.at)}).`, evidence: [fromRequest(c, limited[0]!, 'under BitDog\'s limit')],
}] : []);

function slowFirstByte(c: Ctx): DiagnosisIncident[] {
  const { counted, limited } = measurable(c);
  const slow = counted.filter((r) => r.timing.firstByte! > SLOW_FIRST_BYTE_MS);
  if (slow.length < 3 || slow.length / counted.length < SLOW_SHARE) return [];
  // Explained by cache misses alone: the MISS-slow rule says so instead.
  if (slow.filter((r) => r.cdn.cache === CacheResult.Miss).length >= slow.length * 0.8 && missSlow(c).length) return [];
  const hosts = new Set(slow.map((r) => new URL(r.url).host));
  const { supports, clears } = route(c, slow);
  const wait = median(slow.map((r) => r.timing.firstByte!));
  return [incident(Rule.SlowFirstByte, 'all', {
    severity: Severity.Warning, layer: supports ? Layer.Network : Layer.Cdn, strength: slow.length >= 5 && slow.length / counted.length >= 0.3 ? Strength.Moderate : Strength.Weak,
    headline: `${plural(slow.length, 'request')} of ${counted.length.toLocaleString()} waited over ${msText(SLOW_FIRST_BYTE_MS)} for the first byte (median ${msText(wait)}) on this route`,
    symptom: 'Segments arrive late; the buffer shrinks and the player may drop a rung.',
    supporting: [
      ...slow.toSorted((a, b) => b.timing.firstByte! - a.timing.firstByte!).slice(0, MAX_EVIDENCE).map((r) => fromRequest(c, r, `first byte after ${msText(r.timing.firstByte!)}, cache ${r.cdn.cache}`)),
      ...(supports ? [supports] : []),
      ...(hosts.size > 1 ? [{ kind: EvidenceKind.Request, origin: EvidenceOrigin.Browser, text: `slow on ${hosts.size} different hosts` } as Evidence] : []),
    ],
    clearing: [notPlayer('the wait happens before any byte reaches the browser.'), ...(clears ? [clears] : []), ...limitedClearing(c, limited)],
    alternatives: [{ layer: Layer.Origin, text: 'The CDN waits for the origin on each request.' }, ...(supports ? [{ layer: Layer.Cdn, text: 'The edge itself is slow to answer.' }] : [{ layer: Layer.Network, text: 'Routing between this machine and the edge.' }])],
    next: 'Compare first-byte times of cache HITs and MISSes in Requests (filter cache:miss), and check the edge and origin response times in the CDN logs.',
  })];
}

function lowThroughput(c: Ctx): DiagnosisIncident[] {
  const { counted, limited } = measurable(c);
  const slow = counted.filter((r) => r.role === RequestRole.Segment && r.duration && (r.timing.total ?? 0) > r.duration * 1000 && r.timing.firstByte! <= SLOW_FIRST_BYTE_MS);
  if (slow.length < 2) return [];
  const hosts = new Set(slow.map((r) => new URL(r.url).host));
  const { supports, clears } = route(c, slow);
  return [incident(Rule.LowThroughput, 'all', {
    severity: Severity.Error, layer: Layer.Network, strength: slow.length >= 3 && (supports || hosts.size > 1) ? Strength.Moderate : Strength.Weak,
    headline: `${plural(slow.length, 'segment')} downloaded slower than real time although the server answered quickly`,
    symptom: 'The buffer drains; the player drops to a lower rung or stalls.',
    supporting: [
      ...slow.slice(-MAX_EVIDENCE).map((r) => {
        const bandwidth = r.documentId ? c.playlists.get(r.documentId)?.variant?.bandwidth : undefined;
        return fromRequest(c, r, `first byte ${msText(r.timing.firstByte!)}, then ${msText(r.timing.download ?? 0)} downloading${mbps(r) ? ` at ${mbps(r)!.toFixed(1)} Mbps` : ''}${bandwidth ? ` for a rung declared at ${(bandwidth / 1e6).toFixed(1)} Mbps` : ''}`);
      }),
      ...(supports ? [supports] : []),
    ],
    clearing: [notPlayer('the bytes themselves came in slowly.'), ...limitedClearing(c, limited)],
    alternatives: [{ layer: Layer.Cdn, text: clears ? 'The route looks clean in the packet capture, so the edge may be sending slowly.' : 'The edge may be sending slowly.' }],
    next: 'Run a speed test from this machine and compare with another network; check packet loss in Servers.',
  })];
}

/** Per rung: cache misses wait far longer than hits, so the origin fetch is the slow part. */
function missSlow(c: Ctx): DiagnosisIncident[] {
  const { counted } = measurable(c);
  const byRung = Map.groupBy(counted.filter((r) => r.role === RequestRole.Segment && r.cdn.cache !== CacheResult.Unknown), (r) => c.rung(r));
  const rows = [...byRung].flatMap(([rung, list]) => {
    const [hits, misses] = [list.filter((r) => r.cdn.cache === CacheResult.Hit), list.filter((r) => r.cdn.cache === CacheResult.Miss)];
    const [hit, miss] = [median(hits.map((r) => r.timing.firstByte!)), median(misses.map((r) => r.timing.firstByte!))];
    return hits.length >= MIN_PER_CACHE && misses.length >= MIN_PER_CACHE && miss > hit * MISS_FACTOR && miss > MISS_SLOW_MS ? [{ rung, hits, misses, hit, miss }] : [];
  });
  if (!rows.length) return [];
  return [incident(Rule.MissSlow, rows.map((x) => x.rung).join(), {
    severity: Severity.Warning, layer: Layer.Origin, strength: rows.some((x) => x.hits.length >= 5 && x.misses.length >= 5) ? Strength.Strong : Strength.Moderate,
    headline: `Cache misses wait ${msText(rows[0]!.miss)} for the first byte, hits ${msText(rows[0]!.hit)}${rows[0]!.rung ? ` (${rows[0]!.rung})` : ''}: fetching from the origin is the slow part`,
    symptom: 'Segments that miss the cache arrive late; with a low hit ratio the buffer shrinks.',
    supporting: rows.flatMap((x) => [
      { kind: EvidenceKind.Request, origin: EvidenceOrigin.Browser, text: `${x.rung || 'segments'}: MISS median ${msText(x.miss)} over ${x.misses.length}, HIT median ${msText(x.hit)} over ${x.hits.length}, hit ratio ${Math.round((x.hits.length / (x.hits.length + x.misses.length)) * 100)}%` } as Evidence,
      ...x.misses.toSorted((a, b) => b.timing.firstByte! - a.timing.firstByte!).slice(0, 2).map((r) => fromRequest(c, r, `MISS, first byte ${msText(r.timing.firstByte!)}`)),
    ]),
    clearing: [{ layer: Layer.Network, text: 'Not the network: hits from the same edge arrive quickly.', evidence: rows[0]!.hits.slice(0, 2).map((r) => fromRequest(c, r, `HIT, first byte ${msText(r.timing.firstByte!)}`)) }, notPlayer('the delay is before the first byte.')],
    alternatives: [{ layer: Layer.Cdn, text: 'Cache behaviour: a short TTL or a cache key that varies (query tokens) keeps the hit ratio low.' }],
    next: 'Check origin response times and the cache TTL and cache key for segments (do tokens in the query split the cache?).',
  })];
}

const TIMING_LAYER: Partial<Record<TimingCheck, { layer: Layer; strength: Strength; next: string }>> = {
  [TimingCheck.CutAudioFrame]: { layer: Layer.Origin, strength: Strength.Strong, next: 'Check how the packager or transcoder writes the last audio frame of each segment (its duration in the trun box).' },
  [TimingCheck.TimestampGap]: { layer: Layer.Origin, strength: Strength.Strong, next: 'Check the encoder output for dropped frames and the packager for timestamp rewriting at this point.' },
  [TimingCheck.Overlap]: { layer: Layer.Origin, strength: Strength.Moderate, next: 'Check how the packager cuts segments: the same media is written into two.' },
  [TimingCheck.Drift]: { layer: Layer.Origin, strength: Strength.Moderate, next: 'Check the packager\'s PROGRAM-DATE-TIME source against the media timestamps.' },
  [TimingCheck.Misaligned]: { layer: Layer.Origin, strength: Strength.Moderate, next: 'Encode every rung with the same keyframe schedule (a fixed GOP, scene-cut detection off).' },
  [TimingCheck.SequenceGap]: { layer: Layer.Player, strength: Strength.Weak, next: 'Compare the player\'s reload interval with the target duration, and the window length with how late it reloads.' },
};

/** Timing faults BitDog found in the media itself. */
function mediaTiming(c: Ctx): DiagnosisIncident[] {
  // Info findings explain themselves away: BitDog's own reloads, or a gap the viewer caused by seeking.
  return [...Map.groupBy(c.session.timing.findings.filter((f) => TIMING_LAYER[f.check] && f.severity !== Severity.Info), (f) => f.check)].map(([check, list]) => {
    const { layer, strength, next } = TIMING_LAYER[check]!;
    const limit = check === TimingCheck.SequenceGap ? c.limit(list[0]!.at) : undefined;
    const inMedia = layer === Layer.Origin;
    return incident(Rule.MediaTiming, check, {
      severity: list.some((f) => f.severity === Severity.Error) ? Severity.Error : Severity.Warning, layer: limit ? Layer.Network : layer, strength,
      headline: `${check}${list.length > 1 ? `, ${list.length} times` : ''}${limit ? ` under BitDog's own limit (${limit})` : ''}: ${list[0]!.measured}`, symptom: list[0]!.meaning, supporting: list.slice(0, MAX_EVIDENCE * 2).map(fromFinding),
      clearing: inMedia ? [
        { layer: Layer.Cdn, text: 'Not a delivery issue: the segments arrived; the fault is inside the media.', evidence: [] },
        notPlayer('BitDog found it by reading the segments, without any player.'),
      ] : [],
      alternatives: limit ? [{ layer: Layer.Player, text: 'The player reloads too slowly for the live window, limit or not.' }] : check === TimingCheck.SequenceGap ? [{ layer: Layer.Origin, text: 'The live window is too short for the reload interval.' }, { layer: Layer.Network, text: 'Slow reloads.' }] : [],
      next,
    });
  });
}

const QUALITY_RULE: Record<BitrateCheck | PictureCheck, { strength: Strength; next: string }> = {
  [BitrateCheck.BppHigh]: { strength: Strength.Weak, next: 'Compare this rung\'s encoder bitrate with its resolution and frame rate: it may spend bits the picture cannot show.' },
  [BitrateCheck.BppLow]: { strength: Strength.Weak, next: 'Raise this rung\'s bitrate or lower its resolution: it is likely soft.' },
  [BitrateCheck.CloseStep]: { strength: Strength.Weak, next: 'Spread the ladder\'s bitrates further apart, or drop one of the two rungs.' },
  [BitrateCheck.BigJump]: { strength: Strength.Weak, next: 'Add a rung between the two, so players are not forced into a big drop or climb.' },
  [BitrateCheck.Spike]: { strength: Strength.Moderate, next: 'Cap the encoder\'s peak (VBV maxrate and buffer size) for this rung.' },
  [BitrateCheck.KeyframeCost]: { strength: Strength.Weak, next: 'Check the keyframe interval and keyframe quality settings.' },
  [PictureCheck.Black]: { strength: Strength.Strong, next: 'Check the source feed and the encoder input at these times.' },
  [PictureCheck.Frozen]: { strength: Strength.Strong, next: 'Check the source feed and the encoder input at these times.' },
  [PictureCheck.Silent]: { strength: Strength.Strong, next: 'Check the audio input and mix at these times.' },
  [PictureCheck.NotSharper]: { strength: Strength.Moderate, next: 'Check this rung\'s encoder settings: it may be scaled up from a lower resolution or starved of bits.' },
  [PictureCheck.Blockier]: { strength: Strength.Weak, next: 'Compare the two rungs\' encoder settings.' },
  [PictureCheck.BlurRise]: { strength: Strength.Weak, next: 'Compare these segments with the rung\'s others: a scene change or the encoder starving.' },
  [PictureCheck.BlockRise]: { strength: Strength.Weak, next: 'Compare these segments with the rung\'s others: a scene change or the encoder starving.' },
  [PictureCheck.QualityDrop]: { strength: Strength.Weak, next: 'Compare these segments with the rung\'s others: a scene change or the encoder starving.' },
  [PictureCheck.QualityNotBetter]: { strength: Strength.Weak, next: 'Compare these sequences frame by frame across rungs; if the higher rung looks no better, check its encoder settings or source resolution.' },
};

/** What the segments' bitrate and picture show about the encode, read by BitDog from the media itself. */
function mediaQuality(c: Ctx): DiagnosisIncident[] {
  const rungOf = (id: string | undefined) => { const p = id ? c.playlists.get(id) : undefined; return p ? rungName(p) : ''; };
  const findings = [...groupStreams(c.session).flatMap((x) => bitrateFindings(c.requests, x)), ...pictureFindings({ requests: c.requests, rungOf })];
  return [...Map.groupBy(findings.filter((f) => f.severity !== Severity.Info), (f) => f.check)].map(([check, list]) => {
    const { strength, next } = QUALITY_RULE[check];
    const rungs = [...new Set(list.map((f) => f.rung).filter(Boolean))];
    return incident(Rule.MediaQuality, check, {
      severity: list.some((f) => f.severity === Severity.Error) ? Severity.Error : Severity.Warning, layer: Layer.Origin, strength,
      headline: `${check}${rungs.length ? ` (${rungs.join(', ')})` : ''}${list.length > 1 ? `, ${list.length} times` : ''}: ${list[0]!.measured}`,
      symptom: list[0]!.meaning, supporting: list.slice(0, MAX_EVIDENCE * 2).map(fromFinding),
      clearing: [
        { layer: Layer.Cdn, text: 'Not a delivery issue: the segments arrived; this is inside the media.', evidence: [] },
        notPlayer('BitDog found it by reading the segments, without any player.'),
      ],
      alternatives: [], next,
    });
  });
}

/** MSE refused what the player appended while the downloads themselves were fine. */
function appendFailed(c: Ctx): DiagnosisIncident[] {
  const events = c.session.mse?.events ?? [];
  const quota = events.filter((e) => e.kind === MseEventKind.AppendRefused && /QuotaExceeded/i.test(e.message ?? ''));
  const failed = events.filter((e) => (e.kind === MseEventKind.AppendError || e.kind === MseEventKind.AppendRefused) && !quota.includes(e));
  const out: DiagnosisIncident[] = [];
  if (quota.length) {
    out.push(incident(Rule.BufferFull, 'quota', {
      severity: Severity.Warning, layer: Layer.Player, strength: Strength.Strong,
      headline: `The player filled the browser's media buffer: ${plural(quota.length, 'append')} refused with QuotaExceededError`,
      symptom: 'Appends are refused until the player frees space; playback can stall.', supporting: quota.slice(0, MAX_EVIDENCE).map(fromMse),
      clearing: deliveryClears(c, quota[0]!.at), alternatives: [], next: 'Check the player\'s forward and back buffer lengths, and that it removes played media.',
    }));
  }
  const first = failed[0];
  if (!first) return out;
  const near = c.requests.filter((r) => r.role === RequestRole.Segment && r.tracks?.length && Math.abs(r.at - first.at) <= LOOK_BACK_MS);
  const unreadable = c.requests.filter((r) => r.role === RequestRole.Segment && r.tracksError && !r.tracksHidden && Math.abs(r.at - first.at) <= LOOK_BACK_MS);
  const delivery = deliveryClears(c, first.at);
  const video = near.flatMap((r) => r.tracks!.filter((t) => t.kind === TrackKind.Video))[0];
  out.push(afterInjected(c, first.at, incident(Rule.AppendFailed, 'append', {
    severity: Severity.Error, layer: Layer.Player, strength: delivery.length && !unreadable.length ? Strength.Strong : Strength.Moderate,
    headline: `The browser refused media the player appended (${plural(failed.length, 'MSE failure')})${delivery.length ? ', although the downloads were fine' : ''}`,
    symptom: 'Playback stops or the player has to recover: viewers see a freeze or an error.',
    supporting: [...failed.slice(0, MAX_EVIDENCE).map(fromMse), ...unreadable.slice(0, 2).map((r) => fromRequest(c, r, `BitDog could not read it either: ${r.tracksError}`))],
    clearing: [...delivery, ...(near.length && !unreadable.length ? [{
      layer: Layer.Origin, text: `Not the packaging, as far as BitDog can tell: it read ${plural(near.length, 'segment')} from the same time without errors${video ? ` (${video.codec} ${video.width}×${video.height})` : ''}.`, evidence: near.slice(0, 2).map((r) => fromRequest(c, r, 'decoded by BitDog')),
    }] : [])],
    alternatives: [{ layer: Layer.Origin, text: unreadable.length ? 'The segments are damaged: BitDog could not read them either.' : 'The media does not match the type the player declared for the SourceBuffer (codec string, container).' }],
    next: 'Compare the SourceBuffer type with the codecs in the init segment and the playlist\'s CODECS, and open chrome://media-internals for the parser\'s own message.',
  })));
  return out;
}

/** The player's own verdict when it gives up: endOfStream('network') blames delivery, ('decode') the media. */
function endedWithError(c: Ctx): DiagnosisIncident[] {
  const ended = (c.session.mse?.events ?? []).filter((e) => e.kind === MseEventKind.EndedWithError);
  return [...Map.groupBy(ended, (e) => (/'network'/.test(e.message ?? '') ? 'network' : 'decode'))].map(([reason, list]) => {
    const network = reason === 'network';
    return afterInjected(c, list[0]!.at, incident(network ? Rule.MediaFailed : Rule.DecodeFailed, 'ended', {
      severity: Severity.Error, layer: network ? Layer.Network : Layer.Player, strength: Strength.Moderate,
      headline: `The player ended the stream with endOfStream('${reason}')${list.length > 1 ? `, ${list.length} times` : ''}: ${network ? 'it gave up waiting for media' : 'it judged the media undecodable'}`,
      symptom: 'Playback stops; the player shows an error or reloads.', supporting: list.slice(0, MAX_EVIDENCE).map(fromMse),
      clearing: network ? [] : deliveryClears(c, list[0]!.at),
      alternatives: [network ? { layer: Layer.Cdn, text: 'The edge failed or answered too slowly for the player.' } : { layer: Layer.Origin, text: 'Media this decoder cannot handle, or damaged segments.' }],
      next: network ? 'Open the failed or slow media requests just before this moment, and the player\'s own retry log.' : 'Read the message in chrome://media-internals and compare the codecs with the SourceBuffer type.',
    }));
  });
}

/** The decoder or demuxer failed after appends succeeded: codec or media compatibility. */
function decodeFailed(c: Ctx): DiagnosisIncident[] {
  const mse = c.session.mse;
  if (mse?.events.some((e) => e.kind === MseEventKind.AppendError || e.kind === MseEventKind.AppendRefused)) return [];
  const media = c.session.incidents.filter((i) => i.source === IncidentSource.Chrome || i.source === IncidentSource.Video);
  const list = media.filter((i) => DECODE_ERROR.test(i.message));
  // Chrome's media log also reports pipeline errors that are not the decoder's: network ones, or ones it does not name.
  const other = media.filter((i) => i.source === IncidentSource.Chrome && !list.includes(i));
  const network = other.filter((i) => PIPELINE_NETWORK.test(i.message));
  const first = list[0];
  if (!first) {
    const shown = network.length ? network : other;
    if (!shown.length) return [];
    return [afterInjected(c, c.time(shown[0]!.firstAt), incident(network.length ? Rule.MediaFailed : Rule.DecodeFailed, 'media-log', {
      severity: Severity.Error, layer: network.length ? Layer.Network : Layer.Player, strength: network.length ? Strength.Moderate : Strength.Weak,
      headline: `Chrome's media log reported ${network.length ? 'a network error in the media pipeline' : 'a media error'}: ${shown[0]!.message.slice(0, 120)}`,
      symptom: 'Playback may stop until the player recovers.', supporting: shown.slice(0, MAX_EVIDENCE).map((i) => fromIncident(c, i)),
      clearing: [], alternatives: network.length ? [{ layer: Layer.Cdn, text: 'The edge failed or answered too slowly.' }] : [{ layer: Layer.Origin, text: 'Something in the media the browser could not handle.' }],
      next: 'Read the full message in chrome://media-internals' + (network.length ? ', then the failed media requests at the same time.' : '.'),
    }))];
  }
  const at = c.time(first.firstAt);
  const appended = mse && mse.appends > 0;
  const delivery = deliveryClears(c, at);
  return [afterInjected(c, at, incident(Rule.DecodeFailed, 'decode', {
    severity: Severity.Error, layer: Layer.Player, strength: appended && delivery.length ? Strength.Strong : Strength.Moderate,
    headline: `The browser's decoder failed${appended ? ' after the media was accepted' : ''}: ${first.message.slice(0, 120)}`,
    symptom: 'A freeze, a gap or a full stop until the player recovers.',
    supporting: [
      ...list.slice(0, MAX_EVIDENCE).map((i) => fromIncident(c, i)),
      ...(appended ? [{ kind: EvidenceKind.Mse, origin: EvidenceOrigin.Browser, text: `${plural(mse.appends, 'append')} (${mse.appendedBytes.toLocaleString()} bytes) succeeded, so the data reached the decoder` } as Evidence] : []),
    ],
    clearing: delivery, alternatives: [{ layer: Layer.Origin, text: 'Media this decoder cannot handle: a codec profile or level, damaged frames, or a codec change without a new init segment.' }],
    next: 'Read the message in chrome://media-internals, check the codec profile and level against this machine, and try the same segment in another browser.',
  }))];
}

function licence(c: Ctx): DiagnosisIncident[] {
  const failed = c.player.filter((r) => r.role === RequestRole.Licence && failure(r));
  // The DRM module's complaints right after a licence fault BitDog injected are its reaction to that test fault.
  const tests = (c.session.faults?.injected ?? []).filter((f) => f.role === RequestRole.Licence);
  const drm = c.session.incidents.filter((i) => i.source === IncidentSource.Drm && !tests.some((f) => c.time(i.firstAt) >= f.at && c.time(i.firstAt) <= f.at + LOOK_BACK_MS));
  if (!failed.length && !drm.length) return [];
  const tested = tests.length ? injectedClears(tests.slice(0, MAX_EVIDENCE).map((f) => fromFault(c, f))) : [];
  const restricted = drm.some((i) => i.message.includes('output-restricted'));
  const refusedByServer = failed.some((r) => r.status === 401 || r.status === 403);
  const noAnswer = failed.some((r) => r.status === undefined);
  const segmentsOk = c.player.filter((r) => r.role === RequestRole.Segment && !failure(r) && r.status !== undefined);
  return [incident(Rule.Licence, 'licence', {
    severity: Severity.Error, layer: noAnswer && !drm.length ? Layer.Network : Layer.Drm, strength: failed.length || drm.some((i) => /refused/i.test(i.message)) ? Strength.Strong : Strength.Moderate,
    headline: restricted ? 'DRM blocked the screen output (output-restricted)' : failed.length ? `The DRM licence request failed (${[...new Set(failed.map(failure))].join(', ')})` : `The DRM module refused the licence or key: ${drm[0]!.message}`,
    symptom: restricted ? 'Video is black or drops to a lower quality.' : 'Protected video stays black or shows an error.',
    supporting: [...failed.slice(0, MAX_EVIDENCE).map((r) => fromRequest(c, r, failure(r)!)), ...drm.slice(0, MAX_EVIDENCE).map((i) => fromIncident(c, i))],
    clearing: [
      ...(segmentsOk.length ? [{ layer: Layer.Cdn, text: `Not a CDN issue: ${plural(segmentsOk.length, 'segment')} arrived without errors.`, evidence: segmentsOk.slice(-2).map((r) => fromRequest(c, r, `HTTP ${r.status}`)) }] : []),
      notPlayer('the key exchange failed, so protected media could not be decrypted.'),
      ...tested,
    ],
    alternatives: [
      ...(refusedByServer ? [{ layer: Layer.Drm, text: 'Entitlement: the account or token is not allowed this content.' }] : []),
      ...(noAnswer ? [{ layer: Layer.Network, text: 'The licence server could not be reached.' }] : []),
      ...(restricted ? [{ layer: Layer.Player, text: 'This screen or capture setup lacks the protected output (HDCP) the licence requires.' }] : []),
    ],
    next: 'Check the licence server\'s answer and logs for these requests, the entitlement of this account, and the key ids in the licence against the ones in the stream.',
  })];
}

const StallKind = { Injected: 'injected', OwnLimit: 'own-limit', Failed: 'failed', SlowDelivery: 'slow-delivery', Starved: 'starved', Frozen: 'frozen' } as const;
type StallKind = (typeof StallKind)[keyof typeof StallKind];

/** Each rebuffer, explained by the requests behind it or, when there are none, by what happened in the player. */
function stalls(c: Ctx): DiagnosisIncident[] {
  const qoe = sessionQoe(c.session, c.samples.at(-1)?.at);
  const sorted = c.requests.toSorted((a, b) => a.at - b.at);
  const sampleAt = (at: number) => c.samples.findLast((x) => x.at <= at);
  const faults = c.session.faults?.injected ?? [];
  const seen = qoe.stalls.map((stall) => {
    const causes = stallCauses(stall, c.requests);
    const cause = causes[0] ? byNo(c.requests, causes[0].no) : undefined;
    const buffer = sampleAt(stall.start)?.buffer;
    // Injected only when the fault is behind this stall: a changed request among its causes, a fault on a cause's role
    // and rung, or a stalled playlist of the rung that was playing (a playlist is never a cause itself).
    const causing = causes.map((x) => byNo(c.requests, x.no)!);
    const playing = sorted.findLast((r) => !r.fetchedBy && r.role === RequestRole.Segment && r.at <= stall.start);
    const fault = faults.find((f) => causing.some((r) => r.injected === f.ruleId && isFaulted(r, f)))
      ?? faults.findLast((f) => f.at <= stall.end && f.at >= stall.start - LOOK_BACK_MS
        && (causing.some((r) => r.role === f.role && c.rung(r) === f.rung) || (f.role === RequestRole.Playlist && playing !== undefined && c.rung(playing) === f.rung)));
    const kind: StallKind = fault ? StallKind.Injected : cause ? (c.limit(cause.at) ? StallKind.OwnLimit : failure(cause) ? StallKind.Failed : StallKind.SlowDelivery) : buffer !== undefined && buffer > LOW_BUFFER_S ? StallKind.Frozen : StallKind.Starved;
    return { stall, causes, cause, buffer, kind, fault };
  });
  return [...Map.groupBy(seen, (x) => x.kind)].map(([kind, list]) => {
    const first = list[0]!;
    const what = `${plural(list.length, 'rebuffer')}, ${s(list.reduce((sum, x) => sum + x.stall.end - x.stall.start, 0))} in all`;
    const supporting = list.slice(-MAX_EVIDENCE).flatMap((x) => [fromStall(x.stall), ...x.causes.slice(0, 2).map((cause) => fromRequest(c, byNo(c.requests, cause.no)!, cause.reason))]);
    const symptom = 'The picture stops and the spinner shows.';
    const base = { severity: Severity.Error, symptom };
    switch (kind) {
      case StallKind.Injected: {
        const evidence = list.flatMap((x) => x.fault ?? []).slice(0, MAX_EVIDENCE).map((f) => fromFault(c, f));
        const longest = Math.max(...list.map((x) => x.stall.end - x.stall.start));
        return incident(Rule.Stall, kind, {
          severity: Severity.Warning, symptom, layer: Layer.Player, strength: Strength.Strong,
          headline: `${what} after a fault BitDog injected on purpose: the player's reaction to a test fault, ${list.some((x) => x.stall.ongoing) ? 'not yet recovered' : `recovered within ${s(longest)}`}`,
          supporting: [...supporting, ...evidence], clearing: injectedClears(evidence), alternatives: [],
          next: 'Judge the player\'s recovery in Faults: how long it stalled, its retries, the next good request and any rung switch.',
        });
      }
      case StallKind.OwnLimit:
        return incident(Rule.Stall, kind, {
          ...base, layer: Layer.Network, strength: Strength.Strong, headline: `${what} under BitDog's own network limit (${c.limit(first.cause!.at)})`, supporting,
          clearing: [{ layer: Layer.Cdn, text: 'Not a CDN or origin issue: the late requests were slowed by BitDog\'s own limit.', evidence: [] }],
          alternatives: [], next: 'Lift the limit in the toolbar to see the stream without it; the rung the player chose for this limit is the thing to judge.',
        });
      case StallKind.Failed:
      case StallKind.SlowDelivery: {
        const slowWait = (first.cause!.timing.firstByte ?? 0) > SLOW_FIRST_BYTE_MS;
        const unanswered = kind === StallKind.Failed && first.cause!.status === undefined;
        return incident(Rule.Stall, kind, {
          ...base, layer: unanswered ? NO_ANSWER.layer : kind === StallKind.Failed || slowWait ? Layer.Cdn : Layer.Network, strength: Strength.Moderate,
          headline: `${what}: the player ran out of media while ${kind === StallKind.Failed ? 'requests were failing' : 'a request was still downloading'}`, supporting,
          clearing: [notPlayer('it was waiting for media that had not arrived.')],
          alternatives: unanswered ? [NO_ANSWER.alternative] : kind === StallKind.Failed || slowWait ? [{ layer: Layer.Origin, text: 'The origin answered slowly or with errors and the CDN passed it on.' }] : [{ layer: Layer.Cdn, text: 'The edge sent slowly.' }],
          next: 'Open the late or failed request: first byte against download time tells server wait from slow transfer.',
        });
      }
      case StallKind.Starved: {
        // The player stopped asking: the time since its last media request before the stall.
        const last = sorted.findLast((r) => !r.fetchedBy && r.role === RequestRole.Segment && r.at < first.stall.start);
        const idle = last ? first.stall.start - last.at : undefined;
        const lazy = idle !== undefined && last?.duration && idle > last.duration * 1500;
        return incident(Rule.Stall, kind, {
          ...base, layer: Layer.Player, strength: lazy ? Strength.Strong : Strength.Moderate,
          headline: `${what}: the buffer ran out although downloads were healthy`,
          supporting: [...supporting, ...(lazy ? [fromRequest(c, last!, `the player's last segment request came ${s(idle!)} before the stall, for ${last!.duration} s of media`)] : [])],
          clearing: deliveryClears(c, first.stall.start), alternatives: [{ layer: Layer.Origin, text: 'A gap in the media made the player wait for data that never comes.' }],
          next: 'Check the player\'s buffer target and when it requests the next segment; compare with its own logs.',
        });
      }
      default: {
        // Waiting with media buffered: something near the stall in the media, Chrome's log or MSE.
        const near = (at: number) => list.some((x) => at >= x.stall.start - LOOK_BACK_MS && at <= x.stall.end);
        const findings = c.session.timing.findings.filter((f) => (f.check === TimingCheck.CutAudioFrame || f.check === TimingCheck.TimestampGap) && near(f.at));
        const logs = c.session.incidents.filter((i) => (i.source === IncidentSource.Chrome || i.source === IncidentSource.Video) && near(c.time(i.firstAt)));
        const mse = (c.session.mse?.events ?? []).filter((e) => e.kind !== MseEventKind.Appended && e.kind !== MseEventKind.Aborted && near(e.at));
        return incident(Rule.Stall, kind, {
          ...base, layer: findings.length ? Layer.Origin : Layer.Player, strength: findings.length || logs.length || mse.length ? Strength.Strong : Strength.Weak,
          headline: `${what} with ${first.buffer!.toFixed(1)} s still buffered: a freeze without a network cause`,
          supporting: [...supporting, ...findings.map(fromFinding), ...logs.map((i) => fromIncident(c, i)), ...mse.slice(0, MAX_EVIDENCE).map(fromMse)],
          clearing: deliveryClears(c, first.stall.start),
          alternatives: findings.length ? [{ layer: Layer.Player, text: 'The browser\'s decoder or renderer stalled on its own.' }] : [{ layer: Layer.Origin, text: 'A timestamp fault in the media that BitDog could not read (encrypted or not decoded).' }],
          next: findings.length ? 'Fix the timestamps at the packager; Chromium waits at such gaps where other browsers play on.' : 'Open chrome://media-internals during the freeze and check the GPU and decoder messages.',
        });
      }
    }
  });
}

/** The picture stopped with media buffered and nothing paused, or many frames were dropped. */
function framesStopped(c: Ctx): DiagnosisIncident[] {
  const out: DiagnosisIncident[] = [];
  let run: PlayerSample[] = [];
  const runs: PlayerSample[][] = [];
  for (const [i, x] of c.samples.entries()) {
    const before = c.samples[i - 1];
    // Chrome may stop drawing a hidden window's video, so hidden stretches say nothing about the decoder.
    const stuck = before && !x.paused && !before.paused && !x.hidden && !before.hidden && x.frames === before.frames && x.frames > 0 && x.buffer > LOW_BUFFER_S && (x.readyState ?? 4) >= 3;
    if (stuck) run.push(x);
    else {
      if (run.length >= FROZEN_SAMPLES) runs.push(run);
      run = [];
    }
  }
  if (run.length >= FROZEN_SAMPLES) runs.push(run);
  if (runs.length) {
    out.push(incident(Rule.FramesStopped, 'frozen', {
      severity: Severity.Error, layer: Layer.Player, strength: Strength.Moderate,
      headline: `No new frames for ${s(runs[0]!.at(-1)!.at - runs[0]![0]!.at)} while ${runs[0]![0]!.buffer.toFixed(1)} s were buffered and the video was not paused${runs.length > 1 ? ` (${runs.length} times)` : ''}`,
      symptom: 'The picture freezes; the sound may play on.',
      supporting: runs.slice(0, MAX_EVIDENCE).map((r) => ({ kind: EvidenceKind.Sample, origin: EvidenceOrigin.Browser, at: r[0]!.at, text: `${s(r[0]!.at)} to ${s(r.at(-1)!.at)}: frame count stayed at ${r[0]!.frames.toLocaleString()}, buffer ${r[0]!.buffer.toFixed(1)} s, playhead ${r[0]!.position.toFixed(1)} → ${r.at(-1)!.position.toFixed(1)} s` })),
      clearing: deliveryClears(c, runs[0]![0]!.at), alternatives: [{ layer: Layer.Origin, text: 'Damaged or misordered video frames the decoder skips.' }],
      next: 'Check chrome://media-internals and chrome://gpu during the freeze; try with hardware decoding off.',
    }));
  }
  // The counters add up over the element's life: each second's share is the difference from the sample before, and a
  // second that touches a hidden window is left out. Counters that fall belong to a new element and count from zero.
  let dropped = 0;
  let frames = 0;
  for (const [i, x] of c.samples.entries()) {
    const before = c.samples[i - 1];
    const base = before && x.frames >= before.frames && x.dropped >= before.dropped ? before : undefined;
    if (x.hidden || base?.hidden) continue;
    dropped += x.dropped - (base?.dropped ?? 0);
    frames += x.frames - (base?.frames ?? 0);
  }
  const last = c.samples.at(-1);
  if (last && frames >= MIN_FRAMES && dropped / frames > DROPPED_SHARE) {
    const visible = c.samples.some((x) => x.hidden) ? ' while the window was visible' : '';
    out.push(incident(Rule.DroppedFrames, 'dropped', {
      severity: Severity.Warning, layer: Layer.Player, strength: Strength.Moderate,
      headline: `${Math.round((dropped / frames) * 100)}% of frames dropped${visible} (${dropped.toLocaleString()} of ${frames.toLocaleString()})`,
      symptom: 'Motion looks jerky.', supporting: [{ kind: EvidenceKind.Sample, origin: EvidenceOrigin.Browser, at: last.at, text: `video element: ${dropped.toLocaleString()} dropped of ${frames.toLocaleString()}${visible}, last at ${last.width}×${last.height}` }],
      clearing: [], alternatives: [{ layer: Layer.Origin, text: 'The rung\'s frame rate or resolution is too heavy for this machine to decode.' }],
      next: 'Watch CPU and GPU load while playing; compare a lower rung.',
    }));
  }
  return out;
}

/** Faults in a rung's media against what the manifest promises: one rung alone points at the ladder or packager. */
function rendition(c: Ctx): DiagnosisIncident[] {
  const decoded = c.requests.filter((r) => r.role === RequestRole.Segment && !r.injected && (r.tracks?.length || (r.tracksError && !r.tracksHidden)));
  const measured = new Set(decoded.map((r) => c.rung(r)).filter(Boolean));
  const found = decoded.flatMap((r) => findIssues(r, r.documentId ? c.playlists.get(r.documentId)?.variant : undefined).filter((i) => MALFORMED.has(i.name)).map((issue) => ({ issue, r, rung: c.rung(r) })));
  return [...Map.groupBy(found, (x) => x.issue.name)].map(([name, list]) => {
    const rungs = [...new Set(list.map((x) => x.rung).filter(Boolean))];
    const only = rungs.length > 0 && measured.size > 1 && rungs.length < measured.size;
    return incident(Rule.Rendition, name, {
      severity: list.some((x) => x.issue.severity === Severity.Error) ? Severity.Error : Severity.Warning, layer: Layer.Origin, strength: only ? Strength.Strong : Strength.Moderate,
      headline: `${only ? `Only ${rungs.join(', ')}` : rungs.length ? `Every measured rung (${rungs.join(', ')})` : 'Segments'}: ${name.toLowerCase()}, ${list[0]!.issue.measured} against ${list[0]!.issue.expected}`,
      symptom: list[0]!.issue.meaning,
      supporting: rungs.flatMap((rung) => list.filter((x) => x.rung === rung).slice(0, 2)).map((x) => fromRequest(c, x.r, `${x.issue.measured}, expected ${x.issue.expected}`)),
      clearing: [
        { layer: Layer.Cdn, text: 'Not a delivery issue: the files arrived; their content differs from what the manifest promises.', evidence: [] },
        ...(only ? [{ layer: Layer.Player, text: `Not a player issue: the other ${plural(measured.size - rungs.length, 'rung')} read correctly.`, evidence: [] }] : []),
      ],
      alternatives: only ? [] : [{ layer: Layer.Origin, text: 'The manifest is written wrongly rather than the media.' }],
      next: only ? `Check the encoder settings of ${rungs.join(', ')} against the other rungs.` : 'Check the encoder ladder settings and how the manifest is generated.',
    });
  });
}

/** A host moved to another CDN, POP or edge near a rebuffer or before a run of cache MISSes: a correlation on this route, not proof. */
function edgeSwitch(c: Ctx): DiagnosisIncident[] {
  const stalls = sessionQoe(c.session, c.samples.at(-1)?.at).stalls;
  const found = edgeSwitches(c.player, stalls).switches.filter((x) => x.stall || x.missesAfter >= MISS_BURST);
  const first = found[0];
  if (!first) return [];
  const moved = (x: typeof first) => `a move from ${x.kind} ${x.from} to ${x.to} on ${x.host}`;
  const misses = (x: typeof first) => (x.missesAfter >= MISS_BURST ? `; the next ${plural(x.missesAfter, 'segment')} were cache MISS` : '');
  const strong = found.some((x) => x.kind !== SwitchKind.Edge && x.stall && x.missesAfter >= MISS_BURST);
  return [incident(Rule.EdgeSwitch, first.host, {
    severity: Severity.Warning, layer: Layer.Cdn, strength: strong ? Strength.Moderate : Strength.Weak,
    headline: `${first.stall ? `The rebuffer at ${s(first.stall.start)} coincided with ${moved(first)}` : `${moved(first)[0]!.toUpperCase()}${moved(first).slice(1)}`}${misses(first)} on this route${found.length > 1 ? ` (${found.length} such moves)` : ''}`,
    symptom: 'A new edge starts with a cold cache: segments wait for the origin and the buffer can run out.',
    supporting: found.slice(0, MAX_EVIDENCE).flatMap((x) => [
      fromRequest(c, byNo(c.requests, x.no)!, `answered by ${x.kind} ${x.to}; request #${x.previousNo} was answered by ${x.from}${misses(x)}`),
      ...(x.stall ? [fromStall(x.stall)] : []),
    ]),
    clearing: [], alternatives: [{ layer: Layer.Network, text: 'This machine\'s route changed (a new DNS answer, VPN or network) and the edge followed.' }],
    next: 'Ask the CDN why this client was moved at that time (edge logs by request id), and compare cache hit ratios on the old and new edge.',
  })];
}

/** Whether audio and video timestamps stay together across segments: the container's numbers only. */
function avTimestamps(c: Ctx): Answer | undefined {
  const { points, flags } = avOffsets(c.requests, c.rung);
  if (!points.length) return undefined;
  const range = (list: typeof points) => `${Math.round(Math.min(...list.map((p) => p.offset)) * 1000)} to ${Math.round(Math.max(...list.map((p) => p.offset)) * 1000)} ms`;
  const rungs = [...Map.groupBy(points, (p) => p.rung)].map(([rung, list]) => `${rung || 'segments'}: audio minus video ${range(list)} over ${plural(list.length, 'segment')}`);
  return {
    question: 'Do audio and video timestamps stay together?',
    answer: `${AV_LABEL}. ${rungs.join('; ')}. ${flags.length ? flags.map((f) => `${f.rung}: ${f.text}`).join('; ') : 'No jump or steady drift between segments.'}`,
    evidence: flags.slice(0, MAX_EVIDENCE).map((f) => ({ kind: EvidenceKind.Request, origin: EvidenceOrigin.BitDog, at: f.at, requestNo: f.no, text: `${f.rung}: ${f.text}` })),
  };
}

/** Why one segment was slow: waiting, transfer, cache, route. Exported for a request's own view. */
export function explainSlow(input: DiagnosisInput, r: StreamRequest): string {
  const c = { ...input, servers: new Map(input.session.servers.map((x) => [x.server, x])) };
  const { firstByte = 0, download = 0, total = 0 } = r.timing;
  const same = input.requests.filter((x) => x !== r && x.documentId === r.documentId && x.role === r.role && x.timing.firstByte !== undefined && !failure(x));
  const limit = limitAt(input.session.throttle, r.at);
  const server = r.server ? c.servers.get(r.server) : undefined;
  return [
    `It took ${msText(total)}${r.duration ? ` for ${Number(r.duration.toFixed(2))} s of media` : ''}: ${msText(firstByte)} waiting for the first byte${same.length ? ` (usual for this rung: ${msText(median(same.map((x) => x.timing.firstByte!)))})` : ''} and ${msText(download)} downloading${r.bytes ? ` ${r.bytes.toLocaleString()} bytes` : ''}${mbps(r) ? ` at ${mbps(r)!.toFixed(1)} Mbps` : ''}${same.length ? ` (usual: ${msText(median(same.map((x) => x.timing.download ?? 0)))})` : ''}.`,
    [r.timing.dns, r.timing.connect, r.timing.tls].some((x) => x) ? `Setting up the connection took ${msText((r.timing.dns ?? 0) + (r.timing.connect ?? 0))}.` : '',
    r.cdn.cache !== CacheResult.Unknown ? `The CDN reported a cache ${r.cdn.cache.toUpperCase()}${r.responseHeaders.age ? `, age ${r.responseHeaders.age} s` : ''}.` : '',
    server?.rttSamples ? `Round trip to ${server.server} is ${msText(server.rttMedian ?? 0)} with ${server.retransmits} retransmits and ${server.lost} lost, so ${(server.rttMedian ?? 0) * 3 < firstByte && !server.retransmits ? 'most of the wait was the server, not the route' : 'the route adds to the wait'}.` : '',
    limit ? `BitDog's own limit (${limit}) was on.` : '',
  ].filter(Boolean).join(' ');
}

function slowest(c: Ctx): Answer | undefined {
  const timed = c.player.filter((r) => r.role === RequestRole.Segment && r.duration && r.timing.total && !failure(r));
  const worst = timed.toSorted((a, b) => b.timing.total! / b.duration! - a.timing.total! / a.duration!)[0];
  if (!worst) return undefined;
  const share = worst.timing.total! / (worst.duration! * 1000);
  return { question: 'Why was the slowest segment slow?', answer: share < 0.5 ? `No segment was slow: the slowest took ${Math.round(share * 100)}% of its playing time. ${explainSlow(c, worst)}` : explainSlow(c, worst), evidence: [fromRequest(c, worst, `${Math.round(share * 100)}% of its playing time`)] };
}

/** Why the player is not on a higher rung: throughput against the next rung, the element's size, buffer, dropped frames. */
function stuckAtRung(c: Ctx): Answer | undefined {
  const last = c.samples.findLast((x) => !x.paused && x.height);
  const variants = [...c.playlists.values()].flatMap((p) => (p.variant?.height && p.variant.bandwidth ? [{ ...p.variant, name: rungName(p) }] : [])).toSorted((a, b) => a.height! - b.height! || a.bandwidth! - b.bandwidth!);
  if (!last || !variants.length) return undefined;
  const next = variants.find((v) => v.height! > last.height);
  const question = `Why is the player at ${last.height}p?`;
  if (!next) return { question, answer: `It is on the top rung (${variants.at(-1)!.name}).`, evidence: [] };
  const recent = c.player.filter((r) => r.role === RequestRole.Segment && mbps(r) && r.documentId && c.playlists.get(r.documentId)?.rendition?.type !== 'AUDIO').slice(-10);
  const speed = recent.length ? median(recent.map((r) => mbps(r)!)) : undefined;
  const reasons = [
    speed !== undefined ? `Measured download speed is ${speed.toFixed(1)} Mbps; the next rung, ${next.name}, declares ${(next.bandwidth! / 1e6).toFixed(1)} Mbps${speed * 1e6 < next.bandwidth! * 1.2 ? ', too little headroom for most players to switch up' : ', so speed alone does not hold it back'}.` : '',
    last.shownHeight && last.shownHeight < next.height! ? `The video is shown ${last.shownWidth}×${last.shownHeight} device pixels, smaller than ${next.name}: many players cap the rung at the element's size.` : '',
    `Buffer ahead is ${last.buffer.toFixed(1)} s.`,
    last.frames ? `${((last.dropped / last.frames) * 100).toFixed(1)}% of frames dropped${last.dropped / last.frames > DROPPED_SHARE ? ': players that watch dropped frames step down' : ''}.` : '',
    c.limit(last.at) ? `BitDog's own limit (${c.limit(last.at)}) is on.` : '',
  ].filter(Boolean);
  return { question, answer: reasons.join(' '), evidence: [{ kind: EvidenceKind.Sample, origin: EvidenceOrigin.Browser, at: last.at, text: `${last.width}×${last.height} playing at ${s(last.at)}` }, ...recent.slice(-2).map((r) => fromRequest(c, r, `${mbps(r)!.toFixed(1)} Mbps`))] };
}

/** Behind live, split: how late segments are published, and how far the player sits behind the newest media. */
function behindLive(c: Ctx): Answer | undefined {
  // On-demand media has no live edge to be behind.
  if (!c.session.documents.some((d) => d.facts && d.facts.playback !== 'On-demand')) return undefined;
  const publish = c.session.timing.behindLive.at(-1);
  const last = c.samples.findLast((x) => x.seekableEnd !== undefined && Number.isFinite(x.seekableEnd));
  const offset = last ? Math.max(0, last.seekableEnd! - last.position) : undefined;
  if (!publish && offset === undefined) return undefined;
  const parts = [
    publish ? `The newest segment was listed ${publish.seconds.toFixed(1)} s after its PROGRAM-DATE-TIME (publish delay, including any clock difference).` : '',
    offset !== undefined ? `The player plays ${offset.toFixed(1)} s behind the newest media it could jump to (player offset).` : '',
  ].filter(Boolean);
  return {
    question: 'Why is the stream behind live?',
    answer: `${publish && offset !== undefined ? `About ${(publish.seconds + offset).toFixed(1)} s behind live. ` : ''}${parts.join(' ')}${publish && offset !== undefined ? ` The larger part is the ${publish.seconds > offset ? 'packager\'s publish delay' : 'player\'s own offset'}.` : ''}`,
    evidence: [
      ...(publish ? [{ kind: EvidenceKind.Finding, origin: EvidenceOrigin.BitDog, at: publish.at, text: `${publish.rung}: ${publish.seconds} s at ${s(publish.at)}` } as Evidence] : []),
      ...(last ? [{ kind: EvidenceKind.Sample, origin: EvidenceOrigin.Browser, at: last.at, text: `playhead ${last.position.toFixed(1)} s, live edge ${last.seekableEnd!.toFixed(1)} s` } as Evidence] : []),
    ],
  };
}

/** What was looked at, with the numbers, so "nothing found" is a statement with grounds. */
function checked(c: Ctx): string[] {
  const segments = c.player.filter((r) => r.role === RequestRole.Segment);
  const failed = c.player.filter((r) => failure(r)).length;
  const { limited } = measurable(c);
  const qoe = sessionQoe(c.session, c.samples.at(-1)?.at);
  const mse = c.session.mse;
  const hidden = c.samples.filter((x) => x.hidden).length;
  const changed = c.requests.filter((r) => r.injected).length;
  return [
    `${plural(c.player.length, 'player request')}, ${failed ? `${failed} failed` : 'none failed'}.`,
    `${plural(segments.length, 'segment')}: first byte, download speed and cache status per rung.`,
    `${plural(c.requests.filter((r) => r.tracks?.length).length, 'segment')} read by BitDog for timestamps, keyframes and the declared ladder; ${plural(c.session.timing.findings.length, 'timing finding')}.`,
    mse ? `${plural(mse.appends, 'Media Source append')}, ${plural(mse.events.filter((e) => e.kind !== MseEventKind.Aborted && e.kind !== MseEventKind.SourceClosed).length, 'failure')}.` : 'No Media Source Extensions activity seen in the page (a manifest address, or the browser plays the stream itself; players that run MSE in a worker are not observed).',
    c.samples.length ? `${s(qoe.watchS * 1000)} watched: ${plural(qoe.rebufferCount, 'rebuffer')}, ${(c.samples.at(-1)?.dropped ?? 0).toLocaleString()} frames dropped.` : 'No video element to watch.',
    `${plural(c.session.incidents.length, 'kind')} of failure from the network, video element, Chrome's media log and DRM.`,
    c.session.servers.length ? `Packet capture: round trip and retransmits for ${plural(c.session.servers.length, 'server')}.` : 'No packet capture, so the route itself was not measured.',
    ...(hidden ? [`${plural(hidden, 'sample')} taken with the capture window hidden: Chrome may stop drawing video then, so the frozen-picture and dropped-frame checks left those stretches out.`] : []),
    ...(limited.length ? [`${plural(limited.length, 'request')} under BitDog's own network limit were not counted against the CDN or network.`] : []),
    ...(changed ? [`${plural(changed, 'request')} changed by BitDog's own fault injection were not counted against the CDN, origin or network.`] : []),
  ];
}

/** The faults BitDog injected on purpose, so whatever follows them reads as the player's reaction to a test. */
function injected(c: Ctx): DiagnosisIncident[] {
  const log = c.session.faults;
  const rules = log?.rules.filter((r) => r.used > 0) ?? [];
  if (!log?.injected.length) return [];
  return [incident(Rule.Injected, 'faults', {
    severity: Severity.Info, layer: Layer.Player, strength: Strength.Strong,
    headline: `BitDog injected ${plural(rules.reduce((sum, r) => sum + r.used, 0) || log.injected.length, 'fault')}: ${rules.map(describeFault).join('; ')}`,
    symptom: 'Test faults, on purpose: what follows them is the player\'s reaction, not a CDN, origin or network fault.',
    supporting: log.injected.slice(0, MAX_EVIDENCE * 2).map((f) => fromFault(c, f)), clearing: [], alternatives: [],
    next: 'Judge the player\'s reaction in Faults: retries, the next good request, rung switches and stalls.',
  })];
}
