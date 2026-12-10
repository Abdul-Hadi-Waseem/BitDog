import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import fastify from 'fastify';
import { directFetcher } from '../src/server/fetch.ts';
import { ConnectionTable, mergePackets, parseInterfaces, PacketFile, prunePackets, serverFilter, ServerTable, writerArgs, type Fields } from '../src/server/packets.ts';
import { packetRoutes } from '../src/server/routes/packets.ts';
import type { StreamRequest } from '../src/shared/capture.ts';
import { linkRequests, PacketsApi, serverAddress } from '../src/shared/packets.ts';
import type { Session } from '../src/shared/session.ts';

/** A packet as tshark's fields: addresses, ports, then whatever else is given. */
const packet = (src: string, dst: string, sport: string, dport: string, rest: Fields = {}, quic = false): Fields => ({
  [src.includes(':') ? 'ipv6.src' : 'ip.src']: src, [dst.includes(':') ? 'ipv6.dst' : 'ip.dst']: dst,
  ...(quic ? { 'udp.srcport': sport, 'udp.dstport': dport, 'udp.stream': '0' } : { 'tcp.srcport': sport, 'tcp.dstport': dport, 'tcp.stream': '0' }), ...rest,
});
const SERVER = '203.0.113.5';
const MAC = '192.168.1.2';

test('sums round trips, retransmits and losses per server, from the server side', () => {
  const table = new ServerTable();
  table.add(packet(SERVER, MAC, '443', '51000', { 'tcp.analysis.ack_rtt': '0.020', 'tcp.analysis.initial_rtt': '0.031' }));
  table.add(packet(SERVER, MAC, '443', '51000', { 'tcp.analysis.ack_rtt': '0.040' }));
  table.add(packet(SERVER, MAC, '443', '51001', { 'tcp.analysis.retransmission': '1' }));
  table.add(packet(SERVER, MAC, '443', '51001', { 'tcp.analysis.lost_segment': '1' }));
  // This Mac acknowledging the server's data measures this Mac, not the path: it is left out.
  table.add(packet(MAC, SERVER, '51000', '443', { 'tcp.analysis.ack_rtt': '0.0001' }));
  table.add(packet('2001:db8::1', '2001:db8::2', '443', '52000', {}, true));
  assert.deepEqual(table.take(), [
    { server: '203.0.113.5:443', quic: false, rttMin: 20, rttMedian: 40, rttMax: 40, rttSamples: 2, handshakeRtt: 31, retransmits: 1, lost: 1 },
    { server: '[2001:db8::1]:443', quic: true, rttMin: undefined, rttMedian: undefined, rttMax: undefined, rttSamples: 0, handshakeRtt: undefined, retransmits: 0, lost: 0 },
  ]);
});

test('sums each connection BitDog saw opening: both directions, TLS, SNI, ALPN and packet evidence', () => {
  const table = new ConnectionTable();
  const at = (s: number, rest: Fields = {}) => ({ 'frame.time_epoch': String(1000 + s), 'frame.len': '100', ...rest });
  table.add(packet(MAC, SERVER, '51000', '443', at(0, { 'tcp.flags.syn': 'True', 'tls.handshake.version': '0x0303', 'tls.handshake.extensions_server_name': 'media.example', 'tls.handshake.extensions_alpn_str': 'h2' })));
  table.add(packet(SERVER, MAC, '443', '51000', at(0.03, { 'tls.handshake.extensions.supported_version': '0x0304', 'tls.handshake.version': '0x0303', 'tcp.analysis.initial_rtt': '0.03' })));
  table.add(packet(SERVER, MAC, '443', '51000', at(1, { 'tcp.analysis.ack_rtt': '0.025', 'tcp.analysis.retransmission': '1', 'tcp.analysis.duplicate_ack': '1' })));
  table.add(packet(MAC, SERVER, '51000', '443', at(2, { 'tcp.analysis.zero_window': '1', 'tcp.flags.reset': 'True' })));
  table.add(packet(MAC, SERVER, '51000', '443', at(2, { 'tcp.flags.reset': 'False' })));
  // Another server, and a second tshark run numbering its streams from 0 again.
  table.add(packet(MAC, '198.51.100.9', '51002', '443', at(3, { 'tcp.stream': '7' })));
  table.add(packet(MAC, SERVER, '51003', '443', at(4, { 'tcp.flags.syn': 'True' })), 1);
  // Already open when capture began, never seen opening: maybe another app's, so left out.
  assert.equal(table.add(packet(SERVER, MAC, '443', '51004', at(5, { 'tcp.stream': '9' }))), false);
  const [first, ...rest] = table.take(new Set([`${SERVER}:443`]));
  assert.deepEqual(first, {
    id: '0/tcp0', local: '192.168.1.2:51000', remote: '203.0.113.5:443', quic: false, start: 1_000_000, end: 1_002_000, sent: 300, received: 200, packets: 5,
    retransmits: 1, lost: 0, duplicateAcks: 1, zeroWindows: 1, resets: 1, handshakeRtt: 30, sni: 'media.example', alpn: 'h2', tls: 'TLS 1.3',
    rttMin: 25, rttMedian: 25, rttMax: 25, rttSamples: 1,
  });
  assert.deepEqual(rest.map((c) => c.id), ['1/tcp0']);
});

test('links requests to connections by server and time, and marks overlaps as ambiguous', () => {
  const conn = (id: string, start: number, end: number, quic = false) => ({ id, local: '', remote: `${SERVER}:443`, quic, start, end, sent: 0, received: 0, packets: 0, rttSamples: 0, retransmits: 0, lost: 0, duplicateAcks: 0, zeroWindows: 0, resets: 0 });
  const request = (no: number, at: number, protocol = 'h2') => ({ no, at, server: `${SERVER}:443`, protocol, timing: { total: 100 } }) as StreamRequest;
  const links = linkRequests([conn('a', 1000, 5000), conn('b', 4000, 9000), conn('q', 0, 9000, true)], [request(1, 1000), request(2, 3500), request(3, 7000), request(4, 2000, 'h3')], 1000);
  assert.deepEqual(Object.fromEntries(links), {
    a: [{ no: 1, ambiguous: false }, { no: 2, ambiguous: true }],
    b: [{ no: 2, ambiguous: true }, { no: 3, ambiguous: false }],
    q: [{ no: 4, ambiguous: false }],
  });
});

test('the export holds only the stream servers, headers only, and never plain HTTP', () => {
  assert.equal(serverFilter([]), undefined);
  assert.equal(serverFilter(['203.0.113.5:443', '203.0.113.5:80', '[2001:db8::1]:443', 'not-an-ip:443 or host x']),
    '(host 203.0.113.5 or host 2001:db8::1) and (tcp port 443 or udp port 443)');
  const args = writerArgs('en0', 'host 203.0.113.5', '/tmp/x.pcapng');
  assert.equal(args[args.indexOf('-s') + 1], '128');
  assert.equal(PacketFile.snaplen, 128);
  assert.deepEqual(args.slice(args.indexOf('-b')), ['-b', `filesize:${PacketFile.fileKb}`, '-b', `files:${PacketFile.files}`]);
});

test('reads tshark’s interface list', () => {
  assert.deepEqual(parseInterfaces('1. en0 (Wi-Fi)\n2. utun0 (Tunnel (System Services, VPN))\n3. gif0\nnoise\n'), [
    { name: 'en0', description: 'Wi-Fi' }, { name: 'utun0', description: 'Tunnel (System Services, VPN)' }, { name: 'gif0', description: undefined },
  ]);
});

test('the packet download only serves a known session', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bitdog-packets-'));
  const saved = join(dataDir, 'sessions', 'saved-1');
  mkdirSync(saved, { recursive: true });
  writeFileSync(join(saved, 'session.json'), JSON.stringify({ input: { url: 'http://127.0.0.1/' }, startedAt: '', status: 'ended', documents: [], incidents: [] }));
  const app = fastify();
  await app.register(packetRoutes, { dataDir, session: () => ({ id: 'live-1' }) as Session });
  const get = async (file: string) => (await app.inject(`${PacketsApi.exportFile}/${file}`)).json<{ message: string }>().message;
  assert.equal(await get('..%2F..%2Fsecret.pcapng'), 'No such session');
  assert.equal(await get('unknown.pcapng'), 'No such session');
  assert.equal(await get('saved-1'), 'No such session');
  assert.match(await get('saved-1.pcapng'), /No packets were saved/);
  assert.match(await get('live-1.pcapng'), /No packets were saved/);
  await app.close();
});

test('one form for server addresses, bracketed or not, from Chrome, WebKit, Node and tshark', () => {
  assert.equal(serverAddress('2001:db8::1', 443), '[2001:db8::1]:443');
  assert.equal(serverAddress('[2001:db8::1]', '443'), '[2001:db8::1]:443');
  assert.equal(serverAddress('::ffff:203.0.113.5', 443), '203.0.113.5:443');
  assert.equal(serverAddress('203.0.113.5', 80), '203.0.113.5:80');
  const table = new ServerTable();
  table.add(packet('2001:db8::1', MAC, '443', '51000'));
  assert.equal(table.take()[0]?.server, serverAddress('[2001:db8::1]', 443));
});

test('the ring is pruned across every writer to its stated size, and its files are this account\'s only', () => {
  const folder = mkdtempSync(join(tmpdir(), 'bitdog-ring-'));
  const names = Array.from({ length: PacketFile.files + 3 }, (_, i) => `${PacketFile.prefix}${1000 + (i % 2)}_${String(i).padStart(5, '0')}_20260101000000.pcapng`);
  names.forEach((name) => { writeFileSync(join(folder, name), ''); chmodSync(join(folder, name), 0o644); });
  prunePackets(folder);
  const left = readdirSync(folder);
  assert.equal(left.length, PacketFile.files);
  assert.ok(left.every((name) => (statSync(join(folder, name)).mode & 0o777) === PacketFile.mode));
});

test('a failing mergecap rejects with its own message instead of an empty download', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'bitdog-merge-'));
  const fake = join(folder, 'mergecap');
  writeFileSync(fake, '#!/bin/sh\necho "mergecap: The file x appears to be damaged" >&2\nexit 2\n', { mode: 0o755 });
  await assert.rejects(mergePackets(fake, ['x'], join(folder, 'out.pcapng')), /mergecap failed: mergecap: The file x appears to be damaged/);
  await assert.rejects(mergePackets(join(folder, 'missing'), ['x'], join(folder, 'out.pcapng')), /mergecap failed: .*ENOENT/);
});

test('BitDog\'s own direct fetches record the server address, so packets can be matched to them', async () => {
  const server = createServer((_, res) => res.end('#EXTM3U\n')).listen(0, '127.0.0.1');
  await new Promise((done) => server.once('listening', done));
  const { port } = server.address() as { port: number };
  const fetched = await directFetcher(new AbortController().signal)(`http://localhost:${port}/a.m3u8`).finally(() => server.close());
  assert.match(fetched.server ?? '', new RegExp(`^(127\\.0\\.0\\.1|\\[::1\\]):${port}$`));
});
