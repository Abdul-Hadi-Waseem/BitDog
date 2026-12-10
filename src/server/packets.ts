import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, chmodSync, constants, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { isIP } from 'node:net';
import { delimiter, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { CaptureInterface, Connection, ServerStats } from '../shared/capture.ts';
import { serverAddress } from '../shared/packets.ts';
import type { PacketCapture } from '../shared/session.ts';

const TSHARK = 'tshark';
/** Wireshark's own tool for joining capture files, installed beside tshark. */
const MERGECAP = 'mergecap';
/** Where the Wireshark app keeps it when it is not on PATH. */
const WIRESHARK_APP = '/Applications/Wireshark.app/Contents/MacOS';
const CAPTURE_DEVICES = '/dev';
/** Web traffic only. Packets are read as they pass and summed per server and per connection. */
const CAPTURE_FILTER = 'tcp port 443 or tcp port 80 or udp port 443';
/** The export leaves out plain HTTP: its request line and headers, which may carry tokens, sit in the first bytes. */
const EXPORT_FILTER = 'tcp port 443 or udp port 443';
const FIELDS = [
  'frame.time_epoch', 'frame.len', 'ip.src', 'ipv6.src', 'ip.dst', 'ipv6.dst', 'tcp.srcport', 'tcp.dstport', 'udp.srcport', 'udp.dstport', 'tcp.stream', 'udp.stream',
  'tcp.analysis.ack_rtt', 'tcp.analysis.initial_rtt', 'tcp.analysis.retransmission', 'tcp.analysis.fast_retransmission', 'tcp.analysis.lost_segment',
  'tcp.analysis.duplicate_ack', 'tcp.analysis.zero_window', 'tcp.flags.reset', 'tcp.flags.syn',
  'tls.handshake.extensions.supported_version', 'tls.handshake.version', 'tls.handshake.extensions_server_name', 'tls.handshake.extensions_alpn_str',
] as const;
export type Fields = Partial<Record<(typeof FIELDS)[number], string>>;
const WEB_PORTS = new Set(['443', '80']);
/** tshark prints boolean fields this way. */
const TRUE = 'True';
const TLS_VERSIONS: Readonly<Record<string, string>> = { '0x0304': 'TLS 1.3', '0x0303': 'TLS 1.2', '0x0302': 'TLS 1.1', '0x0301': 'TLS 1.0' };
export const PacketLimits = {
  /** Longest wait for tshark to start listening before the capture goes on without it. */
  startMs: 3000,
  /** Connections kept; the least recently active go first. */
  connections: 2000,
  /** Round-trip samples kept per server or connection; beyond it a random sample stands for all. */
  rttSamples: 10_000,
} as const;
/**
 * The export for Wireshark: the first 128 bytes of each packet hold every header, never enough media to play.
 * A ring of files, so a long capture keeps the newest packets in at most `files` × `fileKb`.
 */
export const PacketFile = { snaplen: 128, fileKb: 10_000, files: 10, prefix: 'packets-', pattern: /^packets-\d+_\d+_\d+\.pcapng$/, mode: 0o600 } as const;

/** What a running capture needs from the session it serves. */
export type PacketTarget = {
  readonly folder: string;
  readonly streamServers: ReadonlySet<string>;
  setServers(servers: ServerStats[]): void;
  setConnections(connections: Connection[]): void;
  setCaptureInterface(name: string): void;
  packetCaptureFailed(reason: string): void;
};

/** The interface the user chose; undefined follows the default route. Kept for the next capture. */
let chosen: string | undefined;
/** The capture now running, so another interface can be put in its place. */
let running: { restart(iface: string): void } | undefined;

/** Whether packet-level numbers can be measured on this Mac, and if not, why not. */
export function packetCapture(): PacketCapture & { tshark?: string } {
  const tshark = findTshark();
  if (!tshark) return { available: false, reason: 'tshark is not installed. Installing Wireshark adds it.' };
  const devices = readdirSync(CAPTURE_DEVICES).filter((name) => name.startsWith('bpf'));
  if (!devices.some((name) => canUse(join(CAPTURE_DEVICES, name), constants.R_OK))) {
    return { available: false, tshark, reason: 'This Mac does not let your account capture packets yet. Wireshark’s ChmodBPF package allows it; log out and back in after installing it.' };
  }
  return { available: true, tshark };
}

/** The interfaces tshark can capture on, and the one used: the user's choice, or the one with the default route. */
export async function captureInterfaces(): Promise<{ interfaces: CaptureInterface[]; selected?: string; reason?: string }> {
  const { tshark, reason } = packetCapture();
  if (!tshark) return { interfaces: [], reason };
  const { stdout } = await promisify(execFile)(tshark, ['-D']);
  return { interfaces: parseInterfaces(stdout), selected: chosen ?? (await defaultInterface()), reason };
}

/** Uses another interface from now on, restarting a running capture on it. False when there is no such interface. */
export async function chooseInterface(name: string): Promise<boolean> {
  if (!(await captureInterfaces()).interfaces.some((i) => i.name === name)) return false;
  chosen = name;
  running?.restart(name);
  return true;
}

/** `tshark -D` lines: `1. en0 (Wi-Fi)`. */
export function parseInterfaces(stdout: string): CaptureInterface[] {
  return stdout.split('\n').flatMap((line) => {
    const match = /^\d+\.\s+(\S+)(?:\s+\((.*)\))?$/.exec(line.trim());
    return match ? [{ name: match[1]!, description: match[2] }] : [];
  });
}

/** Only the stream's servers go into the export: a capture filter naming each one. Undefined before any is known. */
export function serverFilter(servers: Iterable<string>): string | undefined {
  const hosts = [...new Set([...servers].map((s) => s.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1')))].filter((h) => isIP(h));
  return hosts.length ? `(${hosts.map((h) => `host ${h}`).join(' or ')}) and (${EXPORT_FILTER})` : undefined;
}

/** tshark writing headers only, into a ring of files. */
export function writerArgs(iface: string, filter: string, file: string): string[] {
  return ['-i', iface, '-n', '-Q', '-s', String(PacketFile.snaplen), '-f', filter, '-w', file, '-b', `filesize:${PacketFile.fileKb}`, '-b', `files:${PacketFile.files}`];
}

/** The export's files in a session folder, oldest first: names hold the writer's start time, then the ring's number. */
export function packetFiles(folder: string): string[] {
  try {
    return readdirSync(folder).filter((name) => PacketFile.pattern.test(name)).toSorted().map((name) => join(folder, name));
  } catch {
    return [];
  }
}

/** Keeps the newest files of every writer to the ring's stated size, readable by this account only. */
export function prunePackets(folder: string): void {
  const files = packetFiles(folder);
  files.slice(0, -PacketFile.files).forEach((file) => rmSync(file, { force: true }));
  files.slice(-PacketFile.files).forEach((file) => { try { chmodSync(file, PacketFile.mode); } catch { /* tshark's own ring removed it */ } });
}

/** Wireshark's mergecap beside tshark, if it is there. */
export function findMergecap(tshark: string): string | undefined {
  const path = join(dirname(tshark), MERGECAP);
  return canUse(path, constants.X_OK) ? path : undefined;
}

/** Joins the export's files into one pcapng at `out`, in time order. Rejects with mergecap's last words when it fails. */
export async function mergePackets(mergecap: string, files: string[], out: string): Promise<void> {
  await promisify(execFile)(mergecap, ['-w', out, ...files]).catch((err: Error & { stderr?: string }) => {
    throw new Error(`mergecap failed: ${err.stderr?.trim().split('\n').at(-1) || err.message}`);
  });
}

/**
 * Captures web traffic and sums it per server and per connection: round-trip time measured from the server's
 * acknowledgements, the handshake round trip, retransmissions, losses and more. Alongside, a second tshark writes the
 * headers of the stream servers' packets for Wireshark. Returns a function that stops both.
 */
export async function capturePackets(tshark: string, target: PacketTarget): Promise<() => void> {
  const servers = new ServerTable();
  const connections = new ConnectionTable();
  let iface = chosen ?? (await defaultInterface());
  let reader: ChildProcess | undefined;
  let writer: { child: ChildProcess; filter: string } | undefined;
  let run = 0;
  const watch = (child: ChildProcess) => {
    let errors = '';
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { errors = (errors + chunk).slice(-2000); });
    child.on('exit', (code) => { if (code && code !== 143) target.packetCaptureFailed(`tshark stopped: ${errors.trim().split('\n').at(-1) ?? `exit code ${code}`}`); });
    return child;
  };
  const read = () => {
    const thisRun = ++run;
    target.setCaptureInterface(iface);
    // Not quiet (-Q): tshark's "Capturing on" line is how BitDog knows it is ready.
    reader = watch(spawn(tshark, ['-i', iface, '-l', '-n', '-f', CAPTURE_FILTER, '-T', 'fields', '-E', 'separator=\t', '-E', 'occurrence=f', ...FIELDS.flatMap((f) => ['-e', f])], { stdio: ['ignore', 'pipe', 'pipe'] }));
    createInterface({ input: reader.stdout! }).on('line', (line) => {
      const fields = parseFields(line);
      // A connection already open when capture began may be another app's, so its packets count nowhere.
      if (connections.add(fields, thisRun)) servers.add(fields);
    });
    const started = reader.stderr!;
    return new Promise<void>((resolve) => {
      started.on('data', (chunk: Buffer | string) => { if (String(chunk).includes('Capturing on')) resolve(); });
      reader!.once('exit', () => resolve());
      setTimeout(resolve, PacketLimits.startMs);
    });
  };
  // A capture filter is fixed once tshark starts, so a new server means a new writer; older files stay in the ring.
  const write = () => {
    const filter = serverFilter(target.streamServers);
    if (!filter || filter === writer?.filter) return;
    writer?.child.kill('SIGTERM');
    mkdirSync(target.folder, { recursive: true, mode: 0o700 });
    writer = { filter, child: watch(spawn(tshark, writerArgs(iface, filter, join(target.folder, `${PacketFile.prefix}${Date.now()}.pcapng`)), { stdio: ['ignore', 'ignore', 'pipe'] })) };
  };
  const flush = () => {
    if (servers.changed) target.setServers(servers.take());
    if (connections.changed) target.setConnections(connections.take(target.streamServers));
  };
  // tshark gives no hook when its ring starts a file, so the files are pruned and locked down every second instead.
  const timer = setInterval(() => { flush(); write(); prunePackets(target.folder); }, 1000);
  const current = {
    restart(next: string) {
      iface = next;
      reader?.kill('SIGTERM');
      writer?.child.kill('SIGTERM');
      writer = undefined;
      void read();
      write();
    },
  };
  await read();
  running = current;
  return () => {
    clearInterval(timer);
    reader?.kill('SIGTERM');
    writer?.child.kill('SIGTERM');
    if (running === current) running = undefined;
    flush();
    prunePackets(target.folder);
  };
}

/** Starts capturing when this Mac allows it; failures are reported, never thrown. Returns a function that stops it. */
export async function startPacketCapture(target: PacketTarget, enabled = true): Promise<() => void> {
  const capture = packetCapture();
  if (!enabled || !capture.tshark || !capture.available) return () => {};
  return capturePackets(capture.tshark, target).catch((err: Error) => {
    target.packetCaptureFailed(err.message);
    return () => {};
  });
}

/** One tab-separated line of tshark's fields, by name. */
export function parseFields(line: string): Fields {
  return Object.fromEntries(line.split('\t').map((value, i) => [FIELDS[i]!, value]));
}

/** Which side is the server, the one on a web port. Undefined for packets between two other ports. */
function endpoints(field: Fields) {
  const [ipSrc = '', ipDst = ''] = [field['ip.src'] || field['ipv6.src'], field['ip.dst'] || field['ipv6.dst']];
  const quic = Boolean(field['udp.srcport']);
  const [portSrc = '', portDst = ''] = quic ? [field['udp.srcport'], field['udp.dstport']] : [field['tcp.srcport'], field['tcp.dstport']];
  const fromServer = WEB_PORTS.has(portSrc);
  if (!fromServer && !WEB_PORTS.has(portDst)) return undefined;
  const [server, local] = fromServer ? [serverAddress(ipSrc, portSrc), serverAddress(ipDst, portDst)] : [serverAddress(ipDst, portDst), serverAddress(ipSrc, portSrc)];
  return { quic, fromServer, server, local };
}

const ms = (value?: string) => (value ? Number(value) * 1000 : undefined);
const retransmitted = (field: Fields) => Boolean(field['tcp.analysis.retransmission'] || field['tcp.analysis.fast_retransmission']);

/** Round trips, kept as a bounded random sample. */
class Rtt {
  samples: number[] = [];
  count = 0;

  add(value: number): void {
    this.count++;
    if (this.samples.length < PacketLimits.rttSamples) this.samples.push(value);
    else {
      const i = Math.floor(Math.random() * this.count);
      if (i < PacketLimits.rttSamples) this.samples[i] = value;
    }
  }

  stats() {
    const sorted = this.samples.toSorted((a, b) => a - b);
    const at = (q: number) => (sorted.length ? Number(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!.toFixed(1)) : undefined);
    return { rttMin: at(0), rttMedian: at(0.5), rttMax: at(1), rttSamples: this.count };
  }
}

/** Running totals per server, from tshark's fields. */
export class ServerTable {
  readonly #servers = new Map<string, { quic: boolean; rtt: Rtt; handshake?: number; retransmits: number; lost: number }>();
  changed = false;

  add(field: Fields): void {
    const ends = endpoints(field);
    if (!ends) return;
    const { quic, fromServer } = ends;
    const server = this.#servers.get(ends.server) ?? { quic, rtt: new Rtt(), retransmits: 0, lost: 0 };
    this.#servers.set(ends.server, server);
    // An acknowledgement from the server closes a round trip that began with a packet from this Mac.
    const rtt = ms(field['tcp.analysis.ack_rtt']);
    if (fromServer && rtt !== undefined) server.rtt.add(rtt);
    server.handshake ??= ms(field['tcp.analysis.initial_rtt']);
    // Packets the server sent are the ones whose problems the viewer feels.
    if (fromServer && retransmitted(field)) server.retransmits++;
    if (fromServer && field['tcp.analysis.lost_segment']) server.lost++;
    this.changed = true;
  }

  take(): ServerStats[] {
    this.changed = false;
    return [...this.#servers].map(([server, s]) => ({ server, quic: s.quic, ...s.rtt.stats(), handshakeRtt: s.handshake && Number(s.handshake.toFixed(1)), retransmits: s.retransmits, lost: s.lost }));
  }
}

/** Running totals per TCP connection or QUIC flow, from tshark's fields. Bounded: the least recently active go first. */
export class ConnectionTable {
  readonly #connections = new Map<string, Omit<Connection, 'rttMin' | 'rttMedian' | 'rttMax' | 'rttSamples'> & { rtt: Rtt; opened: boolean }>();
  changed = false;

  /**
   * `run` tells tshark runs apart: each numbers its streams from 0. True when the packet belongs to a connection
   * seen opening (or a QUIC flow): one already open when capture began was not opened by BitDog's browser.
   */
  add(field: Fields, run = 0): boolean {
    const ends = endpoints(field);
    if (!ends) return false;
    const { quic, fromServer } = ends;
    const id = `${run}/${quic ? `udp${field['udp.stream']}` : `tcp${field['tcp.stream']}`}`;
    const at = Number(field['frame.time_epoch']) * 1000;
    const c = this.#connections.get(id) ?? {
      id, local: ends.local, remote: ends.server, quic, start: at, end: at, sent: 0, received: 0, packets: 0, rtt: new Rtt(),
      retransmits: 0, lost: 0, duplicateAcks: 0, zeroWindows: 0, resets: 0, opened: quic,
    };
    // This Mac's SYN opens a TCP connection.
    if (!fromServer && field['tcp.flags.syn'] === TRUE) c.opened = true;
    // Moved to the end, so the first one is always the least recently active.
    this.#connections.delete(id);
    this.#connections.set(id, c);
    if (this.#connections.size > PacketLimits.connections) this.#connections.delete(this.#connections.keys().next().value!);
    c.end = at;
    c.packets++;
    const size = Number(field['frame.len']) || 0;
    if (fromServer) c.received += size;
    else c.sent += size;
    const rtt = ms(field['tcp.analysis.ack_rtt']);
    if (fromServer && rtt !== undefined) c.rtt.add(rtt);
    const handshake = ms(field['tcp.analysis.initial_rtt']);
    c.handshakeRtt ??= handshake && Number(handshake.toFixed(1));
    if (retransmitted(field)) c.retransmits++;
    if (field['tcp.analysis.lost_segment']) c.lost++;
    if (field['tcp.analysis.duplicate_ack']) c.duplicateAcks++;
    if (field['tcp.analysis.zero_window']) c.zeroWindows++;
    if (field['tcp.flags.reset'] === TRUE) c.resets++;
    if (!fromServer) c.sni ??= field['tls.handshake.extensions_server_name'] || undefined;
    const alpn = field['tls.handshake.extensions_alpn_str'] || undefined;
    // The server's answer wins over this Mac's offer; TLS 1.3 encrypts it, so often only the offer is seen.
    c.alpn = fromServer ? (alpn ?? c.alpn) : (c.alpn ?? alpn);
    const version = fromServer && (field['tls.handshake.extensions.supported_version'] || field['tls.handshake.version']);
    if (version) c.tls = TLS_VERSIONS[version] ?? version;
    this.changed = true;
    return c.opened;
  }

  /** `servers` keeps only connections to them. Oldest first. */
  take(servers?: ReadonlySet<string>): Connection[] {
    this.changed = false;
    return [...this.#connections.values()].filter((c) => c.opened && (!servers || servers.has(c.remote))).map(({ rtt, opened: _opened, ...c }) => ({ ...c, ...rtt.stats() })).toSorted((a, b) => a.start - b.start);
  }
}

async function defaultInterface(): Promise<string> {
  const { stdout } = await promisify(execFile)('route', ['-n', 'get', 'default']);
  return /interface:\s*(\S+)/.exec(stdout)?.[1] ?? 'en0';
}

function findTshark(): string | undefined {
  return [...(process.env.PATH ?? '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin', WIRESHARK_APP].map((dir) => join(dir, TSHARK)).find((path) => canUse(path, constants.X_OK));
}

function canUse(path: string, mode: number): boolean {
  try {
    accessSync(path, mode);
    return true;
  } catch {
    return false;
  }
}
