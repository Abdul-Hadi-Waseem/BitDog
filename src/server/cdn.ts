import { CacheResult } from '../shared/constants.ts';
import type { CdnInfo } from '../shared/capture.ts';

type Headers = Record<string, string>;
type Cdn = { name: string; is: (h: Headers) => boolean; location: readonly [header: string, pattern: RegExp] };

/** Offline on purpose: only what the response itself says. */
const CDNS: readonly Cdn[] = [
  { name: 'Cloudflare', is: (h) => 'cf-ray' in h, location: ['cf-ray', /-([A-Z]{3})$/] },
  { name: 'CloudFront', is: (h) => 'x-amz-cf-id' in h || /cloudfront/i.test(h.via ?? ''), location: ['x-amz-cf-pop', /^([A-Z]{3})/] },
  { name: 'Fastly', is: (h) => (h['x-served-by'] ?? '').startsWith('cache-'), location: ['x-served-by', /-([A-Z]{3})$/] },
];
const CACHE_HEADERS = ['cf-cache-status', 'x-cache', 'x-cache-lookup', 'x-cache-status', 'cdn-cache', 'eo-cache-status'] as const;

export function readCdn(headers: Headers): CdnInfo {
  const cdn = CDNS.find(({ is }) => is(headers));
  const location = cdn?.location[1].exec(headers[cdn.location[0]] ?? '')?.[1];
  const cacheFrom = CACHE_HEADERS.find((name) => /hit|miss|expired|bypass|dynamic|revalidated|updating|stale/i.test(headers[name] ?? ''));
  return {
    name: cdn?.name, location, locationFrom: location && cdn?.location[0], cacheFrom,
    // Several caches in a row each add their word; the last one is nearest to the viewer.
    cache: !cacheFrom ? CacheResult.Unknown : /hit|revalidated|updating|stale/i.test(headers[cacheFrom]!.split(',').at(-1)!) ? CacheResult.Hit : CacheResult.Miss,
  };
}
