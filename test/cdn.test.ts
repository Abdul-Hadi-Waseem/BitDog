import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readCdn } from '../src/server/cdn.ts';
import { CacheResult } from '../src/shared/constants.ts';

const none = { asn: undefined, network: undefined };
test('names the CDN, its location and the cache result, with the header each came from', () => {
  assert.deepEqual(readCdn({ 'cf-ray': '230b030023ae2822-SJC', 'cf-cache-status': 'HIT' }), { name: 'Cloudflare', nameFrom: 'headers', ...none, location: 'SJC', locationFrom: 'cf-ray', cache: CacheResult.Hit, cacheFrom: 'cf-cache-status' });
  assert.deepEqual(readCdn({ 'x-served-by': 'cache-iad-kjyo7100114-IAD, cache-fra-eddf8230087-FRA', 'x-cache': 'HIT, MISS' }), { name: 'Fastly', nameFrom: 'headers', ...none, location: 'FRA', locationFrom: 'x-served-by', cache: CacheResult.Miss, cacheFrom: 'x-cache' });
  assert.deepEqual(readCdn({ server: 'nginx' }), { name: undefined, nameFrom: undefined, ...none, location: undefined, locationFrom: undefined, cache: CacheResult.Unknown, cacheFrom: undefined });
});

test('names the CDN from the network that owns the server address, offline, before any header', () => {
  for (const server of ['104.16.1.1:443', '[2606:4700::1]:443']) {
    const cdn = readCdn({ server: 'nginx' }, server);
    assert.deepEqual([cdn.name, cdn.nameFrom, cdn.asn], ['Cloudflare', 'AS13335', 13335]);
  }
  // A network not on the list keeps its number and name, and headers may still name the CDN.
  const other = readCdn({ 'x-served-by': 'cache-fra-1-FRA' }, '203.0.113.5:443');
  assert.deepEqual([other.name, other.nameFrom, other.asn], ['Fastly', 'headers', undefined]);
});
