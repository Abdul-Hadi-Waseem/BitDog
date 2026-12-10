import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readCdn } from '../src/server/cdn.ts';
import { CacheResult } from '../src/shared/constants.ts';

test('names the CDN, its location and the cache result, with the header each came from', () => {
  assert.deepEqual(readCdn({ 'cf-ray': '230b030023ae2822-SJC', 'cf-cache-status': 'HIT' }), { name: 'Cloudflare', location: 'SJC', locationFrom: 'cf-ray', cache: CacheResult.Hit, cacheFrom: 'cf-cache-status' });
  assert.deepEqual(readCdn({ 'x-served-by': 'cache-iad-kjyo7100114-IAD, cache-fra-eddf8230087-FRA', 'x-cache': 'HIT, MISS' }), { name: 'Fastly', location: 'FRA', locationFrom: 'x-served-by', cache: CacheResult.Miss, cacheFrom: 'x-cache' });
  assert.deepEqual(readCdn({ server: 'nginx' }), { name: undefined, location: undefined, locationFrom: undefined, cache: CacheResult.Unknown, cacheFrom: undefined });
});
