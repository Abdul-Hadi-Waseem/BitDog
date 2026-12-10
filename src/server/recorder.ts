import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { CaptureBatch, PlayerSample, ServerStats, StreamRequest } from '../shared/capture.ts';
import { DocumentKind, FetchedBy, RequestRole, SESSION_VERSION, SessionStatus, type InputKind } from '../shared/constants.ts';
import { documentKind, mediaFacts, parseMedia, rangeKey } from '../shared/hls.ts';
import { MseEventKind, type CapturedDocument, type Incident, type PlayerLibrary, type Session } from '../shared/session.ts';
import { findDocument, groupStreams, rungName } from '../shared/streams.ts';
import { timingFindings } from '../shared/timing.ts';
import { lightRequest, lightSession } from '../shared/wire.ts';
import type { TrackKind } from '../shared/tracks.ts';
import { CAPTURE_FILE, DOCUMENTS_FILE, Limits, SESSION_FILE, SESSIONS_FOLDER, Timing } from './config.ts';
import { isManifestPath, LICENCE_URL, MEDIA_PATH, type PageMediaEvent } from './detect.ts';
import { PlayerEventKind } from '../shared/playback.ts';

const KNOWN_EVENTS: ReadonlySet<string> = new Set(Object.values(PlayerEventKind));
const MSE_KINDS: ReadonlySet<string> = new Set(Object.values(MseEventKind));
import { packetCapture } from './packets.ts';

/** Whether packets can be captured, without the path to tshark. */
function canCapture() {
  const { available, reason } = packetCapture();
  return { available, reason };
}

export type FetchedText = { requestedUrl: string; url: string; text: string };

/** What the playlists say about one address. */
type Listed = { role: RequestRole; documentId: string; sequence?: number; duration?: number; initUrl?: string | null; encrypted?: boolean; pdt?: number; discontinuity?: boolean };

export type RecorderEvents = { onChange: () => void; onCapture: (batch: CaptureBatch) => void };

/** Holds one session, tells the dashboard about changes and saves them to the session's own folder. */
export class Recorder {
  readonly session: Session;
  readonly #dir: string;
  readonly #events: RecorderEvents;
  readonly #requests: StreamRequest[] = [];
  readonly #samples: PlayerSample[] = [];
  readonly #listed = new Map<string, Listed>();
  readonly #reading = new Set<Promise<unknown>>();
  #sent = { requests: 0, samples: 0 };
  #captureTimer: NodeJS.Timeout | undefined;
  #timingTimer: NodeJS.Timeout | undefined;
  /** When each document's text was last written to the documents file. */
  readonly #savedTexts = new Map<string, string>();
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
    const request = this.#requests[no - 1];
    return request?.sameTextAs ? { ...request, text: this.#requests[request.sameTextAs - 1]?.text } : request;
  }

  /** Everything already sent out, for a dashboard that connects late. The rest reaches it with the next batch. */
  get capture(): CaptureBatch {
    return { sessionId: this.session.id, requests: this.#requests.slice(0, this.#sent.requests), samples: this.#samples.slice(0, this.#sent.samples) };
  }

  /** `range` is the request's Range header, for playlists that cut one file into segments. */
  listed(url: string, range?: string): Listed | undefined {
    return this.#listed.get(rangeKey(url, range)) ?? this.#listed.get(url);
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

  addRequest(request: Omit<StreamRequest, 'no'>): void {
    if (this.ended) return;
    if (this.#requests.length >= Limits.requests) return this.addProblem(`More than ${Limits.requests.toLocaleString()} requests. BitDog stopped adding new ones; open the stream again to keep capturing.`);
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
    this.#requests.push({ ...request, text, facts, sameTextAs: text === request.text ? undefined : previous?.no, documentId, no: this.#requests.length + 1 });
    this.#captured();
  }

  /** True once a segment of this playlist at this sequence has been decoded, by the player or by BitDog. */
  hasDecoded(documentId: string, sequence: number): boolean {
    return this.#requests.some((r) => r.documentId === documentId && r.sequence === sequence && r.tracks?.length);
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

  addIncident(incident: Pick<Incident, 'source' | 'message' | 'role' | 'url' | 'status'>): void {
    if (this.ended) return;
    const now = new Date().toISOString();
    const { incidents } = this.session;
    const same = incidents.find((i) => i.source === incident.source && i.message === incident.message && i.url === incident.url);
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

  #remember(key: string, listed: Listed): void {
    this.#listed.delete(key);
    this.#listed.set(key, listed);
    if (this.#listed.size > Limits.listed) this.#listed.delete(this.#listed.keys().next().value!);
  }

  /** The timing checks need every request; they run once in a while, not on every one. */
  #checkTiming(): void {
    this.#timingTimer ??= globalThis.setTimeout(() => {
      this.#timingTimer = undefined;
      const streams = groupStreams(this.session);
      const playlists = new Map(streams.flatMap((s) => s.playlists).flatMap((p) => (p.document ? [[p.document.id, rungName(p)] as const] : [])));
      const { findings, behindLive } = timingFindings({ requests: this.#requests, rungOf: (id) => (id && playlists.get(id)) || '', startedAt: Date.parse(this.session.startedAt), throttle: this.session.throttle });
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

  /** Only what is new: to the dashboard, and onto the end of the session's capture file. */
  #sendCapture(): void {
    const batch = { sessionId: this.session.id, requests: this.#requests.slice(this.#sent.requests), samples: this.#samples.slice(this.#sent.samples) };
    if (!batch.requests.length && !batch.samples.length) return;
    this.#sent = { requests: this.#requests.length, samples: this.#samples.length };
    this.#events.onCapture({ ...batch, requests: batch.requests.map(lightRequest) });
    try {
      mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
      appendFileSync(join(this.#dir, CAPTURE_FILE), `${JSON.stringify(batch)}\n`, { mode: 0o600 });
    } catch (err) {
      this.addProblem(`This session is not being saved: ${(err as Error).message}`);
    }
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
