import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Reader, type AsnResponse } from 'maxmind';
import { CacheResult } from '../shared/constants.ts';
import type { CdnInfo } from '../shared/capture.ts';
import { CDN_NETWORKS } from './config.ts';

type Headers = Record<string, string>;
type Cdn = { name: string; is: (h: Headers) => boolean; location?: readonly [header: string, pattern: RegExp] };

/** Header fingerprints: only a fallback when the server's network is not a known CDN's. */
const CDNS: readonly Cdn[] = [
  { name: 'Cloudflare', is: (h) => 'cf-ray' in h, location: ['cf-ray', /-([A-Z]{3})$/] },
  { name: 'CloudFront', is: (h) => 'x-amz-cf-id' in h || /cloudfront/i.test(h.via ?? ''), location: ['x-amz-cf-pop', /^([A-Z]{3})/] },
  { name: 'Fastly', is: (h) => (h['x-served-by'] ?? '').startsWith('cache-'), location: ['x-served-by', /-([A-Z]{3})$/] },
];
const CACHE_HEADERS = ['cf-cache-status', 'x-cache', 'x-cache-lookup', 'x-cache-status', 'cdn-cache', 'eo-cache-status'] as const;

/** An offline IP-to-ASN database (public domain), read on first use. */
let asns: Reader<AsnResponse> | undefined;
function networkOf(server: string | undefined): AsnResponse | undefined {
  const ip = server?.replace(/^\[(.*)\]:\d+$/, '$1').replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1');
  if (!ip) return undefined;
  asns ??= new Reader<AsnResponse>(readFileSync(createRequire(import.meta.url).resolve('@ip-location-db/iptoasn-asn-mmdb/iptoasn-asn.mmdb')));
  try {
    return asns.get(ip) ?? undefined;
  } catch {
    return undefined;
  }
}

/** `server` is the address that answered, as ip:port: its network names the CDN; headers only when it is not a known one. */
export function readCdn(headers: Headers, server?: string): CdnInfo {
  const network = networkOf(server);
  const asn = network?.autonomous_system_number;
  const cdn = CDNS.find(({ is }) => is(headers));
  const [from, pattern] = cdn?.location ?? [];
  const location = from && pattern?.exec(headers[from] ?? '')?.[1];
  const cacheFrom = CACHE_HEADERS.find((name) => /hit|miss|expired|bypass|dynamic|revalidated|updating|stale/i.test(headers[name] ?? ''));
  return {
    name: (asn && CDN_NETWORKS[asn]) || cdn?.name, nameFrom: asn && CDN_NETWORKS[asn] ? `AS${asn}` : cdn && 'headers',
    asn, network: network?.autonomous_system_organization, location, locationFrom: location && from, cacheFrom,
    // Several caches in a row each add their word; the last one is nearest to the viewer.
    cache: !cacheFrom ? CacheResult.Unknown : /hit|revalidated|updating|stale/i.test(headers[cacheFrom]!.split(',').at(-1)!) ? CacheResult.Hit : CacheResult.Miss,
  };
}
