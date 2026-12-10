import type { StreamRequest } from './capture.ts';
import { RequestRole } from './constants.ts';
import type { Session } from './session.ts';

/** The video element's own events, as the page fired them. */
export const PlayerEventKind = {
  Play: 'play', Playing: 'playing', Waiting: 'waiting', Seeking: 'seeking', Seeked: 'seeked', Pause: 'pause', Ended: 'ended', Resize: 'resize',
} as const;
export type PlayerEventKind = (typeof PlayerEventKind)[keyof typeof PlayerEventKind];
/** `at`: ms since the session started. `video`: which element, across frames. `position`: the playhead, in seconds. */
export type PlayerEvent = { at: number; video?: string; kind: PlayerEventKind; position: number; height: number };

/** A wait after the first frame that the viewer did not cause by seeking. Times in ms since the session started. */
export type Stall = { start: number; end: number; position: number; ongoing: boolean };

/**
 * Viewer experience, in Mux Data's terms: startup runs from the play instruction to the first frame; watch time
 * covers starting, playing, rebuffering and seeking, not pauses; a wait after a seek is seek latency, not rebuffering.
 */
export type Qoe = {
  startupMs?: number;
  /** When the first frame showed, in ms since the session started. */
  firstFrameAt?: number;
  watchS: number; rebufferCount: number; rebufferS: number; rebufferPercent: number; rebuffersPerMinute: number;
  seekCount: number; seekLatencyMs?: number; upshifts: number; downshifts: number; stalls: Stall[];
};

/** A wait this close to where a seek landed is the seek still finishing. */
const SEEK_TARGET_S = 0.5;
/** …and this soon after it landed. */
const SEEK_SETTLE_MS = 1000;

/** One video's events. `now`: ms since the session started, the end of an open stall or of watch time. */
export function qoeOf(unsorted: PlayerEvent[], now: number): Qoe {
  const events = unsorted.toSorted((a, b) => a.at - b.at);
  const stalls: Stall[] = [];
  const seeks: { start: number; end: number; position: number; waited: boolean }[] = [];
  let playAt: number | undefined;
  let firstFrameAt: number | undefined;
  let watchMs = 0;
  let watchingSince: number | undefined;
  let waiting: { at: number; position: number } | undefined;
  let seekingAt: number | undefined;
  let height = 0;
  let [upshifts, downshifts] = [0, 0];
  const endWait = (at: number) => {
    if (waiting) stalls.push({ start: waiting.at, end: at, position: waiting.position, ongoing: false });
    waiting = undefined;
  };
  for (const event of events) {
    const lastSeek = seeks.at(-1);
    switch (event.kind) {
      case PlayerEventKind.Play:
        playAt ??= event.at;
        watchingSince ??= event.at;
        break;
      case PlayerEventKind.Playing:
        if (playAt !== undefined) firstFrameAt ??= event.at;
        endWait(event.at);
        // Playback resuming ends a seek that had to wait for data at its target.
        if (lastSeek?.waited) Object.assign(lastSeek, { end: event.at, waited: false });
        watchingSince ??= event.at;
        break;
      case PlayerEventKind.Waiting: {
        // During a seek, or right where one landed, a wait is seek latency.
        if (seekingAt !== undefined) break;
        if (lastSeek && Math.abs(event.position - lastSeek.position) < SEEK_TARGET_S && event.at - lastSeek.end < SEEK_SETTLE_MS) lastSeek.waited = true;
        else if (firstFrameAt !== undefined && !waiting) waiting = { at: event.at, position: event.position };
        break;
      }
      case PlayerEventKind.Seeking:
        endWait(event.at);
        seekingAt = event.at;
        break;
      case PlayerEventKind.Seeked:
        // The new position can play; if the player still waits there, the seek runs on until playback resumes.
        if (seekingAt !== undefined) seeks.push({ start: seekingAt, end: event.at, position: event.position, waited: false });
        seekingAt = undefined;
        break;
      case PlayerEventKind.Pause:
      case PlayerEventKind.Ended:
        endWait(event.at);
        if (watchingSince !== undefined) watchMs += event.at - watchingSince;
        watchingSince = undefined;
        // A pause before the first frame: startup counts again from the next play.
        if (firstFrameAt === undefined) playAt = undefined;
        break;
      case PlayerEventKind.Resize:
        // The first size is the picture appearing, not a switch.
        if (height && event.height > height) upshifts++;
        if (height && event.height && event.height < height) downshifts++;
        height = event.height || height;
        break;
      default: {
        const unexpected: never = event.kind;
        void unexpected;
      }
    }
  }
  if (waiting) stalls.push({ start: waiting.at, end: now, position: waiting.position, ongoing: true });
  if (watchingSince !== undefined) watchMs += now - watchingSince;
  const rebufferS = stalls.reduce((sum, s) => sum + s.end - s.start, 0) / 1000;
  const watchS = watchMs / 1000;
  return {
    startupMs: playAt !== undefined && firstFrameAt !== undefined ? firstFrameAt - playAt : undefined, firstFrameAt, watchS, rebufferCount: stalls.length, rebufferS,
    rebufferPercent: watchS ? (rebufferS / watchS) * 100 : 0, rebuffersPerMinute: watchS ? stalls.length / (watchS / 60) : 0,
    seekCount: seeks.length, seekLatencyMs: seeks.length ? seeks.reduce((sum, s) => sum + s.end - s.start, 0) / seeks.length : undefined, upshifts, downshifts, stalls,
  };
}

/**
 * The session's numbers for the video watched longest: ads and previews play in their own elements. Counted up to
 * `lastSampleAt`, the last time BitDog saw the video, so they stop when the video goes away, and read the same after Stop.
 */
export function sessionQoe(session: Pick<Session, 'playback'>, lastSampleAt = 0): Qoe {
  const events = session.playback ?? [];
  const now = Math.max(lastSampleAt, ...events.slice(-1).map((e) => e.at));
  const perVideo = [...Map.groupBy(events, (e) => e.video ?? '').values()].map((own) => qoeOf(own, now));
  return perVideo.toSorted((a, b) => b.watchS - a.watchS)[0] ?? qoeOf([], now);
}

/** How far before a stall a request can still be the reason for it: the buffer a player keeps is rarely longer. */
const LOOK_BACK_MS = 30_000;
/** Requests are listed as they finish, so one that started this much earlier can sit later in the list. */
const LIST_SLACK_MS = 60_000;
const SLOW_FIRST_BYTE_MS = 1000;
const ABORTED = 'net::ERR_ABORTED';
const MEDIA: ReadonlySet<string> = new Set([RequestRole.Segment, RequestRole.Part, RequestRole.Playlist, RequestRole.Init, RequestRole.Key]);

export type StallCause = { no: number; reason: string };

/**
 * The player's own requests that explain a stall: ones that failed or were given up shortly before or during it, and
 * ones still downloading when it began. Worst first. `requests` in the order they finished, as BitDog lists them.
 */
export function stallCauses(stall: Stall, requests: StreamRequest[]): StallCause[] {
  const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  const from = stall.start - LOOK_BACK_MS;
  // The list is nearly in start order, so a binary search finds where to begin.
  let [low, high] = [0, requests.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (requests[middle]!.at < from - LIST_SLACK_MS) low = middle + 1;
    else high = middle;
  }
  const causes: (StallCause & { rank: number })[] = [];
  for (let i = low; i < requests.length && requests[i]!.at <= stall.end + LIST_SLACK_MS; i++) {
    const r = requests[i]!;
    if (r.fetchedBy || !MEDIA.has(r.role) || r.at < from || r.at > stall.end) continue;
    const done = r.at + (r.timing.total ?? 0);
    const inFlight = r.at < stall.start && done > stall.start;
    if (r.error === ABORTED) {
      if (inFlight || r.at >= stall.start) causes.push({ no: r.no, rank: 0, reason: `${r.role} given up by the player${inFlight ? ' while the stall began' : ''}, often because it was too slow to wait for` });
      continue;
    }
    const failed = r.error ?? ((r.status ?? 0) >= 400 ? `HTTP ${r.status}` : undefined);
    if (failed) causes.push({ no: r.no, rank: 0, reason: `${r.role} failed: ${failed}` });
    else if (inFlight) {
      const realTime = r.duration ? `, ${(r.timing.total! / (r.duration * 1000)).toFixed(1)}× its ${Number(r.duration.toFixed(2))} s of media` : '';
      causes.push({ no: r.no, rank: 1, reason: `${r.role} still downloading when the stall began: finished ${s(done - stall.start)} later, took ${s(r.timing.total!)}${realTime}` });
    } else if (r.at >= stall.start && (r.timing.firstByte ?? 0) > SLOW_FIRST_BYTE_MS) {
      causes.push({ no: r.no, rank: 2, reason: `${r.role} asked for during the stall waited ${s(r.timing.firstByte!)} for its first byte` });
    }
  }
  return causes.toSorted((a, b) => a.rank - b.rank || a.no - b.no).map(({ no, reason }) => ({ no, reason }));
}
