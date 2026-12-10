import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StreamRequest } from '../src/shared/capture.ts';
import { CacheResult, DocumentKind, FetchedBy, RequestRole, SESSION_VERSION, SessionStatus } from '../src/shared/constants.ts';
import type { MediaFacts } from '../src/shared/hls.ts';
import { ALERT_DAMPING, ALERT_KINDS, AlertKind, type Alert } from '../src/shared/monitor.ts';
import { PlayerEventKind, type PlayerEvent } from '../src/shared/playback.ts';
import type { Session } from '../src/shared/session.ts';
import { checkSession, currentProblems, MonitorEvent, monitorEvents, summarise, updateAlerts } from '../src/server/monitor.ts';

const STARTED = '2026-01-01T00:00:00.000Z';
const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720\nhi.m3u8\n';
const doc = (id: string, kind: DocumentKind, url: string, text = '') => ({ id, kind, requestedUrl: url, url, text, fetchedBy: FetchedBy.Player, firstSeenAt: STARTED, textAt: STARTED, playerLoads: 1 });
const ALL = new Set(ALERT_KINDS);

function session(extra: Partial<Session> = {}): Session {
  return {
    version: SESSION_VERSION, id: 's', input: { url: 'https://site.example/watch', kind: 'page' }, status: SessionStatus.Recording, startedAt: STARTED,
    players: [], drmKeysAttached: false, drmSystems: [], incidents: [], playback: [], packetCapture: { available: false }, servers: [], timing: { findings: [], behindLive: [] },
    documents: [doc('m', DocumentKind.HlsMaster, 'https://cdn.example/master.m3u8', MASTER), doc('hi', DocumentKind.HlsMedia, 'https://cdn.example/hi.m3u8')], failures: [], ...extra,
  };
}
const request = (no: number, at: number, extra: Partial<StreamRequest> = {}): StreamRequest => ({
  no, at, role: RequestRole.Segment, method: 'GET', url: `https://cdn.example/hi_${no}.m4s`, status: 200, documentId: 'hi', sequence: no, duration: 2, bytes: 500_000,
  timing: { firstByte: 40, download: 200, total: 250 }, cdn: { cache: CacheResult.Hit }, requestHeaders: {}, responseHeaders: {}, ...extra,
});
const facts = (lastSequence: number) => ({ playback: 'Live', targetDuration: 2, segments: 5, windowSeconds: 10, lastSequence, programDateTime: false, discontinuities: 0, independentSegments: true }) as MediaFacts;
const event = (at: number, kind: PlayerEvent['kind'], position = 0): PlayerEvent => ({ at, video: '1.1', kind, position, height: 720 });

test('stalls make one rebuffering alert that counts them, and it closes only after the condition is gone for several checks', () => {
  const s = session({ playback: [event(0, PlayerEventKind.Play), event(1000, PlayerEventKind.Playing), event(5000, PlayerEventKind.Waiting, 4)] });
  const alerts: Alert[] = [];
  // The diagnosis names the stall too; that is the error-incident alert's own test.
  const ONLY = new Set([AlertKind.Rebuffering]);
  const check = (now: number) => updateAlerts(alerts, currentProblems({ session: s, requests: [], samples: [], now }, ONLY), now);
  assert.deepEqual(check(6000).map((a) => [a.kind, a.start, a.end]), [[AlertKind.Rebuffering, 6000, undefined]]);
  s.playback!.push(event(7000, PlayerEventKind.Playing, 4), event(8000, PlayerEventKind.Waiting, 5));
  // A second stall: the same alert, now counting two.
  assert.deepEqual(check(8500), []);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!.title, /2 stalls in the last 5 min/);
  s.playback!.push(event(9000, PlayerEventKind.Playing, 5));
  const later = 9000 + ALERT_DAMPING.rebufferWindowMs;
  for (let tick = 1; tick < ALERT_DAMPING.clearTicks; tick++) check(later + tick);
  assert.equal(alerts[0]!.end, undefined);
  check(later + ALERT_DAMPING.clearTicks);
  assert.equal(alerts[0]!.end, later + ALERT_DAMPING.clearTicks);
});

test('a condition that comes and goes does not flap: it stays one alert, reopened with the same id', () => {
  const alerts: Alert[] = [];
  const problem = { kind: AlertKind.SegmentsFailing, key: 'segments', title: 'x', detail: 'y', evidence: [1] };
  assert.equal(updateAlerts(alerts, [problem], 0).length, 1);
  const id = alerts[0]!.id;
  // Absent for fewer checks than it takes to close, then back.
  updateAlerts(alerts, [], 5000);
  assert.deepEqual(updateAlerts(alerts, [problem], 10_000), []);
  for (let tick = 1; tick <= ALERT_DAMPING.clearTicks; tick++) updateAlerts(alerts, [], 10_000 + tick * 5000);
  assert.notEqual(alerts[0]!.end, undefined);
  // Back within the cool-down: the same alert reopens and nothing new is announced.
  assert.deepEqual(updateAlerts(alerts, [problem], 40_000), []);
  assert.deepEqual(alerts.map((a) => [a.id, a.end]), [[id, undefined]]);
});

test('alerting goes on once the alert list is full: closed alerts make room', () => {
  const alerts: Alert[] = Array.from({ length: 500 }, (_, i) => ({ id: `${i}`, kind: AlertKind.SegmentsFailing, key: `old${i}`, title: '', detail: '', start: 0, end: 1, evidence: [] }));
  assert.equal(updateAlerts(alerts, [{ kind: AlertKind.Rebuffering, key: 'new', title: '', detail: '', evidence: [] }], 10_000_000).length, 1);
  assert.equal(alerts.at(-1)!.key, 'new');
  assert.equal(alerts.length, 500);
});

test('a check over 100k rows in memory stays fast', () => {
  const s = session({ monitor: { since: 0, kinds: [...ALERT_KINDS], minutes: [] }, startedAt: new Date(Date.now() - 100_000_000).toISOString() });
  const rows = Array.from({ length: 100_000 }, (_, i) => request(i + 1, i * 1000));
  const started = performance.now();
  checkSession(s, rows, [], 0);
  checkSession(s, rows, [], 100_000);
  assert.ok(performance.now() - started < 500, `${performance.now() - started} ms`);
});

test('a live playlist reloaded without a new segment raises a stalled-playlist alert with those loads as evidence', () => {
  // Advances to 12 at 4 s, then twenty reloads say the same.
  const loads = Array.from({ length: 21 }, (_, i) => request(i + 1, i * 2000, { role: RequestRole.Playlist, url: 'https://cdn.example/hi.m3u8', facts: facts(Math.min(10 + i, 12)) }));
  const problems = currentProblems({ session: session(), requests: loads, samples: [], now: 40_500 }, ALL);
  const stalled = problems.find((p) => p.kind === AlertKind.PlaylistStalled);
  assert.ok(stalled, JSON.stringify(problems));
  assert.match(stalled.title, /720p playlist stopped advancing/);
  assert.match(stalled.detail, /36 s with no new segment after sequence 12, on this route/);
  assert.deepEqual(stalled.evidence, [12, 13, 14, 15, 16, 17, 18, 19, 20, 21]);
  // A playlist that keeps advancing is fine.
  const moving = loads.map((r, i) => ({ ...r, facts: facts(10 + i) }));
  assert.equal(currentProblems({ session: session(), requests: moving, samples: [], now: 40_500 }, ALL).length, 0);
});

test('failing segments raise the failure, rung and error-incident alerts, each only when turned on', () => {
  const requests = [request(1, 0), ...[2, 3, 4].map((no) => request(no, no * 2000, { status: 503, bytes: 900 }))];
  const input = { session: session(), requests, samples: [], now: 9000 };
  const kinds = currentProblems(input, ALL).map((p) => p.kind);
  assert.ok(kinds.includes(AlertKind.SegmentsFailing) && kinds.includes(AlertKind.RungFailing) && kinds.includes(AlertKind.ErrorIncident), kinds.join());
  const incident = currentProblems(input, new Set([AlertKind.ErrorIncident]));
  assert.equal(incident.length, 1);
  assert.ok(incident[0]!.evidence.length > 0 && incident[0]!.evidence.every((no) => [2, 3, 4].includes(no)), JSON.stringify(incident));
  assert.match(incident[0]!.detail, /on this route/);
  assert.deepEqual(currentProblems(input, new Set()), []);
});

test('a monitored session records its alerts, announces new ones and summarises requests per minute', () => {
  const s = session({ monitor: { since: 0, kinds: [AlertKind.Rebuffering], minutes: [] }, startedAt: new Date(Date.now() - 6000).toISOString(), playback: [event(0, PlayerEventKind.Play), event(1000, PlayerEventKind.Playing), event(3000, PlayerEventKind.Waiting)] });
  const heard: Alert[] = [];
  const listen = (alert: Alert) => heard.push(alert);
  monitorEvents.on(MonitorEvent.Opened, listen);
  const requests = [request(1, 1000), request(2, 61_000, { status: 404 })];
  assert.equal(checkSession(s, requests, [], 0), 2);
  monitorEvents.off(MonitorEvent.Opened, listen);
  assert.deepEqual(heard.map((a) => a.kind), [AlertKind.Rebuffering]);
  assert.equal(s.alerts?.length, 1);
  assert.deepEqual(s.monitor!.minutes, [{ minute: 0, requests: 1, failed: 0, bytes: 500_000 }, { minute: 1, requests: 1, failed: 1, bytes: 500_000 }]);
  // Counted requests are not counted again.
  assert.equal(summarise(s.monitor!, requests, 2), 2);
  assert.equal(s.monitor!.minutes[0]!.requests, 1);
  // Not monitored: nothing happens.
  assert.equal(checkSession({ ...s, monitor: { ...s.monitor!, until: 1 } }, requests, [], 0), 0);
});
