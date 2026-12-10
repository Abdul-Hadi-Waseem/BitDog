import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, readdirSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { ServerStats } from '../shared/capture.ts';
import type { PacketCapture } from '../shared/session.ts';

const TSHARK = 'tshark';
/** Where the Wireshark app keeps it when it is not on PATH. */
const WIRESHARK_APP = '/Applications/Wireshark.app/Contents/MacOS';
const CAPTURE_DEVICES = '/dev';
/** Web traffic only. Packets are read as they pass and summed per server; nothing is written to disk. */
const CAPTURE_FILTER = 'tcp port 443 or tcp port 80 or udp port 443';
/** Only the packets that carry a measurement. */
const DISPLAY_FILTER = 'tcp.analysis.ack_rtt or tcp.analysis.initial_rtt or tcp.analysis.retransmission or tcp.analysis.fast_retransmission or tcp.analysis.lost_segment or quic';
const FIELDS = [
  'ip.src', 'ipv6.src', 'ip.dst', 'ipv6.dst', 'tcp.srcport', 'tcp.dstport', 'udp.srcport', 'udp.dstport',
  'tcp.analysis.ack_rtt', 'tcp.analysis.initial_rtt', 'tcp.analysis.retransmission', 'tcp.analysis.fast_retransmission', 'tcp.analysis.lost_segment',
] as const;
const WEB_PORTS = new Set(['443', '80']);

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

/**
 * Captures web traffic on the interface that carries the default route and sums it per server: round-trip time
 * measured from the server's acknowledgements, the handshake round-trip time, and retransmissions and lost segments.
 * Returns a function that stops the capture.
 */
export async function capturePackets(tshark: string, onServers: (servers: ServerStats[]) => void, onFailed: (reason: string) => void): Promise<() => void> {
  const iface = await defaultInterface();
  const child: ChildProcess = spawn(tshark, ['-i', iface, '-l', '-n', '-Q', '-f', CAPTURE_FILTER, '-Y', DISPLAY_FILTER, '-T', 'fields', '-E', 'separator=\t', '-E', 'occurrence=f', ...FIELDS.flatMap((f) => ['-e', f])], { stdio: ['ignore', 'pipe', 'pipe'] });
  const servers = new ServerTable();
  let errors = '';
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { errors = (errors + chunk).slice(-2000); });
  createInterface({ input: child.stdout! }).on('line', (line) => servers.add(line));
  child.on('exit', (code) => { if (code && code !== 143) onFailed(`tshark stopped: ${errors.trim().split('\n').at(-1) ?? `exit code ${code}`}`); });
  const timer = setInterval(() => servers.changed && onServers(servers.take()), 1000);
  return () => {
    clearInterval(timer);
    child.kill('SIGTERM');
    onServers(servers.take());
  };
}

/** Starts capturing when this Mac allows it; failures are reported, never thrown. Returns a function that stops it. */
export async function startPacketCapture(target: { setServers(servers: ServerStats[]): void; packetCaptureFailed(reason: string): void }, enabled = true): Promise<() => void> {
  const capture = packetCapture();
  if (!enabled || !capture.tshark || !capture.available) return () => {};
  return capturePackets(capture.tshark, (servers) => target.setServers(servers), (reason) => target.packetCaptureFailed(reason)).catch((err: Error) => {
    target.packetCaptureFailed(err.message);
    return () => {};
  });
}

/** Running totals per server, from tshark's tab-separated lines. */
export class ServerTable {
  readonly #servers = new Map<string, { quic: boolean; rtt: number[]; handshake?: number; retransmits: number; lost: number }>();
  changed = false;

  add(line: string): void {
    const field = Object.fromEntries(line.split('\t').map((value, i) => [FIELDS[i]!, value]));
    const [ipSrc = '', ipDst = ''] = [field['ip.src'] || field['ipv6.src'], field['ip.dst'] || field['ipv6.dst']];
    const quic = Boolean(field['udp.srcport']);
    const [portSrc = '', portDst = ''] = quic ? [field['udp.srcport'], field['udp.dstport']] : [field['tcp.srcport'], field['tcp.dstport']];
    // The server is the side on a web port; packets it sent are the ones whose problems the viewer feels.
    const fromServer = WEB_PORTS.has(portSrc ?? '');
    const key = fromServer ? address(ipSrc, portSrc) : address(ipDst, portDst);
    if (!WEB_PORTS.has(fromServer ? portSrc : portDst)) return;
    const server = this.#servers.get(key) ?? { quic, rtt: [], retransmits: 0, lost: 0 };
    this.#servers.set(key, server);
    const ms = (value?: string) => (value ? Number(value) * 1000 : undefined);
    // An acknowledgement from the server closes a round trip that began with a packet from this Mac.
    const rtt = ms(field['tcp.analysis.ack_rtt']);
    if (fromServer && rtt !== undefined) server.rtt.push(rtt);
    server.handshake ??= ms(field['tcp.analysis.initial_rtt']);
    if (fromServer && (field['tcp.analysis.retransmission'] || field['tcp.analysis.fast_retransmission'])) server.retransmits++;
    if (fromServer && field['tcp.analysis.lost_segment']) server.lost++;
    this.changed = true;
  }

  take(): ServerStats[] {
    this.changed = false;
    return [...this.#servers].map(([server, s]) => {
      const sorted = s.rtt.toSorted((a, b) => a - b);
      const at = (q: number) => (sorted.length ? Number(sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!.toFixed(1)) : undefined);
      return { server, quic: s.quic, rttMin: at(0), rttMedian: at(0.5), rttMax: at(1), rttSamples: sorted.length, handshakeRtt: s.handshake && Number(s.handshake.toFixed(1)), retransmits: s.retransmits, lost: s.lost };
    });
  }
}

/** The same form as Chrome's server address: `1.2.3.4:443`, or `[::1]:443` for IPv6. */
function address(ip: string, port: string): string {
  return ip.includes(':') ? `[${ip}]:${port}` : `${ip}:${port}`;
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
