import PQueue from 'p-queue';
import type { CaptureBatch, StreamRequest } from '../shared/capture.ts';
import { lightRequest } from '../shared/wire.ts';
import { DocumentKind, FetchedBy, InputKind, THROTTLE_NEEDS_PAGE, type Throttle } from '../shared/constants.ts';
import { parseMedia } from '../shared/hls.ts';
import type { Session } from '../shared/session.ts';
import { isHttpUrl } from '../shared/streams.ts';
import { FAULTS_NEED_PAGE } from '../shared/faults.ts';
import { capturePage, NO_BROWSER, type PageCapture } from './browser.ts';
import { isManifestPath } from './detect.ts';
import { directFetcher } from './fetch.ts';
import { Follower } from './follower.ts';
import { startPacketCapture } from './packets.ts';
import { NetworkLookup } from './peeringdb.ts';
import { Recorder } from './recorder.ts';
import { loadSaved, type Saved } from './saved.ts';

export type EngineEvents = { onSession: (session: Session) => void; onCapture: (batch: CaptureBatch) => void };
/** `packets: false` skips packet capture, for tests that must not read this Mac's network traffic. */
export type CaptureOptions = { dataDir: string; headless?: boolean; packets?: boolean };

/** Runs one capture at a time: the kept Chrome profile can only be open once. */
export class CaptureEngine {
  readonly #options: CaptureOptions;
  readonly #networks: NetworkLookup;
  readonly #events: EngineEvents;
  #recorder: Recorder | undefined;
  /** A saved session being looked at instead of a live one. */
  #viewing: Saved | undefined;
  #stopCapture: (() => Promise<void>) | undefined;
  #throttle: PageCapture['throttle'] | undefined;
  #faults: PageCapture['faults'] | undefined;
  /** Cuts short a slow server, so Stop and Quit never wait for it. */
  #abort = new AbortController();
  readonly #queue = new PQueue({ concurrency: 1 });

  constructor(options: CaptureOptions, events: EngineEvents) {
    this.#options = options;
    this.#networks = new NetworkLookup(options.dataDir);
    this.#events = events;
  }

  get session(): Session | null {
    return this.#viewing?.session ?? this.#recorder?.session ?? null;
  }

  /** The list as sent to the dashboard: rows without bodies. */
  get capture(): CaptureBatch | null {
    const capture = this.#viewing?.capture ?? this.#recorder?.capture;
    return capture ? { ...capture, requests: capture.requests.map(lightRequest) } : null;
  }

  /** The live capture's rows in memory, not copied, for checks that run often. Undefined while a saved session is shown. */
  get rows(): Recorder['rows'] | undefined {
    return this.#viewing ? undefined : this.#recorder?.rows;
  }

  /** One request with its body. */
  request(no: number): StreamRequest | undefined {
    return this.#viewing ? this.#viewing.request(no) : this.#recorder?.request(no);
  }

  /** The newest full text of a manifest or playlist. */
  documentText(id: string): string | undefined {
    return this.session?.documents.find((d) => d.id === id)?.text;
  }

  /**
   * `headers` are sent with every request BitDog makes for a manifest address, for CDNs that check them.
   * `keepSignedIn` opens a page in the saved profile with its logins, instead of a clean one.
   */
  start(url: string, headers: Record<string, string> = {}, keepSignedIn = false): Promise<void> {
    this.#abort.abort();
    const { signal } = (this.#abort = new AbortController());
    return this.#queue.add(async () => {
      await this.#stopCurrent();
      this.#viewing = undefined;
      const kind = isManifestPath(url) ? InputKind.Manifest : InputKind.Page;
      const recorder: Recorder = new Recorder(this.#options.dataDir, url, kind, Object.keys(headers), { onChange: () => this.#events.onSession(recorder.session), onCapture: this.#events.onCapture, networks: this.#networks });
      this.#recorder = recorder;
      try {
        if (kind === InputKind.Manifest) this.#stopCapture = await readManifest(recorder, url, signal, headers, this.#options.packets);
        else ({ stop: this.#stopCapture, throttle: this.#throttle, faults: this.#faults } = await capturePage(recorder, url, { ...this.#options, keepSignedIn }));
      } catch (err) {
        recorder.end(signal.aborted ? undefined : explain(err as Error));
      }
    });
  }

  /** Limits the network of the page being captured, and notes when. Returns what went wrong, or null. */
  async throttle(name: string, limit: Throttle | null): Promise<string | null> {
    const recorder = this.#recorder;
    if (this.#viewing || !recorder || recorder.ended) return 'Nothing is being captured.';
    if (!this.#throttle) return recorder.session.input.kind === InputKind.Manifest ? THROTTLE_NEEDS_PAGE : 'The page is still opening.';
    await this.#throttle(limit);
    // Saved with the session's next write, which Stop always makes.
    (recorder.session.throttle ??= []).push({ at: Date.now() - Date.parse(recorder.session.startedAt), name, limit });
    this.#events.onSession(recorder.session);
    return null;
  }

  /** The fault injector of the page being captured, or why there is none. */
  get faults(): PageCapture['faults'] | string {
    const recorder = this.#recorder;
    if (this.#viewing || !recorder || recorder.ended) return 'Nothing is being captured.';
    return this.#faults ?? (recorder.session.input.kind === InputKind.Manifest ? FAULTS_NEED_PAGE : 'The page is still opening.');
  }

  stop(): Promise<void> {
    this.#abort.abort();
    return this.#queue.add(() => this.#stopCurrent());
  }

  /** Shows a saved session in place of the live one. False when there is no such session. */
  open(id: string): Promise<boolean> {
    this.#abort.abort();
    return this.#queue.add(async () => {
      const saved = loadSaved(this.#options.dataDir, id);
      if (!saved) return false;
      await this.#stopCurrent();
      this.#viewing = saved;
      this.#events.onSession(saved.session);
      this.#events.onCapture({ ...saved.capture, requests: saved.capture.requests.map(lightRequest) });
      return true;
    });
  }

  async #stopCurrent(): Promise<void> {
    await this.#stopCapture?.();
    this.#stopCapture = undefined;
    this.#throttle = undefined;
    this.#faults = undefined;
    this.#recorder?.end();
  }
}

/** The address as typed, with https:// added when there is no scheme. Null when it isn't a web address. */
export function normaliseUrl(typed: string): string | null {
  const trimmed = typed.trim();
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return trimmed && isHttpUrl(url) ? new URL(url).href : null;
}

async function readManifest(recorder: Recorder, url: string, signal: AbortSignal, headers: Record<string, string>, packets?: boolean): Promise<() => Promise<void>> {
  recorder.recording();
  const fetchBytes = directFetcher(signal, headers);
  // Started before the first fetch, so BitDog's own connections are seen opening and told apart from other apps'.
  const stopPackets = await startPacketCapture(recorder, packets);
  // No player here, so BitDog plays its part: it follows every rung and fetches each new segment.
  const follower = new Follower(recorder, { followSegments: true });
  try {
    const { url: finalUrl, bytes } = await fetchBytes(url);
    const document = recorder.addDocument({ requestedUrl: url, url: finalUrl, text: new TextDecoder().decode(bytes) }, FetchedBy.BitDog);
    if (!document) throw new Error('That address did not return an HLS or DASH manifest');
    follower.add(document, fetchBytes);
    // First the playlists the manifest lists, then the tracks inside them.
    await follower.pass();
    await follower.pass();
  } catch (err) {
    follower.stop();
    stopPackets();
    throw err;
  }
  const live = recorder.session.documents.some((d) => d.kind === DocumentKind.HlsMedia && !parseMedia(d.text, d.url).endList);
  if (!live) {
    follower.stop();
    stopPackets();
    recorder.end();
  }
  return async () => {
    follower.stop();
    stopPackets();
  };
}

function explain(err: Error): string {
  if (/distribution 'chrome' is not found/i.test(err.message)) return NO_BROWSER;
  if (/ProcessSingleton|existing browser session|profile.*in use/i.test(err.message)) return "BitDog's Chrome window is already open from another run. Close it and try again.";
  return err.message.split('\n')[0] ?? 'Something went wrong';
}
