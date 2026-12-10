import type { Connection, StreamRequest } from './capture.ts';

/** The engine's packet capture routes. `exportFile` takes the session id and `.pcapng`. */
export const PacketsApi = { interfaces: '/api/packets/interfaces', exportFile: '/api/packets' } as const;
export const PCAP_EXTENSION = '.pcapng';
/** Chrome's request times and the packets' times come from the same clock, a little apart. */
const LINK_SLACK_MS = 250;

/**
 * One form for a server address everywhere it is compared: `1.2.3.4:443`, or `[2001:db8::1]:443` for IPv6. Playwright
 * passes on Chrome's address as Chrome gives it and brackets WebKit's IPv6 itself; Node's sockets never bracket.
 */
export function serverAddress(ip: string, port: number | string): string {
  // An IPv4 address written the IPv6 way (::ffff:1.2.3.4) is the same server.
  const bare = ip.replace(/^\[(.*)\]$/, '$1').replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, '$1');
  return bare.includes(':') ? `[${bare}]:${port}` : `${bare}:${port}`;
}

/** A request a connection may have carried. `ambiguous`: another connection to the same server was open then too. */
export type LinkedRequest = { no: number; ambiguous: boolean };

/**
 * The requests each connection carried. Chrome gives a request's server address and protocol but not the local port,
 * so a request is matched to the connections to its server, of its protocol, that were open while it ran.
 */
export function linkRequests(connections: Connection[], requests: StreamRequest[], startedAt: number): Map<string, LinkedRequest[]> {
  const links = new Map<string, LinkedRequest[]>(connections.map((c) => [c.id, []]));
  const byServer = Map.groupBy(connections, (c) => c.remote);
  for (const r of requests) {
    if (!r.server) continue;
    const from = startedAt + r.at - LINK_SLACK_MS;
    const to = startedAt + r.at + (r.timing.total ?? 0) + LINK_SLACK_MS;
    const quic = r.protocol ? /^h3|quic/i.test(r.protocol) : undefined;
    const fits = (byServer.get(r.server) ?? []).filter((c) => (quic === undefined || c.quic === quic) && c.start <= to && c.end >= from);
    fits.forEach((c) => links.get(c.id)!.push({ no: r.no, ambiguous: fits.length > 1 }));
  }
  return links;
}
