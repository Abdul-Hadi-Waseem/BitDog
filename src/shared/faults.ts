import type { StreamRequest } from './capture.ts';
import { RequestRole } from './constants.ts';
import { sessionQoe } from './playback.ts';
import type { Session } from './session.ts';

export const FAULTS_PATH = '/api/faults';
/** Faults are injected into Chrome's requests: a manifest address is read by BitDog itself. */
export const FAULTS_NEED_PAGE = 'Fault injection works on page captures only: open the web page that plays the stream, not the manifest address.';
export const ANY_RUNG = 'any';

export const FaultAction = { Status: 'status', Delay: 'delay', Abort: 'abort', StallPlaylist: 'stall-playlist', Truncate: 'truncate' } as const;
export type FaultAction = (typeof FaultAction)[keyof typeof FaultAction];
/** Playwright's names for the errors a request can be ended with. */
export const AbortCode = { Reset: 'connectionreset', TimedOut: 'timedout' } as const;
export type AbortCode = (typeof AbortCode)[keyof typeof AbortCode];
export const FAULT_ROLES = [RequestRole.Segment, RequestRole.Playlist, RequestRole.Part, RequestRole.Init, RequestRole.Key, RequestRole.Licence] as const;
export type FaultRole = (typeof FAULT_ROLES)[number];

/**
 * A fault as data. `target`: a rung name or `any`. `from`/`to`: a media sequence range (equal for one segment).
 * `urlIncludes`: part of the address. `count`: how many requests at most ("the next N"). `durationS`: how long it stays on.
 * `stallS`: how long a stalled playlist keeps its old text. `bytes`: how much of a truncated response is kept.
 */
export type FaultRule = {
  target: string; role: FaultRole; action: FaultAction; from?: number; to?: number; urlIncludes?: string; count?: number; durationS?: number;
  status?: number; delayMs?: number; abort?: AbortCode; stallS?: number; bytes?: number;
};
/** A rule as the session keeps it. Times in ms since the session started. */
export type ActiveFault = FaultRule & { id: string; addedAt: number; until?: number; used: number; endedAt?: number };
/** One request BitDog changed. `range`: its Range header, for a file cut into segments. */
export type InjectedFault = { at: number; ruleId: string; what: string; url: string; range?: string; role: FaultRole; rung: string; sequence?: number };
export type FaultLog = { rules: ActiveFault[]; injected: InjectedFault[] };
/** What a request is, for matching. */
export type FaultTarget = { role: string; rung: string; sequence?: number; url: string };

export function isActive(rule: ActiveFault, now: number): boolean {
  return rule.endedAt === undefined && (rule.count === undefined || rule.used < rule.count) && (rule.until === undefined || now < rule.until);
}

export function matches(rule: ActiveFault, request: FaultTarget, now: number): boolean {
  if (!isActive(rule, now) || rule.role !== request.role || (rule.target !== ANY_RUNG && rule.target !== request.rung)) return false;
  if (rule.urlIncludes && !request.url.includes(rule.urlIncludes)) return false;
  if (rule.from === undefined) return true;
  return request.sequence !== undefined && request.sequence >= rule.from && request.sequence <= (rule.to ?? rule.from);
}

export function describeFault(rule: FaultRule): string {
  const action = {
    [FaultAction.Status]: `HTTP ${rule.status}`, [FaultAction.Delay]: `delay ${rule.delayMs} ms`, [FaultAction.Abort]: `abort (${rule.abort})`,
    [FaultAction.StallPlaylist]: `stall for ${rule.stallS} s`, [FaultAction.Truncate]: `truncate to ${rule.bytes} bytes`,
  }[rule.action];
  const sequence = rule.from === undefined ? '' : rule.to !== undefined && rule.to !== rule.from ? ` seq ${rule.from}–${rule.to}` : ` seq ${rule.from}`;
  const where = `${rule.role}${sequence}${rule.target === ANY_RUNG ? '' : ` of ${rule.target}`}${rule.urlIncludes ? ` containing "${rule.urlIncludes}"` : ''}`;
  const limit = [rule.count ? `next ${rule.count}` : '', rule.durationS ? `for ${rule.durationS} s` : ''].filter(Boolean).join(', ');
  return `${action} on ${where}${limit ? ` (${limit})` : ''}`;
}

/** How far after a fault the player's reaction is looked for. */
const REACTION_MS = 30_000;
const ok = (r: StreamRequest) => !r.error && (r.status ?? 0) < 400 && !r.injected;
const address = (url: string) => url.split('?')[0];

/** The player's reaction to one injected fault: retries, recovery, rung switch and stall. Times in ms. */
export type FaultOutcome = { fault: InjectedFault; retries: number; recoveredAfter?: number; switchedTo?: string; stallMs?: number; stallOngoing?: boolean };

/** `rows` as the request list has them: each request with its rung. */
export function faultOutcomes(session: Pick<Session, 'faults' | 'playback'>, rows: { rung: string; request: StreamRequest }[], lastSampleAt = 0): FaultOutcome[] {
  const { stalls } = sessionQoe(session, lastSampleAt);
  const player = rows.filter((r) => !r.request.fetchedBy);
  return (session.faults?.injected ?? []).map((fault) => {
    // The faulted request itself started before BitDog intercepted it.
    const after = player.filter((r) => r.request.at > fault.at && r.request.at <= fault.at + REACTION_MS);
    const same = after.filter((r) => address(r.request.url) === address(fault.url));
    const next = after.find((r) => r.request.role === fault.role && r.rung === fault.rung && ok(r.request));
    const switched = fault.rung ? after.find((r) => r.request.role === RequestRole.Segment && r.rung && r.rung !== fault.rung) : undefined;
    const stall = stalls.find((s) => s.start >= fault.at && s.start <= fault.at + REACTION_MS);
    return {
      fault, retries: same.length, recoveredAfter: next && next.request.at - fault.at, switchedTo: switched?.rung,
      stallMs: stall && stall.end - stall.start, stallOngoing: stall?.ongoing,
    };
  });
}

/** Ready-made rules. `rung`: the rung playing now, or `any`. `targetS`: its target duration. */
export const FAULT_PRESETS: readonly { name: string; rule: (rung: string, targetS: number) => FaultRule }[] = [
  { name: '404 the next segment of the current rung', rule: (rung) => ({ target: rung, role: RequestRole.Segment, action: FaultAction.Status, status: 404, count: 1 }) },
  { name: 'Delay the next 3 segments by 3 s', rule: () => ({ target: ANY_RUNG, role: RequestRole.Segment, action: FaultAction.Delay, delayMs: 3000, count: 3 }) },
  { name: 'Stall the playlist for 2 target durations', rule: (rung, targetS) => ({ target: rung, role: RequestRole.Playlist, action: FaultAction.StallPlaylist, stallS: 2 * targetS }) },
  { name: '503 the licence once', rule: () => ({ target: ANY_RUNG, role: RequestRole.Licence, action: FaultAction.Status, status: 503, count: 1 }) },
];
