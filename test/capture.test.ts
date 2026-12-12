import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserContext } from 'playwright-core';
import { networkThrottle, unstableStep } from '../src/server/browser.ts';
import { CAPTURE_FILE, LOOPBACK, SESSION_FILE, SESSIONS_FOLDER } from '../src/server/config.ts';
import { latestStill, Still } from '../src/server/stills.ts';
import { StillReason } from '../src/shared/stills.ts';
import { startServer, type RunningServer } from '../src/server/server.ts';
import { audioLayout, AudioLayout } from '../src/shared/audio.ts';
import { Api, DocumentKind, FetchedBy, IncidentSource, RequestRole, SessionStatus, THROTTLE_NEEDS_PAGE, THROTTLE_PRESETS, ThrottlePreset, UNSTABLE_LINE } from '../src/shared/constants.ts';
import { drmAnswer, Protection } from '../src/shared/drm.ts';
import { byNo, type CaptureBatch } from '../src/shared/capture.ts';
import { parseMedia } from '../src/shared/hls.ts';
import { PlayerEventKind, qoeOf, stallCauses } from '../src/shared/playback.ts';
import { MseEventKind, type SavedSession, type Session } from '../src/shared/session.ts';
import { diagnose, Layer, Rule } from '../src/shared/diagnosis.ts';
import { groupStreams } from '../src/shared/streams.ts';
import { timingFindings, TimingCheck } from '../src/shared/timing.ts';
import { TrackKind } from '../src/shared/tracks.ts';
import { MSE_TYPE, PDT_SHIFT_S, startSite, type Site } from './fixtures.ts';

const WAIT_MS = 30_000;
let site: Site;
let elsewhere: Site;
let dataDir: string;
let bitdog: RunningServer;

/** The newest saved session, and everything it captured. */
const newest = () => join(dataDir, SESSIONS_FOLDER, readdirSync(join(dataDir, SESSIONS_FOLDER)).toSorted().at(-1)!);
const savedSession = () => JSON.parse(readFileSync(join(newest(), SESSION_FILE), 'utf8')) as Session;
const savedRequests = () => readFileSync(join(newest(), CAPTURE_FILE), 'utf8').trim().split('\n').flatMap((line) => (JSON.parse(line) as CaptureBatch).requests);

before(async () => {
  elsewhere = await startSite();
  site = await startSite(elsewhere.origin);
  dataDir = mkdtempSync(join(tmpdir(), 'bitdog-data-'));
  bitdog = await startServer({ dataDir, headless: true, packets: false });
});
after(async () => {
  await bitdog?.close();
  site?.close();
  elsewhere?.close();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); // Chrome writes to its profile a moment longer
});

const post = (url: string, headers: Record<string, string> = {}, options: { keepSignedIn?: boolean } = {}) =>
  fetch(bitdog.url + Api.session, { method: 'POST', body: JSON.stringify({ url, ...options }), headers: { 'content-type': 'application/json', ...headers } });

/** Opens a URL the way the dashboard does and follows the live updates until `ready`. */
async function open(url: string, ready: (session: Session) => boolean, options: { keepSignedIn?: boolean } = {}): Promise<Session> {
  assert.equal((await post(url, {}, options)).status, 202);
  const events = await fetch(bitdog.url + Api.events, { headers: { accept: 'text/event-stream' }, signal: AbortSignal.timeout(WAIT_MS) });
  let text = '';
  let last: Session | null = null;
  try {
    for await (const chunk of events.body!.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      const messages = text.split('\n\n');
      text = messages.pop()!;
      for (const message of messages.filter((m) => m.startsWith('data: '))) {
        last = JSON.parse(message.slice('data: '.length)) as Session | null;
        if (last?.input.url === url && ready(last)) return last;
      }
    }
  } catch (err) {
    throw new Error(`Not ready in time. Last session: ${JSON.stringify(last, null, 1)?.slice(0, 3000)}`, { cause: err });
  }
  throw new Error('The live updates ended early');
}

const complete = (s: Session) => s.documents.length === 4;

test('finds the manifest a page plays and reads every playlist, also the ones the player skipped', async () => {
  const session = await open(`${site.origin}/watch`, (s) => complete(s) && s.players.length > 0 && s.drmKeysAttached !== null);
  const [stream, ...others] = groupStreams(session);
  assert.equal(others.length, 0);
  assert.equal(stream?.root.kind, DocumentKind.HlsMaster);
  assert.equal(stream.root.url, `${site.origin}/hls/master.m3u8`);
  assert.deepEqual(stream.playlists.map((p) => p.variant?.height ?? p.rendition?.type), [360, 180, 'AUDIO']);
  assert.ok(stream.playlists.every((p) => p.document));
  assert.ok(session.documents.some((d) => d.fetchedBy === FetchedBy.BitDog), 'the skipped rung was filled in');
  assert.deepEqual(session.players.map((p) => p.name), ['hls.js']);
  assert.equal(session.drmKeysAttached, false);
  assert.deepEqual(session.failures, []);
});

test('finds a manifest with no extension and a plain-text type', async () => {
  const session = await open(`${site.origin}/odd`, complete);
  assert.equal(groupStreams(session)[0]?.root.url, `${site.origin}/hls/play?id=7`);
});

test('follows a live playlist behind a redirected manifest', async () => {
  const session = await open(`${site.origin}/live`, (s) => complete(s) && s.documents.some((d) => d.playerLoads >= 3));
  const [stream, ...others] = groupStreams(session);
  assert.equal(others.length, 0);
  assert.equal(stream?.root.requestedUrl, `${site.origin}/hls/moved.m3u8`);
  assert.equal(stream.root.url, `${site.origin}/hls/live/master.m3u8`);
  const reloaded = session.documents.find((d) => d.playerLoads >= 3)!;
  assert.equal(parseMedia(reloaded.text, reloaded.url).endList, null);
});

test('stopping saves the session to its own folder', async () => {
  const session = await open(`${site.origin}/watch`, complete);
  await fetch(bitdog.url + Api.session, { method: 'DELETE' });
  const saved = JSON.parse(readFileSync(join(dataDir, SESSIONS_FOLDER, session.id, SESSION_FILE), 'utf8')) as Session;
  assert.equal(saved.status, SessionStatus.Ended);
  assert.equal(saved.documents.length, 4);
});

test('with Keep me signed in, a login survives a restart', async () => {
  const signedIn = { keepSignedIn: true };
  await open(`${site.origin}/login`, (s) => s.status === SessionStatus.Recording, signedIn);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.ok(complete(await open(`${site.origin}/private`, complete, signedIn)), 'and the next address opened');
  await bitdog.close();
  bitdog = await startServer({ dataDir, headless: true, packets: false });
  assert.ok(complete(await open(`${site.origin}/private`, complete, signedIn)));
});

test('without it, every page opens in a clean profile that keeps no login', async () => {
  const privateCookie = () => site.seen.filter((r) => r.url === '/private').at(-1)?.headers.cookie ?? '';
  await open(`${site.origin}/login`, (s) => s.status === SessionStatus.Recording);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await open(`${site.origin}/private`, (s) => s.status === SessionStatus.Recording);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.doesNotMatch(privateCookie(), /user=1/);
});

test('reads a manifest address without a browser', async () => {
  const session = await open(`${site.origin}/open/master.m3u8`, (s) => s.status === SessionStatus.Ended);
  assert.equal(session.documents.length, 4);
  assert.equal(session.drmKeysAttached, null);
});

test('tells separate audio from joint audio by reading the segments', async () => {
  const tracksRead = (s: Session) => s.documents.filter((d) => d.tracks).length;
  const separate = await open(`${site.origin}/open/master.m3u8`, (s) => tracksRead(s) === 3);
  assert.equal(audioLayout(groupStreams(separate)[0]!).layout, AudioLayout.Separate);
  const joint = await open(`${site.origin}/open/joint.m3u8`, (s) => tracksRead(s) === 1);
  assert.equal(audioLayout(groupStreams(joint)[0]!).layout, AudioLayout.Joint);
});

test('records every request, what the segments really hold, and the player', async () => {
  await open(`${site.origin}/watch`, (s) => complete(s) && s.drmKeysAttached !== null);
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const session = await open(`${site.origin}/open/joint.m3u8`, (s) => s.status === SessionStatus.Ended);
  assert.ok(session);
  const folder = readdirSync(join(dataDir, SESSIONS_FOLDER)).toSorted().at(-2)!;
  const batches = readFileSync(join(dataDir, SESSIONS_FOLDER, folder, CAPTURE_FILE), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as CaptureBatch);
  const requests = batches.flatMap((b) => b.requests);
  assert.deepEqual(requests.map((r) => r.no), requests.map((_, i) => i + 1));
  for (const role of [RequestRole.Manifest, RequestRole.Playlist, RequestRole.Init, RequestRole.Segment]) assert.ok(requests.some((r) => r.role === role), role);
  const segment = requests.find((r) => !r.fetchedBy && r.role === RequestRole.Segment && r.tracks?.[0]?.kind === TrackKind.Video)!;
  const [video] = segment.tracks!;
  assert.deepEqual([video!.width, video!.height, video!.fps, video!.packets, video!.duration, video!.startsWithKeyframe], [640, 360, 25, 50, 2, true]);
  assert.equal(segment.duration, 2);
  assert.ok(segment.bytes! > 0 && segment.timing.firstByte !== undefined && segment.server && segment.protocol);
  const samples = batches.flatMap((b) => b.samples);
  assert.ok(samples.some((p) => p.height === 360 && p.buffer > 0 && p.frames > 0));
  const saved = JSON.parse(readFileSync(join(dataDir, SESSIONS_FOLDER, folder, SESSION_FILE), 'utf8')) as Session;
  assert.ok(saved.playback?.some((e) => e.kind === PlayerEventKind.Playing && e.height === 360), JSON.stringify(saved.playback));
  assert.ok(qoeOf(saved.playback!, Infinity).startupMs! >= 0);
});

test('finds a cut audio frame, misaligned keyframes and a drifting clock', async () => {
  const flagged = (s: Session) => s.documents.length === 4;
  await open(`${site.origin}/timing`, flagged);
  await new Promise((resolve) => setTimeout(resolve, 6000));
  await fetch(bitdog.url + Api.session, { method: 'DELETE' });
  const folder = readdirSync(join(dataDir, SESSIONS_FOLDER)).toSorted().at(-1)!;
  const saved = JSON.parse(readFileSync(join(dataDir, SESSIONS_FOLDER, folder, SESSION_FILE), 'utf8')) as Session;
  const requests = readFileSync(join(dataDir, SESSIONS_FOLDER, folder, CAPTURE_FILE), 'utf8').trim().split('\n').flatMap((line) => (JSON.parse(line) as CaptureBatch).requests);
  const name = new Map(saved.documents.map((d) => [d.id, d.requestedUrl.split('/').at(-1)!]));
  const { findings } = timingFindings({ requests, rungOf: (id) => name.get(id ?? '') ?? '', startedAt: Date.parse(saved.startedAt) });
  const found = (check: TimingCheck) => findings.filter((f) => f.check === check);
  assert.equal(found(TimingCheck.CutAudioFrame)[0]?.rung, 'audio.m3u8');
  assert.match(found(TimingCheck.CutAudioFrame)[0]!.measured, /sequence 1 written as 0\.005 s/);
  assert.match(found(TimingCheck.Misaligned)[0]!.rung, /video\.m3u8.*mis\.m3u8|mis\.m3u8.*video\.m3u8/);
  const drift = found(TimingCheck.Drift)[0];
  assert.equal(drift?.rung, 'video.m3u8');
  assert.ok(Math.abs(Number.parseFloat(drift.measured) - PDT_SHIFT_S) <= 0.1, drift.measured);
  assert.deepEqual(found(TimingCheck.TimestampGap), []);
});

test('a never-ending response does not hold up the list, and only real licences count', async () => {
  const started = Date.now();
  await open(`${site.origin}/feed`, (s) => complete(s));
  await new Promise((resolve) => setTimeout(resolve, 4000));
  await fetch(bitdog.url + Api.session, { method: 'DELETE' });
  const requests = savedRequests();
  const segments = requests.filter((r) => r.role === RequestRole.Segment);
  assert.ok(segments.length >= 6, `${segments.length} segments recorded`);
  assert.ok(segments.every((r) => Date.parse(savedSession().startedAt) + r.at < started + 30_000));
  assert.ok(!requests.some((r) => r.url.includes('licenses')), 'a licence page is not a DRM licence');
  const withHeader = requests.find((r) => 'x-axdrm-message' in r.requestHeaders);
  assert.equal(withHeader?.requestHeaders['x-axdrm-message'], '(hidden by BitDog)');
});

test('reads a playlist that cuts one file into segments by byte ranges', async () => {
  await open(`${site.origin}/ranges`, (s) => s.documents.length === 1);
  await new Promise((resolve) => setTimeout(resolve, 4000));
  await fetch(bitdog.url + Api.session, { method: 'DELETE' });
  const requests = savedRequests().filter((r) => r.url.endsWith('/single.m4s'));
  assert.equal(requests[0]?.role, RequestRole.Init);
  const segments = requests.filter((r) => r.role === RequestRole.Segment);
  assert.deepEqual(segments.map((r) => r.sequence), [0, 1, 2, 3]);
  assert.ok(segments.every((r) => r.tracks?.[0]?.packets === 50), JSON.stringify(segments.map((r) => r.tracksError ?? r.tracks?.[0]?.packets)));
});

test('names the DRM system in use and reports a refused licence', async () => {
  const session = await open(`${site.origin}/clearkey`, (s) => s.drmSystems.length > 0 && s.incidents.some((i) => i.source === IncidentSource.Drm) && complete(s));
  const { protection, systems } = drmAnswer(session, groupStreams(session)[0]!);
  assert.equal(protection, Protection.Drm);
  assert.deepEqual(systems, ['ClearKey']);
});

test('measures a stall and names the late segment behind it', async () => {
  const stalled = (s: Session) => qoeOf(s.playback ?? [], Infinity).stalls.some((st) => !st.ongoing);
  await open(`${site.origin}/stall`, stalled);
  await open(`${site.origin}/open/joint.m3u8`, (s) => s.status === SessionStatus.Ended);
  const folder = readdirSync(join(dataDir, SESSIONS_FOLDER)).toSorted().at(-2)!;
  const saved = JSON.parse(readFileSync(join(dataDir, SESSIONS_FOLDER, folder, SESSION_FILE), 'utf8')) as Session;
  const requests = readFileSync(join(dataDir, SESSIONS_FOLDER, folder, CAPTURE_FILE), 'utf8').trim().split('\n').flatMap((line) => (JSON.parse(line) as CaptureBatch).requests);
  const qoe = qoeOf(saved.playback!, Infinity);
  assert.ok(qoe.startupMs! >= 0);
  const [stall] = qoe.stalls;
  assert.ok(stall!.end - stall!.start > 1000, JSON.stringify(stall));
  const [cause] = stallCauses(stall!, requests);
  assert.match(byNo(requests, cause!.no)!.url, /seg_\d_2\.m4s$/);
  assert.match(cause!.reason, /still downloading when the stall began/);
});

test('reports a missing segment and what Chrome says about a damaged one', async () => {
  const session = await open(`${site.origin}/broken`, (s) => s.incidents.some((i) => i.status === 404) && s.incidents.some((i) => i.source === IncidentSource.Chrome));
  const missing = session.incidents.find((i) => i.status === 404);
  assert.equal(missing?.role, RequestRole.Segment);
  assert.match(missing.url!, /seg_0_1\.m4s$/);
});

test('a playlist whose token changes on every reload stays one playlist', async () => {
  const session = await open(`${site.origin}/rotating`, (s) => s.documents.some((d) => d.playerLoads >= 12) && complete(s));
  assert.equal(groupStreams(session).length, 1);
});

test('never sends the login headers of one site to another', async () => {
  await open(`${site.origin}/leak`, (s) => s.documents.length === 3);
  const asked = elsewhere.seen.filter((r) => r.url === '/open/media_1.m3u8');
  assert.ok(asked.length > 0);
  assert.ok(asked.every((r) => !r.headers['access-token'] && !r.headers['x-session-id']));
  assert.ok(site.seen.some((r) => r.url === '/hls/away.m3u8' && r.headers['access-token']), 'the site itself still gets them');
});

test('stopping does not wait for a server that never answers', async () => {
  await open(`${site.origin}/slow.m3u8`, (s) => s.status === SessionStatus.Recording);
  const started = Date.now();
  await fetch(bitdog.url + Api.session, { method: 'DELETE' });
  assert.ok(Date.now() - started < 2000);
});

test('reopens a saved session with everything it captured', async () => {
  const listed = await (await fetch(bitdog.url + Api.saved)).json() as SavedSession[];
  const timing = listed.find((s) => s.url.endsWith('/timing'))!;
  assert.equal((await fetch(`${bitdog.url}${Api.saved}/${encodeURIComponent(timing.id)}`, { method: 'POST' })).status, 200);
  assert.equal((await fetch(`${bitdog.url}${Api.saved}/..%2F..%2Fetc`, { method: 'POST' })).status, 404);
  const session = await open(`${site.origin}/watch`, complete);
  assert.ok(session, 'a new capture still starts afterwards');
});

test('a long live window does not make every update carry the whole playlist', async () => {
  const session = await open(`${site.origin}/open/dvr.m3u8`, (s) => s.documents[0]?.facts?.segments === 5400);
  assert.equal(session.documents[0]!.text, '', 'the update carries a summary, not the text');
  assert.equal(session.documents[0]!.facts?.windowSeconds, 10_800);
  const { text } = (await (await fetch(`${bitdog.url}${Api.documents}/${session.documents[0]!.id}`)).json()) as { text: string };
  assert.ok(text.split('\n').length > 10_000, 'the text is there when asked for');
  await fetch(bitdog.url + Api.session, { method: 'DELETE' });
  assert.ok(readFileSync(join(newest(), SESSION_FILE), 'utf8').length < 20_000, 'nor is it rewritten into the session file');
});

test('says what went wrong', async () => {
  const failed = (s: Session) => s.status === SessionStatus.Failed;
  assert.match((await open(`${site.origin}/open/missing.m3u8`, failed)).error!, /HTTP 404/);
  assert.match((await open('http://127.0.0.1:1/', failed)).error!, /Could not open the page/);
});

test('throttle: a frame that moved to another site gets a fresh CDP session, not its detached one', async () => {
  const frame = {};
  const page = Object.assign(new EventEmitter(), { mainFrame: () => ({}), frames: () => [page.mainFrame(), frame] });
  const sent: number[] = [];
  let opened = 0;
  let detached = false;
  const context = Object.assign(new EventEmitter(), {
    pages: () => [page],
    newCDPSession: async () => {
      const id = opened++;
      // Session 1 is the frame's first one; it detaches once the frame moves to another process.
      return { send: async () => { if (detached && id === 1) throw new Error('Target closed'); sent.push(id); } };
    },
  }) as unknown as BrowserContext;
  await networkThrottle(context)(THROTTLE_PRESETS[ThrottlePreset.Slow3g].limit);
  assert.deepEqual(sent, [0, 1]);
  detached = true;
  page.emit('framenavigated', frame);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(sent, [0, 1, 2]);
});

test('throttle: an unstable line moves every second through the fixed pattern, and stops with the window', async () => {
  const page = Object.assign(new EventEmitter(), { mainFrame: () => ({}), frames: () => [page.mainFrame()] });
  const sent: { latency: number; downloadThroughput: number }[] = [];
  const window = Object.assign(new EventEmitter(), {
    pages: () => [page],
    newCDPSession: async () => ({ send: async (_method: string, params: { latency: number; downloadThroughput: number }) => { sent.push(params); } }),
  });
  const limit = THROTTLE_PRESETS[ThrottlePreset.Unstable].limit!;
  await networkThrottle(window as unknown as BrowserContext)(limit);
  await delay(2100);
  window.emit('close');
  const count = sent.length;
  await delay(1100);
  assert.equal(sent.length, count);
  assert.deepEqual(sent.slice(0, 3).map((p) => p.latency), [0, 1, 2].map((s) => unstableStep(limit, s).latencyMs));
  assert.deepEqual(sent.slice(0, 3).map((p) => p.downloadThroughput), [0, 1, 2].map((s) => unstableStep(limit, s).mbps * 125_000));
  assert.equal(unstableStep(limit, UNSTABLE_LINE.length).mbps, unstableStep(limit, 0).mbps);
});

test('refuses other websites and addresses that are not web pages', async () => {
  assert.equal((await post(`${site.origin}/watch`, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('file:///etc/passwd')).status, 400);
  assert.equal((await post('')).status, 400);
});

test('throttle: limits the page network, notes when, and refuses without a page', async () => {
  const throttle = (body: object) => fetch(bitdog.url + Api.throttle, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  await open(`${site.origin}/slow.m3u8`, (s) => s.status === SessionStatus.Recording);
  const refused = await throttle({ preset: ThrottlePreset.Slow3g });
  assert.equal(refused.status, 409);
  assert.equal(((await refused.json()) as { message: string }).message, THROTTLE_NEEDS_PAGE);
  assert.equal((await throttle({ preset: 'dial-up' })).status, 400);

  await open(`${site.origin}/live`, complete);
  assert.equal((await throttle({ preset: ThrottlePreset.Slow3g })).status, 200);
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.equal((await throttle({ mbps: 50, latencyMs: 0 })).status, 200);
  await fetch(bitdog.url + Api.session, { method: 'DELETE' });
  const changes = savedSession().throttle!;
  assert.deepEqual(changes.map((c) => c.limit), [THROTTLE_PRESETS[ThrottlePreset.Slow3g].limit, { mbps: 50, latencyMs: 0 }]);
  const [slow, fast] = changes;
  const during = savedRequests().filter((r) => !r.fetchedBy && r.at > slow!.at && r.at < fast!.at - 1000 && r.timing.firstByte !== undefined); // A request in flight when the limit lifts finishes early.
  assert.ok(during.length > 0 && during.every((r) => r.timing.firstByte! >= THROTTLE_PRESETS[ThrottlePreset.Slow3g].limit!.latencyMs * 0.9), JSON.stringify(during.map((r) => [r.url, r.timing])));
});

test('records a Media Source append the browser refuses, and diagnoses it as player and browser with healthy downloads', async () => {
  const appendError = (s: Session) => Boolean(s.mse?.events.some((e) => e.kind === MseEventKind.AppendError));
  const live = await open(`${site.origin}/mse`, appendError);
  await fetch(bitdog.url + Api.session, { method: 'DELETE' });
  const failed = live.mse!.events.find((e) => e.kind === MseEventKind.AppendError)!;
  assert.equal(failed.mime, MSE_TYPE);
  assert.ok(failed.bytes! > 1000, JSON.stringify(failed));
  const requests = savedRequests();
  assert.ok(requests.some((r) => r.role === RequestRole.Segment && r.status === 200));
  const [found] = diagnose({ session: savedSession(), requests, samples: [] }).incidents.filter((i) => i.rule === Rule.AppendFailed);
  assert.equal(found?.layer, Layer.Player);
  assert.ok(found.clearing.some((x) => x.layer === Layer.Cdn), JSON.stringify(found));
});

test('Media Source: aborted appends are not counted, a refused append keeps the one in flight, a throwing endOfStream is not recorded', async () => {
  const ended = (s: Session) => Boolean(s.mse?.events.some((e) => e.kind === MseEventKind.EndedWithError));
  const { mse } = await open(`${site.origin}/mse-edges`, ended);
  await fetch(bitdog.url + Api.session, { method: 'DELETE' });
  const of = (kind: MseEventKind) => mse!.events.filter((e) => e.kind === kind);
  assert.equal(mse!.appends, 2, JSON.stringify(mse));
  assert.equal(of(MseEventKind.Aborted).length, 2);
  assert.match(of(MseEventKind.AppendRefused)[0]?.message ?? '', /InvalidStateError/);
  assert.deepEqual(of(MseEventKind.EndedWithError).map((e) => e.message), ["endOfStream('network')"]);
});

test('a player that adds its own query to segment addresses still has its segments matched to their rungs', async () => {
  // Read from this session's own folder until the player's own segments are in it, decoded: `complete` only means the
  // playlists are read, and the player may not have asked for a segment yet.
  const { id } = await open(`${site.origin}/viewer`, complete);
  const file = join(dataDir, SESSIONS_FOLDER, id, CAPTURE_FILE);
  const viewerSegments = () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : []).flatMap((line) => (JSON.parse(line) as CaptureBatch).requests)
    .filter((r) => r.role === RequestRole.Segment && !r.fetchedBy && r.url.includes('viewer=7'));
  const deadline = Date.now() + WAIT_MS;
  while (!viewerSegments().some((r) => r.tracks?.length) && Date.now() < deadline) await delay(100);
  await fetch(bitdog.url + Api.session, { method: 'DELETE' });
  const segments = viewerSegments();
  assert.ok(segments.length > 0, 'the player asked with its own query');
  assert.ok(segments.every((r) => r.documentId && r.sequence !== undefined), JSON.stringify(segments.map((r) => [r.url, r.documentId, r.sequence])));
  assert.ok(segments.some((r) => r.tracks?.length), 'and they were decoded');
});

/** A JPEG's width, from its start-of-frame marker. */
function jpegWidth(jpeg: Buffer): number {
  assert.equal(jpeg.readUInt16BE(0), 0xffd8, 'a JPEG');
  for (let i = 2; i < jpeg.length;) {
    const marker = jpeg.readUInt16BE(i);
    if (marker === 0xffc0 || marker === 0xffc2) return jpeg.readUInt16BE(i + 7);
    i += 2 + jpeg.readUInt16BE(i + 2);
  }
  throw new Error('No start of frame');
}

test('keeps stills of the page video: the newest in memory, one per stall start on disk, small JPEGs, never a sequence', async () => {
  const session = await open(`${site.origin}/stall`, (s) => qoeOf(s.playback ?? [], Infinity).stalls.length > 0 && (s.stills ?? []).some((still) => still.reason === StillReason.Waiting));
  const latest = latestStill(session.id);
  assert.ok(latest, 'the newest still is held');
  assert.ok(jpegWidth(latest.jpeg) <= Still.widthPx && latest.jpeg.length < 64 * 1024, `${jpegWidth(latest.jpeg)} px, ${latest.jpeg.length} bytes`);
  assert.ok(session.stills!.length <= Still.kept);
  for (const still of session.stills!) {
    const file = join(newest(), Still.folder, still.file);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(jpegWidth(readFileSync(file)) <= Still.widthPx);
  }
});

test('takes no still while the page is hidden', async () => {
  // The /watch page, told it is hidden; everything else comes from the fixture site.
  const hide = '<script>Object.defineProperty(document, "visibilityState", { get: () => "hidden" });</script>';
  const proxy = createServer(async (request, response) => {
    const answer = await fetch(`${site.origin}${request.url === '/hidden' ? '/watch' : request.url}`, { headers: { referer: request.headers.referer ?? '' } });
    const body = Buffer.from(await answer.arrayBuffer());
    response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? '' }).end(request.url === '/hidden' ? Buffer.concat([Buffer.from(hide), body]) : body);
  }).listen(0, LOOPBACK);
  await once(proxy, 'listening');
  try {
    const session = await open(`http://${LOOPBACK}:${(proxy.address() as AddressInfo).port}/hidden`, (s) => qoeOf(s.playback ?? [], Infinity).firstFrameAt !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    assert.equal(latestStill(session.id), undefined);
    assert.deepEqual(session.stills ?? [], []);
  } finally {
    proxy.close();
  }
});
