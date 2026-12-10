import type { BrowserContext, CDPSession, Frame, Page, Request } from 'playwright-core';
import { IncidentSource } from '../shared/constants.ts';
import { Limits } from './config.ts';
import type { Recorder } from './recorder.ts';

const PLAYER_WORDS = /\b(hls|dash|shaka|video\.?js|player|media|drm|eme|manifest|playlist|segment|fragment|buffer|codec)s?\b/i;
/** A player cancels requests itself when it changes rung or seeks. */
const CANCELLED = 'net::ERR_ABORTED';

/** Records what goes wrong around the stream: failed requests, Chrome's own media errors and the player's console errors. */
export function watchFailures(context: BrowserContext, recorder: Recorder): void {
  const failed = (request: Request, message: string, status?: number) => {
    const role = recorder.roleOf(request.url());
    if (role) recorder.addIncident({ source: IncidentSource.Network, role, url: request.url(), range: request.headers().range, status, message });
  };
  context.on('response', (response) => {
    if (response.status() >= 400) failed(response.request(), `HTTP ${response.status()} ${response.statusText()}`.trim(), response.status());
  });
  context.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText ?? 'Failed';
    if (reason !== CANCELLED) failed(request, reason);
  });
  context.on('console', (message) => {
    // Chrome repeats every failed request here; those are recorded above with more detail.
    if (message.type() !== 'error' || message.text().startsWith('Failed to load resource') || !PLAYER_WORDS.test(message.text())) return;
    recorder.addIncident({ source: IncidentSource.Console, message: message.text().slice(0, Limits.messageChars) });
  });
  const watched = new Set<Page | Frame>();
  const watch = (target: Page | Frame) => {
    if (watched.has(target)) return;
    watched.add(target);
    void context.newCDPSession(target).then((cdp) => watchMediaLog(cdp, recorder)).catch(() => watched.delete(target));
  };
  const watchPage = (page: Page) => {
    watch(page);
    // A frame from another site runs in its own process with its own log; for any other frame this is refused.
    page.on('framenavigated', (frame) => { if (frame !== page.mainFrame()) watch(frame); });
    page.on('framedetached', (frame) => watched.delete(frame));
  };
  context.pages().forEach(watchPage);
  context.on('page', watchPage);
}

/** What chrome://media-internals shows: it sees decoder and demuxer errors whatever player the page uses. */
async function watchMediaLog(cdp: CDPSession, recorder: Recorder): Promise<void> {
  const add = (message: string) => recorder.addIncident({ source: IncidentSource.Chrome, message: message.slice(0, Limits.messageChars) });
  cdp.on('Media.playerMessagesLogged', ({ messages }) => messages.filter((m) => m.level === 'error').forEach((m) => add(m.message)));
  cdp.on('Media.playerErrorsRaised', ({ errors }) => errors.forEach((e) => add(`${e.errorType} ${e.code}${Object.keys(e.data).length ? ` ${JSON.stringify(e.data)}` : ''}`)));
  await cdp.send('Media.enable');
}
