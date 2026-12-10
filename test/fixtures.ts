import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFile, DataStream, Endianness, MP4BoxBuffer } from 'mp4box';

const HLS_JS = fileURLToPath(new URL('../node_modules/hls.js/dist/hls.mjs', import.meta.url));

/** Two H.264 rungs (360p, 180p) and one AAC audio group as fMP4 HLS with PROGRAM-DATE-TIME, 12 s in 2 s segments. */
function makeHls(dir: string): void {
  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=6', '-f', 'lavfi', '-i', 'sine=1000:r=48000:d=6', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p', '-g', '50', '-c:a', 'aac', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_filename', join(dir, 'joint_%d.ts'), join(dir, 'joint.m3u8'),
  ]);
  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=12', '-f', 'lavfi', '-i', 'sine=1000:r=48000:d=12',
    '-map', '0:v', '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '50', '-sc_threshold', '0',
    '-b:v:0', '800k', '-s:v:1', '320x180', '-b:v:1', '250k', '-c:a', 'aac', '-b:a', '96k',
    '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', '-hls_flags', 'program_date_time',
    '-master_pl_name', 'master.m3u8', '-var_stream_map', 'v:0,agroup:aud v:1,agroup:aud a:0,agroup:aud,default:yes',
    '-hls_fmp4_init_filename', 'init_%v.mp4', '-hls_segment_filename', join(dir, 'seg_%v_%d.m4s'), join(dir, 'media_%v.m3u8'),
  ]);
}

/** The same picture with a keyframe every second instead of every two, so its keyframes fall where the other rung has none. */
/** The 360p rung again, as one file that the playlist cuts into segments by byte ranges. */
function makeSingleFile(dir: string): void {
  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=8', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '50', '-sc_threshold', '0',
    '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', '-hls_flags', 'single_file', join(dir, 'single.m3u8'),
  ]);
}

function makeMisaligned(dir: string): void {
  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=12', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '25', '-sc_threshold', '0', '-b:v', '600k',
    '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', '-hls_flags', 'program_date_time', '-hls_fmp4_init_filename', 'init_mis.mp4',
    '-hls_segment_filename', join(dir, 'mis_%d.m4s'), join(dir, 'mis.m3u8'),
  ]);
}

/**
 * Rewrites an fMP4 fragment so the last audio frame claims to last `ticks` instead of its real length, the packaging
 * fault that makes Chromium freeze. The media bytes stay as they were.
 */
export function cutLastFrame(bytes: Buffer, ticks: number): Buffer {
  const buffer = MP4BoxBuffer.fromArrayBuffer(new Uint8Array(bytes).buffer, 0);
  const file = createFile();
  file.appendBuffer(buffer);
  file.flush();
  const traf = file.moofs[0]!.trafs[0]!;
  const trun = traf.truns[0]!;
  trun.sample_duration = Array.from({ length: trun.sample_count }, (_, i) => (i === trun.sample_count - 1 ? ticks : traf.tfhd.default_sample_duration));
  trun.flags |= 0x100;
  trun.data_offset += 4 * trun.sample_count;
  for (const sidx of file.boxes.filter((b) => b.type === 'sidx')) (sidx as unknown as { references: { referenced_size: number }[] }).references[0]!.referenced_size += 4 * trun.sample_count;
  return Buffer.concat(file.boxes.map((box) => {
    if (box.type === 'mdat') return bytes.subarray(box.start ?? 0, (box.start ?? 0) + box.size);
    const stream = new DataStream(undefined, 0, Endianness.BIG_ENDIAN);
    box.write(stream);
    return Buffer.from(stream.buffer, 0, stream.byteLength);
  }));
}

/** Two rungs with different keyframes, an audio segment whose last frame is cut, and clock times shifted by half a second from sequence 3. */
const TIMING_MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="cut",DEFAULT=YES,URI="audio.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360,CODECS="avc1.42c01e,mp4a.40.2",AUDIO="aud"
video.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=700000,RESOLUTION=640x360,CODECS="avc1.42c01e,mp4a.40.2",AUDIO="aud"
/hls/mis.m3u8
`;
export const PDT_SHIFT_S = 0.5;

const page = (manifest: string) => `<!doctype html><title>fixture</title><video muted autoplay></video><script type="module">
import Player from '/player.js'; const p = new Player(); p.loadSource('${manifest}'); p.attachMedia(document.querySelector('video'));</script>`;

const script = (body: string) => `<!doctype html><title>fixture</title><video muted></video><script type="module">${body}</script>`;

/** Asks for the live playlist with a new token each time, as many sites do. */
const ROTATING = script(`await fetch('/hls/live/master.m3u8');
for (let i = 1; i <= 12; i++) { await fetch('/hls/live/media_0.m3u8?token=' + i); await new Promise((r) => setTimeout(r, 50)); }`);

/** Attaches ClearKey, the one DRM system every Chrome has, and answers its licence request with nonsense. */
const CLEARKEY = script(`const video = document.querySelector('video');
const access = await navigator.requestMediaKeySystemAccess('org.w3.clearkey', [{ initDataTypes: ['keyids'], videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }] }]);
const keys = await access.createMediaKeys(); await video.setMediaKeys(keys); const session = keys.createSession();
session.addEventListener('message', () => session.update(new TextEncoder().encode('not a licence')).catch(() => {}));
await session.generateRequest('keyids', new TextEncoder().encode('{"kids":["LwVHf8JLtPrv2GUXFW2v_A"]}'));
await fetch('/hls/master.m3u8');`);

/** Long enough to empty the two segments buffered before it, short of hls.js giving up on the request. */
export const STALL_DELAY_MS = 8000;

/** The type the /mse page declares for its SourceBuffer. */
export const MSE_TYPE = 'video/mp4; codecs="avc1.42c01e"';

/** Downloads a good segment, then appends it to Media Source Extensions without its init segment, which the browser refuses. */
const MSE = script(`await fetch('/hls/master.m3u8');
const video = document.querySelector('video'); const source = new MediaSource(); video.src = URL.createObjectURL(source);
await new Promise((resolve) => source.addEventListener('sourceopen', resolve, { once: true }));
const buffer = source.addSourceBuffer('${MSE_TYPE}');
buffer.appendBuffer(await (await fetch('/hls/seg_0_1.m4s')).arrayBuffer());`);

/**
 * Media Source Extensions edge cases: an append refused while another is in flight, two appends cut short by abort(),
 * then endOfStream('network') and a second endOfStream that throws because the stream already ended.
 */
const MSE_EDGES = script(`const video = document.querySelector('video'); const source = new MediaSource(); video.src = URL.createObjectURL(source);
await new Promise((resolve) => source.addEventListener('sourceopen', resolve, { once: true }));
const buffer = source.addSourceBuffer('${MSE_TYPE}');
const [init, media] = await Promise.all(['/hls/init_0.mp4', '/hls/seg_0_1.m4s'].map(async (url) => (await fetch(url)).arrayBuffer()));
const done = () => new Promise((resolve) => buffer.addEventListener('updateend', resolve, { once: true }));
buffer.appendBuffer(init);
try { buffer.appendBuffer(media); } catch {}
await done();
buffer.appendBuffer(media);
await done();
for (let i = 0; i < 2; i++) { buffer.appendBuffer(media); buffer.abort(); await new Promise((resolve) => setTimeout(resolve, 50)); }
source.endOfStream('network');
try { source.endOfStream('decode'); } catch {}`);

export type Site = { origin: string; seen: IncomingMessage[]; close: () => void };

/**
 * A small local site:
 *   /watch    plays /hls/master.m3u8 with a bundled hls.js (no global)
 *   /odd      plays a manifest with no extension and a plain-text type
 *   /live     plays the same stream as live, through a redirected manifest address
 *   /login    sets a session cookie;
 *   /feed      plays the stream beside a never-ending event feed, a licence page and a login sent in an unusual header
 *   /stall     plays the stream, but the third segment of every rung comes 8 s late, so the player stalls
 *   /ranges    plays one file cut into segments by byte ranges /private plays only with it
 *   /hls/     answers playlists only when the request comes from a page (Referer), except under /open/
 */
/** Moves PROGRAM-DATE-TIME on by half a second from the fourth segment, while the media keeps its own times. */
function shiftClock(playlist: string): string {
  let seen = 0;
  return playlist.replace(/#EXT-X-PROGRAM-DATE-TIME:(\S+)/g, (line, time: string) => (++seen < 4 ? line : `#EXT-X-PROGRAM-DATE-TIME:${new Date(Date.parse(time) + PDT_SHIFT_S * 1000).toISOString()}`));
}

export async function startSite(elsewhere = ''): Promise<Site> {
  const seen: IncomingMessage[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'bitdog-site-'));
  makeHls(dir);
  makeMisaligned(dir);
  makeSingleFile(dir);
  const handle = (request: IncomingMessage, response: ServerResponse) => {
    seen.push(request);
    const path = new URL(request.url ?? '/', 'http://site').pathname;
    const send = (type: string, body: string | Buffer, status = 200) => response.writeHead(status, { 'content-type': type }).end(body);
    if (path === '/watch') return send('text/html', page('/hls/master.m3u8'));
    if (path === '/odd') return send('text/html', page('/hls/play?id=7'));
    if (path === '/broken') return send('text/html', page('/hls/broken/master.m3u8'));
    if (path === '/hls/broken/seg_0_1.m4s') return send('text/plain', 'Not found', 404);
    if (path === '/hls/broken/seg_1_1.m4s') return send('video/mp4', Buffer.alloc(20_000, 7));
    if (path === '/rotating') return send('text/html', ROTATING);
    if (path === '/clearkey') return send('text/html', CLEARKEY);
    if (path === '/mse') return send('text/html', MSE);
    if (path === '/mse-edges') return send('text/html', MSE_EDGES);
    if (path === '/slow.m3u8') return undefined;
    if (path === '/feed') return send('text/html', `${page('/hls/master.m3u8')}<script>fetch('/events'); fetch('/static/third-party-licenses.txt'); fetch('/hls/master.m3u8', { headers: { 'x-axdrm-message': 'secret' } });</script>`);
    if (path === '/events') return response.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: hello\n\n');
    if (path === '/static/third-party-licenses.txt') return send('text/plain', 'Not found', 404);
    // A live playlist with a three-hour window: 5,400 segments of 2 s.
    if (path === '/open/dvr.m3u8') {
      const lines = Array.from({ length: 5400 }, (_, i) => `#EXTINF:2.000,\nseg_0_${i % 6}.m4s`);
      return send('application/vnd.apple.mpegurl', `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:100\n#EXT-X-MAP:URI="init_0.mp4"\n${lines.join('\n')}\n`);
    }
    if (path === '/ranges') return send('text/html', page('/hls/single.m3u8'));
    if (path === '/hls/single.m4s' && request.headers.range) {
      const [start = 0, end] = request.headers.range.replace('bytes=', '').split('-').map(Number);
      const file = readFileSync(join(dir, 'single.m4s'));
      const last = Math.min(end ?? file.length - 1, file.length - 1);
      return response.writeHead(206, { 'content-type': 'video/mp4', 'content-range': `bytes ${start}-${last}/${file.length}` }).end(file.subarray(start, last + 1));
    }
    // A player that puts its login in headers, and a master whose second rung lives on another site.
    if (path === '/leak') return send('text/html', script(`await fetch('/hls/leak', { headers: { 'access-token': 'secret', 'x-session-id': 'secret' } });`));
    if (path === '/hls/leak') return send('application/vnd.apple.mpegurl', '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2\nmedia_0.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1\n/hls/away.m3u8\n');
    if (path === '/hls/away.m3u8') return response.writeHead(302, { location: `${elsewhere}/open/media_1.m3u8` }).end();
    if (path === '/timing') return send('text/html', page('/hls/timing/master.m3u8'));
    if (path === '/hls/timing/master.m3u8') return send('application/vnd.apple.mpegurl', TIMING_MASTER);
    if (path === '/hls/timing/video.m3u8') return send('application/vnd.apple.mpegurl', shiftClock(readFileSync(join(dir, 'media_0.m3u8'), 'utf8')));
    if (path === '/hls/timing/audio.m3u8') return send('application/vnd.apple.mpegurl', readFileSync(join(dir, 'media_2.m3u8'), 'utf8'));
    if (path === '/hls/timing/seg_2_1.m4s') return send('video/mp4', cutLastFrame(readFileSync(join(dir, 'seg_2_1.m4s')), 240));
    if (path.startsWith('/hls/timing/')) return send('video/mp4', readFileSync(join(dir, basename(path))));
    if (path === '/live') return send('text/html', page('/hls/moved.m3u8'));
    if (path === '/hls/moved.m3u8') return response.writeHead(302, { location: '/hls/live/master.m3u8' }).end();
    if (path === '/private') return request.headers.cookie?.includes('user=1') ? send('text/html', page('/hls/master.m3u8')) : send('text/html', 'Log in first', 401);
    if (path === '/login') {
      response.setHeader('set-cookie', 'user=1; Path=/');
      return send('text/html', 'Logged in');
    }
    if (path === '/stall') return send('text/html', page('/hls/stall/master.m3u8'));
    if (/^\/hls\/stall\/seg_\d_2\.m4s$/.test(path)) return void setTimeout(() => send('video/mp4', readFileSync(join(dir, basename(path)))), STALL_DELAY_MS);
    // A player that adds its own viewer id to every address, as many sites do.
    if (path === '/viewer') return send('text/html', `<!doctype html><title>fixture</title><video muted autoplay></video><script type="module">
import Player from '/player.js'; const p = new Player({ xhrSetup: (xhr, url) => xhr.open('GET', url + (url.includes('?') ? '&' : '?') + 'viewer=7') }); p.loadSource('/hls/master.m3u8'); p.attachMedia(document.querySelector('video'));</script>`);
    if (path === '/player.js') return send('text/javascript', readFileSync(HLS_JS));
    const name = path === '/hls/play' ? 'master.m3u8' : basename(path);
    if (path.startsWith('/hls/') && !request.headers.referer) return send('text/plain', 'Forbidden', 403);
    if (path.startsWith('/hls/live/media')) {
      return send('application/vnd.apple.mpegurl', readFileSync(join(dir, name), 'utf8').replace(/#EXT-X-(ENDLIST|PLAYLIST-TYPE:VOD)\n/g, ''));
    }
    try {
      return send(path === '/hls/play' ? 'text/plain' : name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : name.endsWith('.ts') ? 'video/mp2t' : 'video/mp4', readFileSync(join(dir, name)));
    } catch {
      return send('text/plain', 'Not found', 404);
    }
  };
  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
