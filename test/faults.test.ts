import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import fastify from 'fastify';
import { CaptureEngine } from '../src/server/capture.ts';
import { Recorder } from '../src/server/recorder.ts';
import { SESSION_FILE, SESSIONS_FOLDER } from '../src/server/config.ts';
import { psshSystemIds } from '../src/server/eme.ts';
import { faultsRoutes } from '../src/server/routes/faults.ts';
import type { StreamRequest } from '../src/shared/capture.ts';
import { InputKind, RequestRole } from '../src/shared/constants.ts';
import { EmeEventKind, emeSummary, type EmeEvent } from '../src/shared/eme.ts';
import { ANY_RUNG, describeFault, FaultAction, faultOutcomes, FAULTS_NEED_PAGE, FAULTS_PATH, matches, type ActiveFault } from '../src/shared/faults.ts';
import type { Session } from '../src/shared/session.ts';
import { groupStreams, rungName } from '../src/shared/streams.ts';
import { startSite, type Site } from './fixtures.ts';

const WAIT_MS = 30_000;
const WIDEVINE = 'edef8ba979d64acea3c827dcd51d21ed';
const PLAYREADY = '9a04f07998404286ab92e65be0885f95';

/** A PSSH box: version 1 carries key IDs; the data at the end stands for the licence-server payload. */
function pssh(systemId: string, version = 0): Buffer {
  const kids = version ? Buffer.concat([Buffer.from([0, 0, 0, 1]), Buffer.alloc(16, 1)]) : Buffer.alloc(0);
  const body = Buffer.concat([Buffer.from([version, 0, 0, 0]), Buffer.from(systemId, 'hex'), kids, Buffer.from([0, 0, 0, 2, 9, 9])]);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length);
  header.write('pssh', 4);
  return Buffer.concat([header, body]);
}

test('PSSH: reads every system ID from concatenated boxes, and nothing from junk', () => {
  assert.deepEqual(psshSystemIds(Buffer.concat([pssh(WIDEVINE), pssh(PLAYREADY, 1)])), ['edef8ba9-79d6-4ace-a3c8-27dcd51d21ed', '9a04f079-9840-4286-ab92-e65be0885f95']);
  assert.deepEqual(psshSystemIds(new TextEncoder().encode('{"kids":["abc"]}')), []);
  assert.deepEqual(psshSystemIds(new Uint8Array()), []);
});

const request = (fields: Partial<StreamRequest>): StreamRequest => ({ no: 1, at: 0, role: RequestRole.Segment, method: 'GET', url: 'http://x/a.m4s', timing: {}, cdn: { cache: 'unknown' }, requestHeaders: {}, responseHeaders: {}, ...fields });

test('EME summary: a refused licence request leads, with its status', () => {
  const events: EmeEvent[] = [
    { at: 0, kind: EmeEventKind.Access, keySystem: 'com.widevine.alpha', robustness: ['SW_SECURE_CRYPTO'] },
    { at: 10, kind: EmeEventKind.CreateSession, session: 1, sessionType: 'temporary' },
    { at: 20, kind: EmeEventKind.Message, session: 1, messageType: 'license-request', bytes: 300 },
    { at: 260, kind: EmeEventKind.UpdateFailed, session: 1, error: 'TypeError: bad' },
  ];
  const refused = emeSummary(events, [request({ role: RequestRole.Licence, method: 'POST', at: 25, status: 403, timing: { total: 230 } })]);
  assert.equal(refused.headline, 'Licence refused after 230 ms: HTTP 403');
  assert.equal(refused.rounds[0]?.request?.status, 403);
  const usable = emeSummary([...events.slice(0, 3), { at: 200, kind: EmeEventKind.Update, session: 1 }, { at: 210, kind: EmeEventKind.KeyStatuses, session: 1, keys: [{ id: 'ab', status: 'usable' }] }], []);
  assert.equal(usable.headline, 'Keys usable, playback protected by com.widevine.alpha (Widevine L3)');
  assert.equal(usable.rounds[0]?.answeredAt, 200);
});

test('fault rules match by role, rung, sequence range and address, and run out', () => {
  const rule: ActiveFault = { id: 'r', addedAt: 0, used: 0, target: '360p', role: RequestRole.Segment, action: FaultAction.Status, status: 404, from: 5, to: 6, count: 1 };
  const seg = { role: RequestRole.Segment, rung: '360p', sequence: 5, url: 'http://x/seg_5.m4s' };
  assert.ok(matches(rule, seg, 1));
  assert.ok(!matches(rule, { ...seg, rung: '180p' }, 1));
  assert.ok(!matches(rule, { ...seg, sequence: 7 }, 1));
  assert.ok(!matches({ ...rule, used: 1 }, seg, 1));
  assert.ok(!matches({ ...rule, until: 1 }, seg, 1));
  assert.ok(matches({ ...rule, target: ANY_RUNG, from: undefined, urlIncludes: 'seg_' }, { ...seg, rung: '180p' }, 1));
  assert.equal(describeFault(rule), 'HTTP 404 on segment seq 5–6 of 360p (next 1)');
});

test('fault outcome: retries, time to the next good request of the rung, rung switch and stall', () => {
  const faults = { rules: [], injected: [{ at: 1000, ruleId: 'r', what: '', url: 'http://x/a.m4s?t=1', role: RequestRole.Segment, rung: '360p' }] };
  const playback = [{ at: 0, kind: 'play', position: 0, height: 360 }, { at: 100, kind: 'playing', position: 0, height: 360 }, { at: 1500, kind: 'waiting', position: 4, height: 360 }, { at: 2500, kind: 'playing', position: 4, height: 360 }] as Session['playback'];
  const rows = [
    { rung: '360p', request: request({ at: 900, url: 'http://x/a.m4s?t=1', status: 404, injected: 'r' }) },
    { rung: '360p', request: request({ at: 1200, url: 'http://x/a.m4s?t=2', status: 404 }) },
    { rung: '180p', request: request({ at: 1800, url: 'http://x/b.m4s', status: 200 }) },
    { rung: '360p', request: request({ at: 2600, url: 'http://x/c.m4s', status: 200 }) },
  ];
  const [outcome] = faultOutcomes({ faults, playback }, rows);
  assert.deepEqual({ ...outcome, fault: undefined }, { fault: undefined, retries: 1, recoveredAfter: 1600, switchedTo: '180p', stallMs: 1000, stallOngoing: false });
});

let site: Site;
let dataDir: string;
let engine: CaptureEngine;
const app = fastify();

before(async () => {
  site = await startSite();
  dataDir = mkdtempSync(join(tmpdir(), 'bitdog-faults-'));
  engine = new CaptureEngine({ dataDir, headless: true, packets: false }, { onSession: () => {}, onCapture: () => {} });
  await app.register(faultsRoutes, { engine });
});
after(async () => {
  await engine?.stop();
  await app.close();
  site?.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function until<T>(read: () => T | undefined | false): Promise<T> {
  for (const end = Date.now() + WAIT_MS; Date.now() < end; await setTimeout(100)) {
    const value = read();
    if (value) return value;
  }
  throw new Error(`Not ready in time: ${JSON.stringify(engine.session?.faults ?? engine.session?.eme)?.slice(0, 2000)} ${JSON.stringify(engine.capture?.requests.map((r) => [r.at, r.url.split("/").at(-1), r.status, r.error]))}`);
}
const saved = (id: string) => readFileSync(join(dataDir, SESSIONS_FOLDER, id, SESSION_FILE), 'utf8');

test('injects a 404 into a segment, marks it as BitDog\'s, and measures how the player got past it', async () => {
  // The /stall page holds back sequence 2 for seconds, so the rule is in place before sequence 3 is asked for, however
  // loaded the machine is; on /watch the player could fetch every segment before the rule arrived.
  await engine.start(`${site.origin}/stall`);
  const added = await app.inject({ method: 'POST', url: FAULTS_PATH, payload: { target: ANY_RUNG, role: RequestRole.Segment, action: FaultAction.Status, status: 404, from: 3, count: 1 } });
  assert.equal(added.statusCode, 200, added.body);
  const rule = added.json<ActiveFault>();
  const marked = await until(() => engine.capture?.requests.find((r) => r.injected === rule.id));
  assert.equal(marked.status, 404);
  const [fault] = engine.session!.faults!.injected;
  assert.equal(fault?.ruleId, rule.id);
  assert.equal(fault?.url, marked.url);
  // The player either asks again for the rung or switches to another. Waited for as the outcome itself: BitDog's own
  // segment requests arrive too, and they are not the player's recovery.
  const session = engine.session!;
  const outcomeNow = () => {
    const rungs = new Map(groupStreams(session).flatMap((s) => s.playlists).flatMap((p) => (p.document ? [[p.document.id, rungName(p)] as const] : [])));
    const [outcome] = faultOutcomes(session, engine.capture!.requests.map((request) => ({ rung: rungs.get(request.documentId ?? '') ?? '', request })));
    return (outcome?.recoveredAfter !== undefined || outcome?.switchedTo !== undefined) && outcome;
  };
  const outcome = await until(outcomeNow);
  assert.ok(outcome.recoveredAfter !== undefined || outcome.switchedTo, JSON.stringify(outcome));
  assert.equal((await app.inject({ method: 'DELETE', url: `${FAULTS_PATH}/${rule.id}` })).statusCode, 200);
  const { id } = session;
  await engine.stop();
  const stored = JSON.parse(saved(id)) as Session;
  assert.equal(stored.faults?.rules[0]?.used, 1);
  assert.equal(stored.faults?.injected.length, 1);
});

test('fault injection needs a page', async () => {
  await engine.start(`${site.origin}/open/dvr.m3u8`);
  const refused = await app.inject({ method: 'POST', url: FAULTS_PATH, payload: { target: ANY_RUNG, role: RequestRole.Segment, action: FaultAction.Delay, delayMs: 100 } });
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.json<{ message: string }>().message, FAULTS_NEED_PAGE);
  await engine.stop();
});

test('records the EME timeline in order, and never a payload', async () => {
  await engine.start(`${site.origin}/clearkey`);
  const eme = await until(() => engine.session?.eme?.some((e) => e.kind === EmeEventKind.UpdateFailed) && engine.session.eme);
  const kinds = eme.map((e) => e.kind);
  assert.deepEqual(kinds.slice(0, 7), [EmeEventKind.Access, EmeEventKind.CreateKeys, EmeEventKind.SetKeys, EmeEventKind.CreateSession, EmeEventKind.GenerateRequest, EmeEventKind.Message, EmeEventKind.UpdateFailed]);
  assert.ok(eme.every((e, i) => i === 0 || e.at >= eme[i - 1]!.at), 'on one clock, oldest first');
  assert.equal(eme[0]?.keySystem, 'org.w3.clearkey');
  assert.equal(eme[3]?.sessionType, 'temporary');
  assert.equal(eme[5]?.messageType, 'license-request');
  assert.ok((eme[5]?.bytes ?? 0) > 0);
  assert.equal(eme[6]?.bytes, 'not a licence'.length);
  assert.match(eme[6]?.error ?? '', /\w/);
  const id = engine.session!.id;
  await engine.stop();
  const text = saved(id);
  // The licence the page sent, the key ID request and the CDM's message (which names the same key) are all absent.
  for (const payload of ['not a licence', Buffer.from('not a licence').toString('base64'), 'LwVHf8JLtPrv2GUXFW2v_A', 'kids']) assert.ok(!text.includes(payload), payload);
  assert.match(emeSummary(JSON.parse(text).eme as EmeEvent[], []).headline, /^The CDM rejected the licence after \d+ ms/);
});

test('an injected fault marks only its own byte range of a file cut into segments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bitdog-range-'));
  const recorder = new Recorder(dir, 'http://x/watch', InputKind.Page, [], { onChange: () => {}, onCapture: () => {} });
  recorder.addInjectedFault({ at: 0, ruleId: 'r', what: '', url: 'http://x/all.mp4', range: 'bytes=0-99', role: RequestRole.Segment, rung: '' });
  recorder.addRequest(request({ url: 'http://x/all.mp4', requestHeaders: { range: 'bytes=100-199' }, status: 404 }));
  recorder.addRequest(request({ url: 'http://x/all.mp4', requestHeaders: { range: 'bytes=0-99' }, status: 404 }));
  assert.deepEqual([recorder.request(1)?.injected, recorder.request(2)?.injected], [undefined, 'r']);
  recorder.end();
  rmSync(dir, { recursive: true, force: true });
});
