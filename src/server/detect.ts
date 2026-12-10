import { Limits } from './config.ts';

const MANIFEST_PATH = /\.(m3u8?|mpd)$/i;
export const MEDIA_PATH = /\.(ts|m4s|mp4|m4v|m4a|cmfv|cmfa|aac|ac3|ec3|vtt)$/i;
export const LICENCE_URL = /licen[sc]e|widevine|playready|fairplay|[./_-]drm[./_-]/i;
const MANIFEST_TYPE = /mpegurl|dash\+xml/i;
const NEVER_MANIFEST_TYPE = /^(video|audio|image|font)\/|text\/(html|css|javascript|event-stream)|application\/(javascript|json|wasm)/i;
const SNIFFED_RESOURCES = new Set(['xhr', 'fetch', 'media', 'other', 'document']);

export function isManifestPath(url: string): boolean {
  return MANIFEST_PATH.test(new URL(url).pathname);
}

/** The name or the content type says it is a manifest. */
export function looksLikeManifest(url: string, contentType: string): boolean {
  return isManifestPath(url) || MANIFEST_TYPE.test(contentType);
}

/** Nothing says so, but it is worth reading: many sites serve manifests with odd names and types. */
export function mayBeManifest(url: string, resourceType: string, contentType: string, contentLength: string | undefined): boolean {
  // Reading these never holds up the request list, so one that never ends costs nothing but itself.
  if (Number(contentLength ?? 0) > Limits.sniffBytes || MEDIA_PATH.test(new URL(url).pathname)) return false;
  return SNIFFED_RESOURCES.has(resourceType) && !NEVER_MANIFEST_TYPE.test(contentType) && !/octet-stream/i.test(contentType);
}

/** hls.js keeps its event names when minified, so a copy bundled into a site's own script still shows. */
export const HLS_JS_MARKER = 'hlsManifestLoaded';
export const HLS_JS_NAME = 'hls.js';

export type MediaFailure = { source: 'video' | 'drm'; message: string };
/** A media event as the page saw it: `seq` counts up in each frame, `t` is ms since 1970, `video` numbers the element. */
export type PageMediaEvent = { seq: number; video: number; kind: string; t: number; position: number; height: number };
export type VideoFacts = { position: number; buffer: number; width: number; height: number; paused: boolean; dropped: number; frames: number };
/** `events`: every video's media events after `since`, read without removing them, so a read that times out loses none. */
export type PageFacts = { playing: VideoFacts | null; events: PageMediaEvent[]; drmSystems: string[]; failures: MediaFailure[]; players: { name: string; evidence: string }[]; drm: boolean; hasVideo: boolean; sources: string[] };

/** Runs inside the page, so it can't use anything from outside its own body. */
export function readPageFacts(since: number): PageFacts {
  const globals = {
    Hls: 'hls.js', shaka: 'Shaka Player', videojs: 'Video.js', dashjs: 'dash.js', jwplayer: 'JW Player', bitmovin: 'Bitmovin',
    THEOplayer: 'THEOplayer', flowplayer: 'Flowplayer', Clappr: 'Clappr', Plyr: 'Plyr',
  };
  const selectors = { '.video-js': 'Video.js', '.jwplayer': 'JW Player', '.shaka-video-container': 'Shaka Player', '.plyr': 'Plyr' };
  // An element with id="videojs" also shows up as window.videojs.
  const isLibrary = (value: unknown) => typeof value === 'function' || (typeof value === 'object' && value !== null && !(value instanceof Element) && !(value instanceof HTMLCollection));
  const videos = [...document.querySelectorAll('video')];
  // The largest one that has media: pages also carry previews and ads.
  const main = videos.filter((v) => v.readyState > 0).toSorted((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  const ranges = main ? Array.from({ length: main.buffered.length }, (_, i) => [main.buffered.start(i), main.buffered.end(i)] as const) : [];
  const ahead = main ? ranges.find(([start, end]) => start <= main.currentTime + 0.1 && end > main.currentTime) : undefined;
  const quality = main?.getVideoPlaybackQuality();
  const read = Reflect.get(window, Symbol.for('bitdog-events')) as ((since: number) => PageMediaEvent[]) | undefined;
  return {
    playing: main && quality ? {
      position: main.currentTime, buffer: ahead ? Number((ahead[1] - main.currentTime).toFixed(2)) : 0, width: main.videoWidth, height: main.videoHeight,
      paused: main.paused || main.ended, dropped: quality.droppedVideoFrames, frames: quality.totalVideoFrames,
    } : null,
    events: typeof read === 'function' ? read(since) : [],
    players: [
      ...Object.entries(globals).filter(([key]) => isLibrary((window as unknown as Record<string, unknown>)[key])).map(([key, name]) => ({ name, evidence: `window.${key} on the page` })),
      ...Object.entries(selectors).filter(([css]) => document.querySelector(css)).map(([css, name]) => ({ name, evidence: `${css} element on the page` })),
    ],
    drm: videos.some((v) => Boolean(v.mediaKeys)),
    drmSystems: videos.flatMap((v) => (v.mediaKeys ? (Reflect.get(v.mediaKeys, Symbol.for('bitdog')) as string | undefined) ?? [] : [])),
    // Emptied on every read, so each failure is reported once.
    failures: ((Reflect.get(window, Symbol.for('bitdog')) as MediaFailure[] | undefined) ?? []).splice(0),
    hasVideo: videos.length > 0,
    sources: videos.map((v) => v.currentSrc).filter((src) => src.startsWith('http')),
  };
}

/**
 * Runs in every page before its own scripts. Notes which DRM system the keys came from, licences the DRM module
 * refuses, and errors on the video element. The page can't tell: each call still goes to the browser unchanged.
 */
export function watchMedia(): void {
  const mark = Symbol.for('bitdog');
  const failures: MediaFailure[] = [];
  Object.defineProperty(window, mark, { value: failures });
  const codes = ['', 'MEDIA_ERR_ABORTED', 'MEDIA_ERR_NETWORK', 'MEDIA_ERR_DECODE', 'MEDIA_ERR_SRC_NOT_SUPPORTED'];
  window.addEventListener('error', ({ target }) => {
    if (target instanceof HTMLMediaElement && target.error) failures.push({ source: 'video', message: `${codes[target.error.code] ?? target.error.code}: ${target.error.message}` });
  }, true);
  // Media events do not bubble, so they are caught on the way down. Each video gets a number to tell them apart.
  // The list stays in this closure: the page can read copies but cannot add to it. The clock is taken before the
  // page's own scripts run, so a page that replaces Date.now cannot move the times.
  const events: PageMediaEvent[] = [];
  const [origin, clock] = [performance.timeOrigin, performance.now.bind(performance)];
  Object.defineProperty(window, Symbol.for('bitdog-events'), { value: (since: number) => events.filter((e) => e.seq > since).map((e) => ({ ...e })) });
  let [videos, seq] = [0, 0];
  for (const kind of ['play', 'playing', 'waiting', 'seeking', 'seeked', 'pause', 'ended', 'resize']) {
    window.addEventListener(kind, ({ target }) => {
      if (!(target instanceof HTMLVideoElement)) return;
      if (!Reflect.has(target, mark)) Object.defineProperty(target, mark, { value: ++videos });
      events.push({ seq: ++seq, video: Reflect.get(target, mark) as number, kind, t: origin + clock(), position: target.currentTime, height: target.videoHeight });
      // Read once a second, so only the newest few are ever needed again.
      if (events.length > 1000) events.shift();
    }, true);
  }
  if (!('MediaKeySystemAccess' in window)) return;

  const { createMediaKeys } = MediaKeySystemAccess.prototype;
  MediaKeySystemAccess.prototype.createMediaKeys = async function () {
    const keys = await createMediaKeys.call(this);
    Object.defineProperty(keys, mark, { value: this.keySystem });
    return keys;
  };
  const { update } = MediaKeySession.prototype;
  MediaKeySession.prototype.update = function (response) {
    const result = update.call(this, response);
    result.catch((err: Error) => failures.push({ source: 'drm', message: `Licence refused: ${err.message}` }));
    return result;
  };
  const { createSession } = MediaKeys.prototype;
  MediaKeys.prototype.createSession = function (type) {
    const session = createSession.call(this, type);
    session.addEventListener('keystatuseschange', () => session.keyStatuses.forEach((status) => {
      if (['expired', 'output-restricted', 'internal-error'].includes(status)) failures.push({ source: 'drm', message: `Key status: ${status}` });
    }));
    return session;
  };
}
