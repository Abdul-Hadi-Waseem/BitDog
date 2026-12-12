import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { byNo, type CaptureBatch, type Connection, type PlayerSample, type ServerStats, type StreamRequest } from '../shared/capture.ts';
import { DocumentKind, FetchedBy, REQUEST_WINDOW, RequestRole, SESSION_VERSION, SessionStatus, type InputKind } from '../shared/constants.ts';
import { documentKind, mediaFacts, parseMedia, rangeKey } from '../shared/hls.ts';
import { MseEventKind, type CapturedDocument, type Incident, type PlayerLibrary, type Session } from '../shared/session.ts';
import { findDocument, groupStreams, rungName } from '../shared/streams.ts';
import { seeksOf, timingFindings } from '../shared/timing.ts';
import { lightRequest, lightSession } from '../shared/wire.ts';
import type { TrackKind } from '../shared/tracks.ts';
import { CAPTURE_FILE, DOCUMENTS_FILE, Limits, SESSION_FILE, SESSIONS_FOLDER, Timing } from './config.ts';
import { isManifestPath, LICENCE_URL, MEDIA_PATH, type PageMediaEvent } from './detect.ts';
import { PlayerEventKind } from '../shared/playback.ts';
import { EmeEventKind, type EmeEvent } from '../shared/eme.ts';
import type { ActiveFault, InjectedFault } from '../shared/faults.ts';
import { psshSystemIds } from './eme.ts';

const KNOWN_EVENTS: ReadonlySet<string> = new Set(Object.values(PlayerEventKind));
const MSE_KINDS: ReadonlySet<string> = new Set(Object.values(MseEventKind));
const EME_KINDS: ReadonlySet<string> = new Set(Object.values(EmeEventKind));
import { packetCapture } from './packets.ts';
import { PictureChecker } from './picture.ts';
import { PictureSkip, type Picture } from '../shared/picture.ts';
import type { NetworkLookup } from './peeringdb.ts';

/** Whether packets can be captured, without the path to tshark. */
function canCapture() {
  const { available, reason } = packetCapture();
  return { available, reason };
}

export type FetchedText = { requestedUrl: string; url: string; text: string };

/** What the playlists say about one address. */
type Listed = { role: RequestRole; documentId: string; sequence?: number; duration?: number; initUrl?: string | null; encrypted?: boolean; pdt?: number; discontinuity?: boolean };

/** `networks` names each server network once it is seen; without it the session keeps only ASNs. */
export type RecorderEvents = { onChange: () => void; onCapture: (batch: CaptureBatch) => void; networks?: NetworkLookup };

/** Holds one session, tells the dashboard about changes and saves them to the session's own folder. */
/** The address without its query; a byte range after `#` is kept. */
const withoutQuery = (key: string) => key.replace(/\?[^#]*/, '');

export class Recorder {
  readonly session: Session;
  /** FFmpeg's picture and sound checks, shared by the player's segments and BitDog's own so the session has one budget. */
  readonly picture = new PictureChecker();
  /** Rows not yet in `#requests`, in the order their requests finished; see `addRequest`. */
  readonly #held: { request: Omit<StreamRequest, 'no'>; waiting: boolean }[] = [];
  readonly #dir: string;
  readonly #events: RecorderEvents;
  /** The newest `REQUEST_WINDOW` requests; every one is also in the capture file. */
  readonly #requests: StreamRequest[] = [];
  /** Where each batch with requests starts in the capture file, to read an older request back. */
  readonly #batches: { first: number; offset: number; bytes: number }[] = [];
  readonly #asked = new Set<number>();
  #fileBytes = 0;
  readonly #samples: PlayerSample[] = [];
  readonly #listed = new Map<string, Listed>();
  readonly #reading = new Set<Promise<unknown>>();
  /** The number of the last request sent, and how many samples were. */
  #sent = { requests: 0, samples: 0 };
  #captureTimer: NodeJS.Timeout | undefined;
  #timingTimer: NodeJS.Timeout | undefined;
  /** When each document's text was last written to the documents file. */
  readonly #savedTexts = new Map<string, string>();
  /** Addresses BitDog has just changed with a fault rule, by rule id, until the request is listed. */
  readonly #injected = new Map<string, string>();
  #notifyTimer: NodeJS.Timeout | undefined;
  #saveTimer: NodeJS.Timeout | undefined;

  /** `headerNames` only: values can be logins, and the session is meant to be passed around. */
  constructor(dataDir: string, url: string, kind: InputKind, headerNames: string[], events: RecorderEvents) {
    const startedAt = new Date().toISOString();
    const id = `${startedAt.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
    this.session = {
      version: SESSION_VERSION, id, input: { url, kind, headerNames }, status: SessionStatus.Opening, startedAt,
      players: [], drmKeysAttached: null, drmSystems: [], incidents: [], playback: [], packetCapture: canCapture(), servers: [], timing: { findings: [], behindLive: [] }, documents: [], failures: [],
    };
    this.#dir = join(dataDir, SESSIONS_FOLDER, id);
    this.#events = events;
    this.#changed();
  }

  get ended(): boolean {
    return this.session.endedAt !== undefined;
  }

  /** The session's own folder, for files written beside it such as the packet capture. */
  get folder(): string {
    return this.#dir;
  }

  /** Every `ip:port` a request of the stream was answered from. */
  readonly streamServers = new Set<string>();

  has(url: string): boolean {
    return findDocument(this.session.documents, url, DocumentKind.HlsMedia) !== undefined;
  }

  /** Adds or refreshes a manifest or playlist. Null when the text is neither, or the session is over or full. */
  addDocument({ requestedUrl, url, text }: FetchedText, fetchedBy: FetchedBy): CapturedDocument | null {
    const kind = documentKind(text);
    if (!kind || this.ended) return null;
    const now = new Date().toISOString();
    const playerLoads = fetchedBy === FetchedBy.Player ? 1 : 0;
    let document = findDocument(this.session.documents, requestedUrl, kind);
    if (document) {
      document.playerLoads += playerLoads;
      // A low-latency delta update lists only the newest segments. The follower sees the text age and reads a full one.
      const media = kind === DocumentKind.HlsMedia ? parseMedia(text, url) : undefined;
      if (!media?.skippedSegments) Object.assign(document, { kind, url, text, textAt: now, facts: media && mediaFacts(media) });
    } else {
      if (this.session.documents.length >= Limits.documents) {
        this.addProblem(`This page loaded more than ${Limits.documents} playlists. BitDog stopped adding new ones.`);
        return null;
      }
      const facts = kind === DocumentKind.HlsMedia ? mediaFacts(parseMedia(text, url)) : undefined;
      document = { id: randomUUID(), kind, requestedUrl, url, text, facts, fetchedBy, firstSeenAt: now, textAt: now, playerLoads };
      this.session.documents.push(document);
    }
    this.#index(document, text, url);
    this.#changed();
    return document;
  }

  /** A request with its body, for the dashboard's detail view. A playlist that did not change borrows the earlier text. */
  request(no: number): StreamRequest | undefined {
    const request = this.#at(no);
    return request?.sameTextAs ? { ...request, text: this.#at(request.sameTextAs)?.text } : request;
  }

  /** From memory, or read back from the capture file when it is older than the window kept in memory. */
  #at(no: number): StreamRequest | undefined {
    const found = byNo(this.#requests, no);
    const batch = found ? undefined : this.#batches.findLast((b) => b.first <= no);
    if (!batch) return found;
    try {
      const fd = openSync(join(this.#dir, CAPTURE_FILE), 'r');
      const line = Buffer.alloc(batch.bytes);
      readSync(fd, line, 0, batch.bytes, batch.offset);
      closeSync(fd);
      return byNo((JSON.parse(line.toString()) as CaptureBatch).requests, no);
    } catch {
      return undefined;
    }
  }

  /** Everything already sent out that is still in memory, for a dashboard that connects late. The rest reaches it with the next batch. */
  get capture(): CaptureBatch {
    const sent = this.#sent.requests - (this.#requests[0]?.no ?? 1) + 1;
    return { sessionId: this.session.id, requests: this.#requests.slice(0, Math.max(0, sent)), samples: this.#samples.slice(0, this.#sent.samples) };
  }

  /** Every request and sample in memory, not copied: for checks that run often and only read. */
  get rows(): { requests: readonly StreamRequest[]; samples: readonly PlayerSample[] } {
    return { requests: this.#requests, samples: this.#samples };
  }

  /** `range` is the request's Range header, for playlists that cut one file into segments. */
  listed(url: string, range?: string): Listed | undefined {
    // Players often add their own query, such as a viewer id, to the addresses a playlist lists.
    return this.#listed.get(rangeKey(url, range)) ?? this.#listed.get(url) ?? this.#listed.get(rangeKey(withoutQuery(url), range)) ?? this.#listed.get(withoutQuery(url));
  }

  /** Lets later requests wait for a manifest that is still being read, since it says what they are. Never for long. */
  reading(work: Promise<unknown>): void {
    const done = Promise.race([work, setTimeout(Timing.settleMs)]).catch(() => {}).finally(() => this.#reading.delete(done));
    this.#reading.add(done);
  }

  async settled(): Promise<void> {
    await Promise.all(this.#reading);
  }

  /** What a request was for, or null when it has nothing to do with the stream. */
  roleOf(url: string, method = 'GET', range?: string): RequestRole | null {
    if (!URL.canParse(url)) return null;
    const { documents } = this.session;
    const known = this.listed(url, range)?.role;
    if (known) return known;
    const document = this.#documentAt(url);
    if (document) return document.kind === DocumentKind.HlsMedia ? RequestRole.Playlist : RequestRole.Manifest;
    if (isManifestPath(url)) return documents.length ? RequestRole.Playlist : RequestRole.Manifest;
    if (MEDIA_PATH.test(new URL(url).pathname)) return RequestRole.Segment;
    // Licence requests are posts; a page about software licences is not one.
    const { host, pathname } = new URL(url);
    return method === 'POST' && LICENCE_URL.test(host + pathname) ? RequestRole.Licence : null;
  }

  /**
   * `picture`: FFmpeg's check of this segment, still running. The row waits for it, and the rows after it wait too,
   * so rows keep the order their requests finished in. When the capture ends, waiting rows are kept without scores.
   */
  addRequest(request: Omit<StreamRequest, 'no'>, picture?: Promise<Picture>): void {
    if (this.ended) return;
    const held = { request, waiting: Boolean(picture) };
    this.#held.push(held);
    void picture?.then((scores) => {
      Object.assign(held, { request: { ...request, picture: scores }, waiting: false });
      this.#release();
    });
    this.#release();
  }

  /** Rows go in once nothing before them waits for FFmpeg. */
  #release(): void {
    while (this.#held[0] && !this.#held[0].waiting) this.#push(this.#held.shift()!.request);
  }

  #push(request: Omit<StreamRequest, 'no'>): void {
    if (this.ended) return;
    const documentId = request.documentId ?? this.#documentAt(request.url)?.id;
    // A playlist that did not change since its last load is stored once.
    const previous = request.text === undefined ? undefined : this.#requests.findLast((r) => r.documentId === documentId && r.text !== undefined);
    const text = previous?.text === request.text ? undefined : request.text;
    const document = documentId ? this.session.documents.find((d) => d.id === documentId) : undefined;
    const kinds = request.tracks?.map((t) => t.kind);
    if (document && kinds?.length && kinds.join() !== document.tracks?.join()) {
      document.tracks = kinds;
      this.#changed();
    }
    const facts = text !== undefined && documentKind(text) === DocumentKind.HlsMedia ? mediaFacts(parseMedia(text, request.url)) : request.text === undefined ? undefined : previous?.facts;
    const key = rangeKey(request.url, request.requestHeaders.range);
    const injected = this.#injected.get(key);
    this.#injected.delete(key);
    if (request.server) this.streamServers.add(request.server);
    this.#nameNetwork(request.cdn.asn);
    this.#requests.push({ ...request, text, facts, sameTextAs: text === request.text ? undefined : previous?.no, documentId, injected, no: (this.#requests.at(-1)?.no ?? 0) + 1 });
    this.#captured();
  }

  /** Asks for a network's PeeringDB entry the first time one of its servers answers, and keeps it in the session. */
  #nameNetwork(asn: number | undefined): void {
    const lookup = this.#events.networks;
    if (asn === undefined || !lookup || this.#asked.has(asn)) return;
    this.#asked.add(asn);
    void lookup.lookup(asn).then((found) => {
      if (!found) return;
      (this.session.networks ??= {})[asn] = found;
      this.#changed();
    });
  }

  /** True once a segment of this playlist at this sequence has been decoded, by the player or by BitDog. */
  hasDecoded(documentId: string, sequence: number): boolean {
    // Rows still waiting for their picture check count too, so a segment is not fetched and checked again meanwhile.
    return [...this.#requests, ...this.#held.map((h) => h.request)].some((r) => r.documentId === documentId && r.sequence === sequence && r.tracks?.length);
  }

  addSample(sample: Omit<PlayerSample, 'at'>): void {
    if (this.ended) return;
    this.#samples.push({ ...sample, at: Date.now() - Date.parse(this.session.startedAt) });
    this.#captured();
  }

  /** `video` names the element across frames. Known kinds only, as a check on what came out of the page. */
  addPlayerEvents(events: (Omit<PageMediaEvent, 'video'> & { video: string })[]): void {
    const known = events.filter((e) => KNOWN_EVENTS.has(e.kind) && Number.isFinite(e.t) && Number.isFinite(e.position));
    if (this.ended || !known.length) return;
    const playback = (this.session.playback ??= []);
    // Dropping the oldest would rewrite startup and earlier stalls, so the list stops growing instead.
    if (playback.length + known.length > Limits.playerEvents) return this.addProblem(`More than ${Limits.playerEvents.toLocaleString()} video events. BitDog stopped adding new ones, so the viewer-experience numbers end here.`);
    const start = Date.parse(this.session.startedAt);
    playback.push(...known.map((e) => ({ at: e.t - start, video: e.video, kind: e.kind as PlayerEventKind, position: e.position, height: Number(e.height) || 0 })));
    this.#changed();
  }

  /** Media Source Extensions events from the page: successful appends are counted, the rest kept. Known kinds only. */
  addMseEvents(events: PageMediaEvent[]): void {
    const known = events.filter((e) => MSE_KINDS.has(e.kind) && Number.isFinite(e.t));
    if (this.ended || !known.length) return;
    const start = Date.parse(this.session.startedAt);
    const log = (this.session.mse ??= { appends: 0, appendedBytes: 0, events: [] });
    const size = (e: PageMediaEvent) => (Number.isFinite(e.bytes) ? Number(e.bytes) : undefined);
    const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, Limits.messageChars) : undefined);
    for (const e of known) {
      const at = e.t - start;
      if (e.kind === MseEventKind.Appended) Object.assign(log, { appends: log.appends + 1, appendedBytes: log.appendedBytes + (size(e) ?? 0), lastAppendAt: at });
      else if (log.events.length < Limits.mseEvents) log.events.push({ at, kind: e.kind as MseEventKind, mime: text(e.mime), bytes: size(e), message: text(e.message) });
    }
    this.#changed();
  }

  /** EME steps from the page. Known kinds and fields only; PSSH init data is reduced to its system IDs here and dropped. */
  addEmeEvents(events: PageMediaEvent[]): void {
    const known = events.filter((e) => EME_KINDS.has(e.kind) && Number.isFinite(e.t) && typeof e.eme === 'object');
    if (this.ended || !known.length) return;
    const log = (this.session.eme ??= []);
    const start = Date.parse(this.session.startedAt);
    const text = (value: unknown) => (typeof value === 'string' ? value.slice(0, Limits.messageChars) : undefined);
    const num = (value: unknown) => (Number.isFinite(value) ? Number(value) : undefined);
    const texts = (value: unknown) => (Array.isArray(value) ? value.slice(0, 20).flatMap((v) => text(v) ?? []) : undefined);
    for (const { t, kind, eme: e = {} } of known) {
      if (log.length >= Limits.mseEvents) return this.addProblem(`More than ${Limits.mseEvents.toLocaleString()} DRM events. BitDog stopped adding new ones.`);
      const event: EmeEvent = {
        at: t - start, kind: kind as EmeEventKind, session: num(e.session), keySystem: text(e.keySystem), robustness: texts(e.robustness), sessionType: text(e.sessionType),
        initDataType: text(e.initDataType), messageType: text(e.messageType), bytes: num(e.bytes), error: text(e.error), expiration: num(e.expiration),
        systemIds: typeof e.initData === 'string' ? psshSystemIds(Buffer.from(e.initData, 'base64')) : undefined,
        keys: Array.isArray(e.keys) ? e.keys.slice(0, 50).flatMap((k) => (/^[0-9a-f]{1,64}$/.test(String(k?.id)) ? [{ id: String(k.id), status: text(k.status) ?? '' }] : [])) : undefined,
      };
      log.push(Object.fromEntries(Object.entries(event).filter(([, v]) => v !== undefined)) as EmeEvent);
    }
    this.#changed();
  }

  /** The rung a playlist or a file it lists belongs to; empty when none is known. */
  rungOf(url: string, range?: string): string {
    const documentId = this.listed(url, range)?.documentId ?? this.#documentAt(url)?.id;
    const playlist = documentId ? groupStreams(this.session).flatMap((s) => s.playlists).find((p) => p.document?.id === documentId) : undefined;
    return playlist ? rungName(playlist) : '';
  }

  /** The newest text of the playlist at this address, if BitDog has it. */
  playlistText(url: string): string | undefined {
    return this.#documentAt(url)?.text;
  }

  addFaultRule(rule: ActiveFault): void {
    if (this.ended) return;
    (this.session.faults ??= { rules: [], injected: [] }).rules.push(rule);
    this.#changed();
  }

  /** A rule ran out or was removed: noted on the rule itself. */
  faultsChanged(): void {
    this.#changed();
  }

  /** A request BitDog changed. Its row in the request list is marked when it arrives. */
  addInjectedFault(fault: InjectedFault): void {
    if (this.ended) return;
    const log = (this.session.faults ??= { rules: [], injected: [] });
    if (log.injected.length < Limits.incidents) log.injected.push(fault);
    this.#injected.set(rangeKey(fault.url, fault.range), fault.ruleId);
    if (this.#injected.size > Limits.incidents) this.#injected.delete(this.#injected.keys().next().value!);
    this.#changed();
  }

  setTracks(document: CapturedDocument, tracks: TrackKind[]): void {
    if (this.ended) return;
    document.tracks = tracks;
    this.#changed();
  }

  setServers(servers: ServerStats[]): void {
    if (this.ended) return;
    this.session.servers = servers;
    this.#changed();
  }

  setConnections(connections: Connection[]): void {
    if (this.ended) return;
    this.session.connections = connections;
    this.#changed();
  }

  setCaptureInterface(name: string): void {
    if (this.ended) return;
    this.session.packetCapture = { ...this.session.packetCapture, interface: name };
    this.#changed();
  }

  /** Packet capture stopped working part way: the note says so instead of the numbers going quiet. */
  packetCaptureFailed(reason: string): void {
    this.session.packetCapture = { available: false, reason };
    this.#changed();
  }

  addProblem(problem: string): void {
    if (this.ended || this.session.problem?.includes(problem)) return;
    this.session.problem = this.session.problem ? `${this.session.problem} ${problem}` : problem;
    this.#changed();
  }

  addFailure(url: string, reason: string): void {
    if (this.ended) return;
    this.session.failures.push({ url, reason });
    this.#changed();
  }

  addPlayer(player: PlayerLibrary): void {
    if (this.ended || this.session.players.some((p) => p.name === player.name)) return;
    this.session.players.push(player);
    this.#changed();
  }

  addDrmSystem(system: string): void {
    if (this.ended || this.session.drmSystems.includes(system)) return;
    this.session.drmSystems.push(system);
    this.#changed();
  }

  addIncident(incident: Pick<Incident, 'source' | 'message' | 'role' | 'url' | 'range' | 'status'>): void {
    if (this.ended) return;
    const now = new Date().toISOString();
    const { incidents } = this.session;
    const same = incidents.find((i) => i.source === incident.source && i.message === incident.message && i.url === incident.url && i.range === incident.range);
    if (same) Object.assign(same, { count: same.count + 1, lastAt: now });
    else if (incidents.length < Limits.incidents) incidents.push({ ...incident, id: randomUUID(), firstAt: now, lastAt: now, count: 1 });
    else this.addProblem(`More than ${Limits.incidents} different failures. BitDog stopped adding new ones.`);
    this.#changed();
  }

  setDrm(attached: boolean): void {
    // Once seen it stays true: the page may move on to another video.
    if (this.ended || this.session.drmKeysAttached === true || this.session.drmKeysAttached === attached) return;
    this.session.drmKeysAttached = attached;
    this.#changed();
  }

  recording(): void {
    if (this.ended) return;
    this.session.status = SessionStatus.Recording;
    this.#changed();
  }

  end(error?: string): void {
    if (this.ended) return;
    // Segments still waiting for FFmpeg are evidence too: they are kept, marked as not checked.
    this.picture.stop();
    for (const held of this.#held.filter((h) => h.waiting)) Object.assign(held, { request: { ...held.request, picture: { skipped: PictureSkip.Ended } }, waiting: false });
    this.#release();
    this.session.status = error ? SessionStatus.Failed : SessionStatus.Ended;
    this.session.error = error;
    this.session.endedAt = new Date().toISOString();
    clearTimeout(this.#saveTimer);
    clearTimeout(this.#notifyTimer);
    clearTimeout(this.#captureTimer);
    clearTimeout(this.#timingTimer);
    this.#sendCapture();
    this.#save();
    this.#events.onChange();
  }

  /** By the address that answered, after redirects, or by the one that was asked for. */
  #documentAt(url: string): CapturedDocument | undefined {
    return this.session.documents.find((d) => d.url === url) ?? findDocument(this.session.documents, url, DocumentKind.HlsMedia);
  }

  /**
   * Segments stay known after they leave the live window, because players ask for them late. The oldest are dropped
   * once there are many, since signed addresses change on every reload. `text` can be a delta update.
   */
  #index(document: CapturedDocument, text: string, url: string): void {
    if (document.kind !== DocumentKind.HlsMedia) return;
    const { segments, initUrl, initRange, keyUrls, keys, unfinished, lowLatency } = parseMedia(text, url);
    const { id: documentId } = document;
    const init = initUrl ? rangeKey(initUrl, initRange) : null;
    if (init) this.#remember(init, { role: RequestRole.Init, documentId });
    keyUrls.forEach((key) => this.#remember(key, { role: RequestRole.Key, documentId }));
    // PROGRAM-DATE-TIME holds for the segment it stands on; the ones after it follow on by their durations.
    let pdt: number | undefined;
    for (const s of segments) {
      const stated = s.programDateTime?.getTime();
      pdt = stated !== undefined && Number.isFinite(stated) ? stated : s.discontinuity ? undefined : pdt;
      const listed = { role: RequestRole.Segment, documentId, sequence: s.sequence, duration: s.duration, initUrl: init, encrypted: keys.length > 0, pdt, discontinuity: s.discontinuity };
      this.#remember(rangeKey(s.url, s.range), listed);
      s.parts.forEach((part) => this.#remember(part, { ...listed, role: RequestRole.Part }));
      if (pdt !== undefined) pdt += s.duration * 1000;
    }
    // Parts of the segment still being made, and the hinted next part, are fetched before it is listed whole.
    const partOf = { role: RequestRole.Part, documentId, initUrl: init, encrypted: keys.length > 0 };
    unfinished?.parts.forEach((part) => this.#remember(part, { ...partOf, sequence: unfinished.sequence }));
    if (lowLatency?.preloadHint) this.#remember(lowLatency.preloadHint, { ...partOf, sequence: unfinished?.sequence ?? (segments.at(-1)?.sequence ?? 0) + 1 });
  }

  /** Each address is kept as listed and without its query, so a player's own query still finds it. */
  #remember(key: string, listed: Listed): void {
    for (const k of new Set([key, withoutQuery(key)])) {
      this.#listed.delete(k);
      this.#listed.set(k, listed);
    }
    while (this.#listed.size > Limits.listed) this.#listed.delete(this.#listed.keys().next().value!);
  }

  /** The timing checks need every request; they run once in a while, not on every one. */
  #checkTiming(): void {
    this.#timingTimer ??= globalThis.setTimeout(() => {
      this.#timingTimer = undefined;
      const streams = groupStreams(this.session);
      const playlists = new Map(streams.flatMap((s) => s.playlists).flatMap((p) => (p.document ? [[p.document.id, rungName(p)] as const] : [])));
      const { findings, behindLive } = timingFindings({ requests: this.#requests, rungOf: (id) => (id && playlists.get(id)) || '', startedAt: Date.parse(this.session.startedAt), throttle: this.session.throttle, seeks: seeksOf(this.session) });
      this.session.timing = { findings, behindLive: behindLive.slice(-Limits.livePoints) };
      this.#changed();
    }, Timing.checksMs);
  }

  #captured(): void {
    this.#checkTiming();
    this.#captureTimer ??= globalThis.setTimeout(() => {
      this.#captureTimer = undefined;
      this.#sendCapture();
    }, Timing.notifyMs);
  }

  /** Only what is new: to the dashboard, and onto the end of the session's capture file. Then older requests leave memory. */
  #sendCapture(): void {
    const batch = { sessionId: this.session.id, requests: this.#requests.filter((r) => r.no > this.#sent.requests), samples: this.#samples.slice(this.#sent.samples) };
    if (!batch.requests.length && !batch.samples.length) return;
    this.#sent = { requests: this.#requests.at(-1)?.no ?? 0, samples: this.#samples.length };
    this.#events.onCapture({ ...batch, requests: batch.requests.map(lightRequest) });
    try {
      mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
      const line = `${JSON.stringify(batch)}\n`;
      appendFileSync(join(this.#dir, CAPTURE_FILE), line, { mode: 0o600 });
      const bytes = Buffer.byteLength(line);
      if (batch.requests[0]) this.#batches.push({ first: batch.requests[0].no, offset: this.#fileBytes, bytes });
      this.#fileBytes += bytes;
    } catch (err) {
      this.addProblem(`This session is not being saved: ${(err as Error).message}`);
    }
    this.#requests.splice(0, this.#requests.length - REQUEST_WINDOW);
  }

  #changed(): void {
    this.#notifyTimer ??= globalThis.setTimeout(() => {
      this.#notifyTimer = undefined;
      this.#events.onChange();
    }, Timing.notifyMs);
    this.#saveTimer ??= globalThis.setTimeout(() => {
      this.#saveTimer = undefined;
      this.#save();
    }, Timing.saveMs);
  }

  /** Written beside the old file and then swapped in, so a crash never leaves half a session. */
  #save(): void {
    const file = join(this.#dir, SESSION_FILE);
    try {
      // Manifest URLs often carry access tokens, so only this user may read the folder.
      mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
      // Media playlist texts go to their own file, and only when they change, so a long DVR window is not rewritten every second.
      const changed = this.session.documents.filter((d) => d.kind === DocumentKind.HlsMedia && this.#savedTexts.get(d.id) !== d.textAt);
      if (changed.length) appendFileSync(join(this.#dir, DOCUMENTS_FILE), changed.map(({ id, textAt, text }) => `${JSON.stringify({ id, textAt, text })}\n`).join(''), { mode: 0o600 });
      changed.forEach((d) => this.#savedTexts.set(d.id, d.textAt));
      writeFileSync(`${file}.tmp`, JSON.stringify(lightSession(this.session)), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (err) {
      this.session.problem = `This session is not being saved: ${(err as Error).message}`;
      this.#events.onChange();
    }
  }
}
