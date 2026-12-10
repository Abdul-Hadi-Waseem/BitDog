import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { getDomain } from 'tldts';
import { join } from 'node:path';
import { chromium, type BrowserContext, type CDPSession, type Frame, type Page, type Response } from 'playwright-core';
import { FetchedBy, type Throttle } from '../shared/constants.ts';
import { Limits, PROFILE_FOLDER, SESSION_COOKIES_FILE, Timing } from './config.ts';
import { HLS_JS_MARKER, HLS_JS_NAME, looksLikeManifest, mayBeManifest, readPageFacts, watchMedia, type VideoFacts } from './detect.ts';
import { playerFetcher } from './fetch.ts';
import { Follower } from './follower.ts';
import { watchFailures } from './failures.ts';
import { watchRequests } from './requests.ts';
import { browserToUse } from './setup.ts';

export const NO_BROWSER = 'BitDog needs a browser to open pages. Open Setup to install Google Chrome or download a test browser.';
import { startPacketCapture } from './packets.ts';
import type { Recorder } from './recorder.ts';

/** Chrome hands over to a download, the page redirects itself, or Chrome is asking the user something. */
const HARMLESS_NAVIGATION = /ERR_ABORTED|Download is starting|interrupted by another navigation|ERR_CERT|Timeout/;
const NATIVE_PLAYER = { name: "Chrome's built-in player", evidence: 'the video element loads the playlist itself' };

export type BrowserOptions = { dataDir: string; headless?: boolean; packets?: boolean };
/** `throttle` limits the network of every page and out-of-process frame; null lifts the limit. */
export type PageCapture = { stop: () => Promise<void>; throttle: (limit: Throttle | null) => Promise<void> };
/** Bytes per second in a megabit per second. */
const BYTES_PER_MBIT = 125_000;

/** Opens the page in the user's Chrome and records until `stop` is called or the window is closed. */
export async function capturePage(recorder: Recorder, url: string, { dataDir, headless = false, packets }: BrowserOptions): Promise<PageCapture> {
  const browser = browserToUse();
  if (!browser) throw new Error(NO_BROWSER);
  const context = await chromium.launchPersistentContext(join(dataDir, PROFILE_FOLDER), {
    ...browser, headless, viewport: null, args: ['--autoplay-policy=no-user-gesture-required'],
  });
  try {
    return { stop: await watchContext(context, recorder, url, dataDir, packets), throttle: networkThrottle(context) };
  } catch (err) {
    // Chrome would keep the profile locked, and the next start would fail.
    await context.close().catch(() => {});
    throw err;
  }
}

async function watchContext(context: BrowserContext, recorder: Recorder, url: string, dataDir: string, packets?: boolean): Promise<() => Promise<void>> {
  const cookies = { file: join(dataDir, SESSION_COOKIES_FILE), site: siteOf(url) };
  await restoreSessionCookies(context, cookies.file);
  await context.addInitScript(watchMedia);
  watchFailures(context, recorder);
  watchRequests(context, recorder);
  const stopPackets = await startPacketCapture(recorder, packets);
  const follower = new Follower(recorder);
  const timers = [
    setInterval(() => void readFacts(context, recorder), Timing.pageFactsMs),
    setInterval(() => void keepSessionCookies(context, cookies), Timing.cookiesMs),
  ];
  let stopped: Promise<void> | undefined;
  const stop = () => (stopped ??= (async () => {
    timers.forEach(clearInterval);
    stopPackets();
    follower.stop();
    await keepSessionCookies(context, cookies);
    await context.close().catch(() => {});
    recorder.end();
  })());
  context.on('close', () => void stop());
  // Without a listener Playwright answers "no" to every question a page asks; the user should answer.
  context.on('dialog', () => {});
  const page = context.pages()[0] ?? (await context.newPage());
  // On a Mac, Chrome keeps running after its last window closes.
  const watchClose = (p: typeof page) => p.on('close', () => { if (context.pages().length === 0) void stop(); });
  context.pages().forEach(watchClose);
  context.on('page', watchClose);
  context.on('response', (response) => {
    // The page can close while a response is being read; there is nothing left to record then.
    const reading = onResponse(context, recorder, follower, response);
    // Only addresses that look like manifests make later requests wait: anything else might never finish.
    if (looksLikeManifest(response.url(), response.headers()['content-type'] ?? '')) recorder.reading(reading);
    reading.then((found) => (found ? follower.pass() : undefined)).catch(() => {});
  });

  recorder.recording();
  page.goto(url, { waitUntil: 'commit', timeout: Timing.navigationMs }).catch((err: Error) => {
    if (HARMLESS_NAVIGATION.test(err.message) || recorder.ended || stopped) return;
    recorder.end(`Could not open the page: ${err.message.split('\n')[0]}`);
    void stop();
  });
  return stop;
}

/**
 * Chrome's own network emulation, set through a CDP session per target: each page, each frame in a process of its
 * own, and pages and frames that open later. Service workers are separate targets Playwright gives no session for.
 * Dedicated workers are not covered either: their requests go through their own target.
 */
export function networkThrottle(context: BrowserContext): PageCapture['throttle'] {
  let current: Throttle | null = null;
  const sessions = new WeakMap<Page | Frame, Promise<CDPSession>>();
  const apply = async (target: Page | Frame) => {
    let session = sessions.get(target);
    if (!session) sessions.set(target, (session = context.newCDPSession(target)));
    const throughput = current ? current.mbps * BYTES_PER_MBIT : -1;
    await (await session).send('Network.emulateNetworkConditions', { offline: false, latency: current?.latencyMs ?? 0, downloadThroughput: throughput, uploadThroughput: throughput });
  };
  // A frame that shares its page's process has no session of its own, and a closed target none at all.
  // A frame that navigated to another site has a new process, so its cached session is gone: `retry` opens a fresh one.
  const tryApply = (target: Page | Frame, retry = false): Promise<unknown> => apply(target).catch(() => {
    sessions.delete(target);
    return retry ? tryApply(target) : undefined;
  });
  const watch = (page: Page) => {
    if (current) void tryApply(page);
    page.on('framenavigated', (frame) => { if (current && frame !== page.mainFrame()) void tryApply(frame, true); });
  };
  context.pages().forEach(watch);
  context.on('page', watch);
  return async (limit) => {
    current = limit;
    await Promise.all(context.pages().flatMap((page) => [page, ...page.frames().slice(1)]).map((target) => tryApply(target)));
  };
}

/** True when the response was a manifest or playlist. */
/** Bundled players are found by reading scripts; very large ones are left alone. */
function mayHoldPlayer(response: Response): boolean {
  return Number(response.headers()['content-length'] ?? 0) <= Limits.scriptBytes;
}

async function onResponse(context: BrowserContext, recorder: Recorder, follower: Follower, response: Response): Promise<boolean> {
  if (recorder.ended || !response.ok()) return false;
  const request = response.request();
  const headers = response.headers();
  if (request.resourceType() === 'script') {
    if (recorder.session.players.some((p) => p.name === HLS_JS_NAME) || !mayHoldPlayer(response)) return false;
    if ((await response.body()).includes(HLS_JS_MARKER)) {
      recorder.addPlayer({ name: HLS_JS_NAME, evidence: `found inside ${new URL(response.url()).pathname.split('/').at(-1) || 'a script'}` });
    }
    return false;
  }

  const contentType = headers['content-type'] ?? '';
  const likely = looksLikeManifest(response.url(), contentType);
  if (!likely && !mayBeManifest(response.url(), request.resourceType(), contentType, headers['content-length'])) return false;
  let first = request;
  for (let from = first.redirectedFrom(); from; from = first.redirectedFrom()) first = from;
  const fetchBytes = playerFetcher(context, response.url(), await request.allHeaders());

  let text: string;
  try {
    text = await response.text();
  } catch {
    if (!likely) return false;
    // Chrome doesn't always keep the body of what its built-in player loads, so ask again.
    try {
      text = new TextDecoder().decode((await fetchBytes(response.url())).bytes);
    } catch (err) {
      recorder.addProblem(`The page loaded a manifest that BitDog could not read: ${(err as Error).message}`);
      return false;
    }
  }
  const document = recorder.addDocument({ requestedUrl: first.url(), url: response.url(), text }, FetchedBy.Player);
  if (!document) return false;
  follower.add(document, fetchBytes);
  return true;
}

/** Per frame: a number for its videos' events, and the newest event already recorded. */
const frameEvents = new WeakMap<Frame, { key: number; seq: number }>();
let frames = 0;

async function readFacts(context: BrowserContext, recorder: Recorder): Promise<void> {
  const playing: VideoFacts[] = [];
  await Promise.all(context.pages().flatMap((page) => page.frames()).map(async (frame) => {
    const seen = frameEvents.get(frame) ?? { key: ++frames, seq: 0 };
    frameEvents.set(frame, seen);
    const facts = await evaluate(frame, seen.seq);
    if (!facts) return;
    if (facts.playing) playing.push(facts.playing);
    // Reads can overlap when a page is slow, so each event is taken once, by its number.
    const events = facts.events.filter((e) => e.seq > seen.seq);
    seen.seq = Math.max(seen.seq, ...events.map((e) => e.seq));
    recorder.addPlayerEvents(events.map((e) => ({ ...e, video: `${seen.key}.${e.video}` })));
    facts.players.forEach((player) => recorder.addPlayer(player));
    if (facts.sources.some((source) => recorder.has(source))) recorder.addPlayer(NATIVE_PLAYER);
    if (facts.hasVideo) recorder.setDrm(facts.drm);
    facts.drmSystems.forEach((system) => recorder.addDrmSystem(system));
    // The page can write to this list too, so only what the watcher could have written is taken.
    facts.failures.filter((f) => (f.source === 'video' || f.source === 'drm') && typeof f.message === 'string').forEach((f) => recorder.addIncident({ source: f.source, message: f.message.slice(0, Limits.messageChars) }));
  }));
  const main = playing.toSorted((a, b) => Number(a.paused) - Number(b.paused) || b.width - a.width)[0];
  if (main) recorder.addSample(main);
}

/** Null when the frame is gone or too busy to answer. */
function evaluate(frame: Frame, since: number) {
  return Promise.race([
    frame.evaluate(readPageFacts, since).catch(() => null),
    new Promise<null>((resolve) => setTimeout(resolve, Timing.evaluateMs, null)),
  ]);
}

type Cookies = Parameters<BrowserContext['addCookies']>[0];

/** The site a page belongs to: `example.com` for `www.example.com`, or the address itself when it has no domain. */
function siteOf(address: string): string {
  const host = address.includes('://') ? new URL(address).hostname : address.replace(/^\./, '');
  return getDomain(host) ?? host;
}

/**
 * Chrome drops cookies without an expiry date when it closes, and many logins are exactly that. Only those of the
 * site being analysed are kept, and only in a file this user alone can read.
 */
async function keepSessionCookies(context: BrowserContext, { file, site }: { file: string; site: string }): Promise<void> {
  try {
    const mine = (await context.cookies()).filter((cookie) => cookie.expires === -1 && siteOf(cookie.domain) === site);
    const others = readCookies(file).filter((cookie) => siteOf(cookie.domain ?? '') !== site);
    writeFileSync(`${file}.tmp`, JSON.stringify([...others, ...mine]), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  } catch {
    // Chrome is already closed: the copy from a few seconds ago stays.
  }
}

async function restoreSessionCookies(context: BrowserContext, file: string): Promise<void> {
  await context.addCookies(readCookies(file)).catch(() => {});
}

function readCookies(file: string): Cookies {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Cookies;
  } catch {
    // The first run, or a damaged file: the user logs in again.
    return [];
  }
}
