import { lookup } from 'node:dns/promises';
import type { BrowserContext } from 'playwright-core';
import { serverAddress } from '../shared/packets.ts';
import { Limits, Timing } from './config.ts';

/**
 * What came back, and how long it took in milliseconds. `url` is the address that answered. `server`: its address, so
 * packets can be matched; for a direct fetch it is what DNS resolved the host to, not read from the socket.
 */
export type Fetched = { url: string; bytes: Uint8Array; status: number; headers: Record<string, string>; firstByte: number; total: number; server?: string };
/** Reads a playlist or a segment, or only the first `firstBytes` of a file. */
export type FetchBytes = (url: string, firstBytes?: number) => Promise<Fetched>;

/** Set by the browser or tied to one request, so never copied onto BitDog's own requests. Cookies come from the profile. */
const NOT_COPIED = /^(:.*|host|cookie|connection|content-length|range|if-.*|accept-encoding)$/i;
/** All another site may see. Sites put logins in headers of any name, so nothing else leaves the origin it was sent to. */
const SAFE_ELSEWHERE = /^(user-agent|accept|accept-language|referer|origin)$/i;

const range = (firstBytes?: number): Record<string, string> => (firstBytes ? { range: `bytes=0-${firstBytes - 1}` } : {});

/** For a manifest address given directly: no browser, so only the headers the user typed, such as a Referer. */
export function directFetcher(signal: AbortSignal, headers: Record<string, string> = {}): FetchBytes {
  // Node's fetch does not tell which address answered, so each host is resolved once, the way the fetch resolves it.
  const resolved = new Map<string, Promise<string | undefined>>();
  const serverOf = (url: string) => {
    const { hostname, port, protocol } = new URL(url);
    const serverPort = port || (protocol === 'https:' ? '443' : '80');
    const key = `${hostname} ${serverPort}`;
    if (!resolved.has(key)) resolved.set(key, lookup(hostname.replace(/^\[(.*)\]$/, '$1')).then(({ address }) => serverAddress(address, serverPort), () => undefined));
    return resolved.get(key)!;
  };
  return async (url, firstBytes) => {
    const started = performance.now();
    const response = await fetch(url, { headers: { ...headers, ...range(firstBytes) }, signal: AbortSignal.any([signal, AbortSignal.timeout(Timing.fetchMs)]) }).catch((err: Error) => {
      throw new Error(err.name === 'TimeoutError' ? 'The server did not answer in time' : ((err.cause as Error | undefined)?.message ?? err.message));
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    checkLength(response.headers.get('content-length'));
    const firstByte = performance.now() - started;
    const bytes = checkSize(new Uint8Array(await response.arrayBuffer()));
    return { url: response.url, bytes, status: response.status, headers: Object.fromEntries(response.headers), firstByte, total: performance.now() - started, server: await serverOf(response.url) };
  };
}

/** The page's cookies plus the headers its player sent, so a CDN that checks where a request comes from still answers. */
export function playerFetcher(context: BrowserContext, playerUrl: string, playerHeaders: Record<string, string>): FetchBytes {
  const home = new URL(playerUrl).origin;
  const headersFor = (url: string) =>
    Object.fromEntries(Object.entries(playerHeaders).filter(([name]) => !NOT_COPIED.test(name) && (new URL(url).origin === home || SAFE_ELSEWHERE.test(name))));
  return async (firstUrl, firstBytes) => {
    let url = firstUrl;
    const started = performance.now();
    // Redirects are followed here so that the headers are chosen again for each site on the way.
    for (let hop = 0; hop <= Limits.redirects; hop++) {
      const response = await context.request.get(url, { headers: { ...headersFor(url), ...range(firstBytes) }, timeout: Timing.fetchMs, maxRedirects: 0 })
        .catch((err: Error) => { throw new Error(err.message.split('\n')[0]); });
      try {
        const location = response.headers().location;
        if (response.status() >= 300 && response.status() < 400 && location) {
          url = new URL(location, url).href;
          continue;
        }
        if (!response.ok()) throw new Error(`HTTP ${response.status()}`);
        checkLength(response.headers()['content-length']);
        const firstByte = performance.now() - started;
        const bytes = checkSize(await response.body());
        const address = await response.serverAddr();
        return { url, bytes, status: response.status(), headers: response.headers(), firstByte, total: performance.now() - started, server: address ? serverAddress(address.ipAddress, address.port) : undefined };
      } finally {
        await response.dispose();
      }
    }
    throw new Error('Too many redirects');
  };
}

/** Refuses before reading when the server says how much is coming. */
function checkLength(stated: string | null | undefined): void {
  if (Number(stated ?? 0) > Limits.responseBytes) throw new Error('The answer was too large');
}

function checkSize(bytes: Uint8Array): Uint8Array {
  if (bytes.length > Limits.responseBytes) throw new Error('The answer was too large');
  return bytes;
}
