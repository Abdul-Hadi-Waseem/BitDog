import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { PlayerSample, StreamRequest } from '../shared/capture.ts';
import { RequestRole, SessionStatus } from '../shared/constants.ts';
import { diagnose } from '../shared/diagnosis.ts';
import { Severity } from '../shared/issues.ts';
import { ALERT_DAMPING, ALERT_THRESHOLDS, AlertKind, type Alert, type MonitorState } from '../shared/monitor.ts';
import { sessionQoe, stallCauses } from '../shared/playback.ts';
import type { Session } from '../shared/session.ts';
import { groupStreams, rungName } from '../shared/streams.ts';
import { Limits } from './config.ts';

/** A condition that holds right now. Alerts open when one appears and close when it is gone. */
export type Problem = Pick<Alert, 'kind' | 'key' | 'title' | 'detail' | 'evidence'>;
/** `now`: ms since the session started. */
export type AlertInput = { session: Session; requests: StreamRequest[]; samples: PlayerSample[]; now: number };
export type Thresholds = { readonly [K in keyof typeof ALERT_THRESHOLDS]: number };

export const MonitorEvent = { Opened: 'opened' } as const;
/** Alerts as they open, for the desktop app's notifications: the engine runs in its main process. */
export const monitorEvents = new EventEmitter<{ [MonitorEvent.Opened]: [alert: Alert] }>();

export const MONITOR_TICK_MS = 5000;
/** Per-minute summaries kept: a day. */
const MINUTES_KEPT = 24 * 60;
const EVIDENCE_KEPT = 10;
const ABORTED = 'net::ERR_ABORTED';
const MEDIA: ReadonlySet<string> = new Set([RequestRole.Segment, RequestRole.Part, RequestRole.Init]);
const RUNG: ReadonlySet<string> = new Set([...MEDIA, RequestRole.Playlist]);
const ROUTE = 'on this route, as this Mac sees it';

const failure = (r: StreamRequest) => (r.error && r.error !== ABORTED ? r.error : (r.status ?? 0) >= 400 ? `HTTP ${r.status}` : undefined);
const s = (ms: number) => `${Math.round(ms / 1000)} s`;
const numbers = (requests: StreamRequest[]) => requests.slice(-EVIDENCE_KEPT).map((r) => r.no);

/** Every alert condition that holds at `now`, among the kinds turned on. Pure. */
export function currentProblems({ session, requests, samples, now }: AlertInput, kinds: ReadonlySet<string>, t: Thresholds = ALERT_THRESHOLDS): Problem[] {
  const problems: Problem[] = [];
  const add = (kind: AlertKind, key: string, title: string, detail: string, evidence: number[]) => {
    if (kinds.has(kind)) problems.push({ kind, key, title, detail, evidence });
  };
  const rungs = new Map(groupStreams(session).flatMap((st) => st.playlists).flatMap((p) => (p.document ? [[p.document.id, rungName(p)] as const] : [])));
  const nameOf = (r: StreamRequest) => (r.documentId && rungs.get(r.documentId)) || new URL(r.url).pathname.split('/').at(-1) || r.url;
  const byKey = <K>(list: StreamRequest[], key: (r: StreamRequest) => K) => Map.groupBy(list.toSorted((a, b) => a.at - b.at), key);

  // A live playlist that keeps being reloaded without a new segment.
  const loads = requests.filter((r) => r.role === RequestRole.Playlist && r.documentId && r.facts?.lastSequence !== undefined && r.facts.playback !== 'On-demand');
  for (const [id, own] of byKey(loads, (r) => r.documentId!)) {
    let advanced = own[0]!;
    own.forEach((r, i) => { if (i && r.facts!.lastSequence! > own[i - 1]!.facts!.lastSequence!) advanced = r; });
    const last = own.at(-1)!;
    const limit = Math.max(t.stalledMinMs, t.stalledTargets * (last.facts!.targetDuration ?? 0) * 1000);
    // Still being reloaded: a rung the player left is not stalled.
    if (last.at - advanced.at > limit && last.at >= now - limit) {
      add(AlertKind.PlaylistStalled, `stalled:${id}`, `${nameOf(last)} playlist stopped advancing`, `Reloaded for ${s(last.at - advanced.at)} with no new segment after sequence ${advanced.facts!.lastSequence}, ${ROUTE}.`, numbers(own.filter((r) => r.at > advanced.at)));
    }
  }

  const recent = requests.filter((r) => r.at >= now - t.failureWindowMs);
  const media = recent.filter((r) => MEDIA.has(r.role));
  const failed = media.filter(failure);
  if (failed.length >= t.failures && failed.length / media.length >= t.failureShare) {
    add(AlertKind.SegmentsFailing, 'segments', `${failed.length} of ${media.length} segments failed`, `In the last ${s(t.failureWindowMs)}, ${ROUTE}. Newest: ${failure(failed.at(-1)!)}.`, numbers(failed));
  }

  // A rung whose newest requests all failed, also when its playlist never loaded at all.
  for (const [key, own] of byKey(requests.filter((r) => RUNG.has(r.role)), (r) => r.documentId ?? r.url)) {
    const newest = own.slice(-t.rungFailuresInRow);
    if (newest.length === t.rungFailuresInRow && newest.every(failure) && newest.at(-1)!.at >= now - t.failureWindowMs) {
      add(AlertKind.RungFailing, `rung:${key}`, `${nameOf(newest[0]!)} failing`, `Its last ${newest.length} requests failed (${failure(newest.at(-1)!)}), ${ROUTE}.`, numbers(newest));
    }
  }

  const stalls = sessionQoe(session, samples.at(-1)?.at).stalls.filter((st) => st.ongoing || st.end >= now - ALERT_DAMPING.rebufferWindowMs);
  if (stalls.length) {
    const minutes = ALERT_DAMPING.rebufferWindowMs / 60_000;
    const ongoing = stalls.find((st) => st.ongoing);
    add(AlertKind.Rebuffering, 'rebuffering', `Rebuffering: ${stalls.length} ${stalls.length === 1 ? 'stall' : 'stalls'} in the last ${minutes} min`,
      ongoing ? `Waiting for data since ${s(ongoing.start)} into the session, at ${ongoing.position.toFixed(1)} s of media.` : `The newest ended ${s(stalls.at(-1)!.end)} into the session.`,
      stalls.flatMap((st) => stallCauses(st, requests).map((c) => c.no)).slice(-EVIDENCE_KEPT));
  }

  const live = session.timing.behindLive.at(-1);
  if (live && live.seconds > t.behindLiveS && live.at >= now - t.failureWindowMs) {
    const load = requests.findLast((r) => r.role === RequestRole.Playlist && r.at <= live.at);
    add(AlertKind.BehindLive, 'behind-live', `${Math.round(live.seconds)} s behind live`, `${live.rung || 'The stream'} is more than ${t.behindLiveS} s behind the live edge, from PROGRAM-DATE-TIME.`, load ? [load.no] : []);
  }

  if (kinds.has(AlertKind.ErrorIncident)) {
    for (const incident of diagnose({ session, requests, samples }).incidents) {
      if (incident.severity !== Severity.Error || incident.to < now - t.incidentWindowMs) continue;
      add(AlertKind.ErrorIncident, `incident:${incident.rule}:${incident.layer}`, incident.headline, `${incident.symptom} (${ROUTE})`, incident.supporting.flatMap((e) => (e.requestNo ? [e.requestNo] : [])).slice(0, EVIDENCE_KEPT));
    }
  }
  return problems;
}

/** Checks in a row each open alert's condition has been absent. */
const absent = new WeakMap<Alert, number>();

/**
 * Opens an alert for each new problem, reopens one closed in the last `reopenMs` with the same id, and closes those
 * whose problem has been gone for `clearTicks` checks. Returns the ones newly opened. Closed alerts make room at the cap.
 */
export function updateAlerts(alerts: Alert[], problems: Problem[], now: number): Alert[] {
  const keys = new Set(problems.map((p) => p.key));
  const open = new Map(alerts.filter((a) => a.end === undefined).map((a) => [a.key, a]));
  open.forEach((alert) => {
    const missed = keys.has(alert.key) ? 0 : (absent.get(alert) ?? 0) + 1;
    absent.set(alert, missed);
    if (missed >= ALERT_DAMPING.clearTicks) alert.end = now;
  });
  const opened: Alert[] = [];
  for (const problem of problems) {
    const alert = open.get(problem.key) ?? alerts.findLast((a) => a.key === problem.key && a.end! >= now - ALERT_DAMPING.reopenMs);
    if (alert) {
      delete alert.end;
      absent.set(alert, 0);
      Object.assign(alert, { title: problem.title, detail: problem.detail, evidence: [...new Set([...alert.evidence, ...problem.evidence])].slice(-EVIDENCE_KEPT * 2) });
    } else opened.push({ ...problem, id: randomUUID(), start: now });
  }
  alerts.push(...opened);
  for (let i; alerts.length > Limits.incidents && (i = alerts.findIndex((a) => a.end !== undefined)) >= 0;) alerts.splice(i, 1);
  return opened;
}

/**
 * Folds requests numbered after `from` into per-minute summaries, which cover the whole run while memory holds only
 * the newest requests. Returns the number of the last request counted.
 */
export function summarise(monitor: MonitorState, requests: readonly StreamRequest[], from: number): number {
  for (const r of requests.slice(Math.max(0, from - (requests[0]?.no ?? 1) + 1))) {
    const minute = Math.floor(r.at / 60_000);
    let summary = monitor.minutes.findLast((m) => m.minute === minute);
    if (!summary) {
      monitor.minutes.push((summary = { minute, requests: 0, failed: 0, bytes: 0 }));
      monitor.minutes.sort((a, b) => a.minute - b.minute);
    }
    summary.requests++;
    summary.failed += failure(r) ? 1 : 0;
    summary.bytes += r.bytes ?? 0;
  }
  monitor.minutes.splice(0, monitor.minutes.length - MINUTES_KEPT);
  return requests.at(-1)?.no ?? from;
}

/** The newest error-incident problems of the diagnosis, and when it last ran, per session. */
let diagnosed = { sessionId: '', at: -Infinity, problems: [] as Problem[] };
/** When each alert kind of each session last raised a notification. */
const notified = new Map<string, number>();
/** Every check looks this far back; older rows cannot open or keep an alert. */
const LOOKBACK_MS = Math.max(ALERT_THRESHOLDS.failureWindowMs, ALERT_THRESHOLDS.incidentWindowMs, ALERT_DAMPING.rebufferWindowMs);

/** The rows inside the lookback, scanning back from the newest, so a long run costs no more than a short one. */
function recent<T extends { at: number }>(rows: readonly T[], now: number): T[] {
  let from = rows.length;
  while (from > 0 && rows[from - 1]!.at >= now - LOOKBACK_MS) from--;
  return rows.slice(from);
}

/** One evaluation of a monitored live session: alerts updated in the session, new ones announced. `requests` is not changed or copied whole. */
export function checkSession(session: Session | null, requests: readonly StreamRequest[], samples: readonly PlayerSample[], counted: number): number {
  const monitor = session?.monitor;
  if (!session || !monitor || monitor.until !== undefined || session.status !== SessionStatus.Recording) return counted;
  const now = Date.now() - Date.parse(session.startedAt);
  const kinds = new Set<string>(monitor.kinds);
  const diagnose = diagnosed.sessionId !== session.id || now - diagnosed.at >= ALERT_DAMPING.diagnoseEveryMs;
  if (!diagnose) kinds.delete(AlertKind.ErrorIncident);
  const problems = currentProblems({ session, requests: recent(requests, now), samples: recent(samples, now), now }, kinds);
  if (diagnose) diagnosed = { sessionId: session.id, at: now, problems: problems.filter((p) => p.kind === AlertKind.ErrorIncident) };
  else if (monitor.kinds.includes(AlertKind.ErrorIncident)) problems.push(...diagnosed.problems);
  for (const alert of updateAlerts((session.alerts ??= []), problems, now)) {
    const kind = `${session.id}:${alert.kind}`;
    if (Date.now() - (notified.get(kind) ?? -Infinity) < ALERT_DAMPING.notifyEveryMs) continue;
    notified.set(kind, Date.now());
    monitorEvents.emit(MonitorEvent.Opened, alert);
  }
  return summarise(monitor, requests, counted);
}
