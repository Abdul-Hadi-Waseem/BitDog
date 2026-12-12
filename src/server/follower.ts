import { CacheResult, DocumentKind, FetchedBy, RequestRole } from '../shared/constants.ts';
import { parseMedia, type MediaPlaylist, type Segment } from '../shared/hls.ts';
import type { CapturedDocument } from '../shared/session.ts';
import { groupStreams } from '../shared/streams.ts';
import { Limits, Timing } from './config.ts';
import type { Fetched, FetchBytes } from './fetch.ts';
import type { Recorder } from './recorder.ts';
import { readSegment, readTracks } from './tracks.ts';
import { readCdn } from './cdn.ts';
import { hideSecrets } from './headers.ts';
import PQueue from 'p-queue';
import type { StreamRequest } from '../shared/capture.ts';
import type { Picture } from '../shared/picture.ts';

const AES_128 = 'AES-128';
const round = (ms: number) => Number(ms.toFixed(1));

/** What a whole segment holds, or why that is not known. */
async function decode(bytes: Uint8Array): Promise<Pick<StreamRequest, 'tracks' | 'tracksError'>> {
  try {
    const tracks = await readSegment(bytes);
    return tracks.length ? { tracks } : { tracksError: 'No audio or video was found in it' };
  } catch (err) {
    return { tracksError: (err as Error).message };
  }
}

/**
 * A player only loads the rungs it plays. The follower reads every other playlist a master lists, keeps live ones
 * current, and decodes one segment of each to see which tracks it holds.
 *
 * With `followSegments`, used when there is no player, it also does what a player would: records every playlist load
 * and fetches and decodes every new segment of every rung, so all checks have data.
 */
export class Follower {
  readonly #recorder: Recorder;
  readonly #fetchers = new Map<string, FetchBytes>();
  readonly #tries = new Map<string, { at: number; failures: number; textAt?: string }>();
  /** Playlists being loaded now: like a player, BitDog never asks for one again before the last answer came. */
  readonly #loading = new Set<string>();
  readonly #tracksTried = new Set<string>();
  readonly #sampled = new Set<string>();
  readonly #followSegments: boolean;
  /** The newest sequence already fetched, per playlist. */
  readonly #fetchedUpTo = new Map<string, number>();
  readonly #inits = new Map<string, Uint8Array>();
  readonly #segments = new PQueue({ concurrency: Limits.segmentFetches });
  readonly #timer: NodeJS.Timeout;

  constructor(recorder: Recorder, { followSegments = false } = {}) {
    this.#recorder = recorder;
    this.#followSegments = followSegments;
    this.#timer = setInterval(() => void this.pass(), Timing.followMs);
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#segments.clear();
  }

  /** `fetchBytes` is how this document was reached, so its playlists and segments are asked for the same way. */
  add(document: CapturedDocument, fetchBytes: FetchBytes): void {
    this.#fetchers.set(document.id, fetchBytes);
  }

  async pass(): Promise<void> {
    if (this.#recorder.ended) return;
    await Promise.all(groupStreams(this.#recorder.session).flatMap(({ root, playlists }) => {
      const fetchBytes = this.#fetchers.get(root.id);
      if (!fetchBytes || root.kind === DocumentKind.Dash) return [];
      if (!this.#followSegments) void this.#sampleRungs(root.id, playlists.flatMap((p) => (p.variant && p.document ? [p.document] : [])), fetchBytes);
      const wanted = root.kind === DocumentKind.HlsMedia ? [{ url: root.requestedUrl, document: root }] : playlists;
      return wanted.flatMap(({ url, document }) => [this.#refresh(url, document, fetchBytes), this.#readTracks(document, fetchBytes)]);
    }));
  }

  async #refresh(url: string, document: CapturedDocument | undefined, fetchBytes: FetchBytes): Promise<void> {
    if (this.#loading.has(url)) return;
    const tried = this.#tries.get(url) ?? { at: 0, failures: 0 };
    if (document) {
      const media = document.facts;
      // As a player does: once per target duration, counted from when the last load began (RFC 8216, 6.3.4).
      const dueMs = Math.max(Timing.followMs, (media?.targetDuration ?? 0) * 1000);
      // BitDog's own last load counts from when it began; a load by the player counts from when it was read.
      const last = document.textAt === tried.textAt ? tried.at : Math.max(Date.parse(document.textAt), tried.at);
      // After failures it waits longer each time, but never gives up: a CDN can recover.
      const backoffMs = Math.min(Timing.followMaxMs, dueMs * 2 ** tried.failures);
      if (media?.playback === 'On-demand' || Date.now() - last < backoffMs) return;
    } else if (tried.at) return;
    this.#tries.set(url, { ...tried, at: Date.now() });
    const started = Date.now();
    this.#loading.add(url);
    try {
      const fetched = await fetchBytes(url);
      const text = new TextDecoder().decode(fetched.bytes);
      const added = this.#recorder.addDocument({ requestedUrl: url, url: fetched.url, text }, FetchedBy.BitDog);
      if (!added) throw new Error('The answer was not a playlist');
      this.#tries.set(url, { at: started, failures: 0, textAt: added.textAt });
      if (!this.#followSegments) return;
      this.#record(url, started, RequestRole.Playlist, fetched, { documentId: added.id, text });
      this.#fetchNewSegments(added, fetchBytes);
    } catch (err) {
      this.#tries.set(url, { at: Date.now(), failures: tried.failures + 1 });
      if (!document) this.#recorder.addFailure(url, (err as Error).message);
      if (this.#followSegments) this.#recordFailure(url, started, RequestRole.Playlist, err as Error, document?.id);
    } finally {
      this.#loading.delete(url);
    }
  }

  /**
   * Decodes one segment of every video rung at the same sequence, once per stream. Only then can rungs be compared
   * with each other, such as whether their keyframes line up.
   */
  async #sampleRungs(streamId: string, rungs: CapturedDocument[], fetchBytes: FetchBytes): Promise<void> {
    if (rungs.length < 2 || this.#sampled.has(streamId)) return;
    const lists = rungs.map((document) => ({ document, media: parseMedia(document.text, document.url) }));
    const common = lists.map(({ media }) => new Set(media.segments.map((s) => s.sequence))).reduce((a, b) => a.intersection(b));
    const live = lists.some(({ media }) => !media.endList);
    // Live: the newest but one, so it is still there. On demand: the second, since the first is often special.
    const sequence = [...common].toSorted((a, b) => a - b).at(live ? -2 : 1);
    if (sequence === undefined) return;
    this.#sampled.add(streamId);
    for (const { document, media } of lists) {
      if (this.#recorder.hasDecoded(document.id, sequence)) continue;
      const segment = media.segments.find((s) => s.sequence === sequence)!;
      const started = Date.now();
      try {
        const init = media.initUrl ? (await fetchBytes(media.initUrl)).bytes : undefined;
        const { bytes, server } = await fetchBytes(segment.url);
        const whole = init ? Buffer.concat([init, bytes]) : bytes;
        const tracks = await readSegment(whole);
        // The same sequence on every rung: the one place picture scores compare like with like.
        const picture = tracks.length ? this.#recorder.picture.check(whole, tracks) : undefined;
        this.#recorder.addRequest({
          fetchedBy: FetchedBy.BitDog, role: RequestRole.Segment, method: 'GET', url: segment.url, status: 200, at: started - Date.parse(this.#recorder.session.startedAt),
          documentId: document.id, sequence, duration: segment.duration, bytes: bytes.length, server, tracks, timing: { total: Date.now() - started },
          cdn: { cache: CacheResult.Unknown }, requestHeaders: {}, responseHeaders: {}, ...this.#recorder.listed(segment.url) && { pdt: this.#recorder.listed(segment.url)!.pdt },
        }, picture);
      } catch (err) {
        this.#recorder.addFailure(segment.url, `Could not measure this rung: ${(err as Error).message}`);
      }
    }
  }

  /** Records one of BitDog's own requests as a row, the same way the player's are recorded. */
  #record(url: string, started: number, role: RequestRole, fetched: Fetched, extra: Partial<StreamRequest> = {}, picture?: Promise<Picture>): void {
    this.#recorder.addRequest({
      fetchedBy: FetchedBy.BitDog, role, method: 'GET', url, status: fetched.status, at: started - Date.parse(this.#recorder.session.startedAt), bytes: fetched.bytes.length, server: fetched.server,
      timing: { firstByte: round(fetched.firstByte), download: round(fetched.total - fetched.firstByte), total: round(fetched.total) },
      cdn: readCdn(fetched.headers, fetched.server), requestHeaders: {}, responseHeaders: hideSecrets(fetched.headers), ...extra,
    }, picture);
  }

  #recordFailure(url: string, started: number, role: RequestRole, err: Error, documentId?: string): void {
    const status = Number(/^HTTP (\d+)/.exec(err.message)?.[1]) || undefined;
    this.#recorder.addRequest({
      fetchedBy: FetchedBy.BitDog, role, method: 'GET', url, status, error: status ? undefined : err.message, documentId, at: started - Date.parse(this.#recorder.session.startedAt),
      timing: {}, cdn: { cache: CacheResult.Unknown }, requestHeaders: {}, responseHeaders: {},
    });
  }

  /** Like a player: on the first load only the newest segment, then every segment that appears. */
  #fetchNewSegments(document: CapturedDocument, fetchBytes: FetchBytes): void {
    const media = parseMedia(document.text, document.url);
    const newest = media.segments.at(-1)?.sequence;
    if (newest === undefined) return;
    const from = this.#fetchedUpTo.get(document.id) ?? newest - 1;
    this.#fetchedUpTo.set(document.id, Math.max(from, newest));
    for (const segment of media.segments.filter((s) => s.sequence > from)) {
      void this.#segments.add(() => this.#fetchSegment(document, media, segment, fetchBytes));
    }
  }

  async #fetchSegment(document: CapturedDocument, media: MediaPlaylist, segment: Segment, fetchBytes: FetchBytes): Promise<void> {
    if (this.#recorder.ended) return;
    const started = Date.now();
    const listed = this.#recorder.listed(segment.url);
    const context = { documentId: document.id, sequence: segment.sequence, duration: segment.duration, pdt: listed?.pdt, discontinuity: segment.discontinuity };
    try {
      const init = media.initUrl ? await this.#init(media.initUrl, fetchBytes) : undefined;
      const fetched = await fetchBytes(segment.url);
      const head = Buffer.from(fetched.bytes.subarray(0, Limits.headBytes)).toString('base64');
      const whole = init ? Buffer.concat([init, fetched.bytes]) : fetched.bytes;
      const decoded: Pick<StreamRequest, 'tracks' | 'tracksError' | 'tracksHidden'> = media.keys.length ? { tracksError: 'It is encrypted', tracksHidden: true } : await decode(whole);
      const picture = decoded.tracks && this.#recorder.picture.check(whole, decoded.tracks);
      this.#record(segment.url, started, RequestRole.Segment, fetched, { ...context, head, ...decoded }, picture);
    } catch (err) {
      this.#recordFailure(segment.url, started, RequestRole.Segment, err as Error, document.id);
    }
  }

  async #init(url: string, fetchBytes: FetchBytes): Promise<Uint8Array> {
    const key = url.split('?')[0]!;
    const known = this.#inits.get(key);
    if (known) return known;
    const { bytes } = await fetchBytes(url);
    this.#inits.set(key, bytes);
    return bytes;
  }

  async #readTracks(document: CapturedDocument | undefined, fetchBytes: FetchBytes): Promise<void> {
    if (!document || document.kind !== DocumentKind.HlsMedia || this.#tracksTried.has(document.id)) return;
    const media = parseMedia(document.text, document.url);
    // The newest segment, whole: in a live window the oldest may be gone, and an MPEG-TS segment can carry its
    // first audio well after its first few kilobytes.
    const url = media.initUrl ?? media.segments.at(-1)?.url;
    if (!url) return;
    this.#tracksTried.add(document.id);
    if (!media.initUrl && media.keys.some((k) => k.method === AES_128)) return;
    try {
      const tracks = await readTracks((await fetchBytes(url, media.initUrl ? Limits.trackBytes : undefined)).bytes);
      if (tracks) this.#recorder.setTracks(document, tracks);
    } catch {
      // The answer then rests on the manifest, and says so.
    }
  }
}
