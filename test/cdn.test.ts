import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCdn } from '../src/server/cdn.ts';
import { NetworkLookup } from '../src/server/peeringdb.ts';
import { deliveryName, networkLabel, NetworkType } from '../src/shared/networks.ts';
import { CacheResult } from '../src/shared/constants.ts';

const none = { asn: undefined, network: undefined };
test('names the CDN, its location and the cache result, with the header each came from', () => {
  assert.deepEqual(readCdn({ 'cf-ray': '230b030023ae2822-SJC', 'cf-cache-status': 'HIT' }), { name: 'Cloudflare', ...none, location: 'SJC', locationFrom: 'cf-ray', cache: CacheResult.Hit, cacheFrom: 'cf-cache-status' });
  assert.deepEqual(readCdn({ 'x-served-by': 'cache-iad-kjyo7100114-IAD, cache-fra-eddf8230087-FRA', 'x-cache': 'HIT, MISS' }), { name: 'Fastly', ...none, location: 'FRA', locationFrom: 'x-served-by', cache: CacheResult.Miss, cacheFrom: 'x-cache' });
  assert.deepEqual(readCdn({ server: 'nginx' }), { name: undefined, ...none, location: undefined, locationFrom: undefined, cache: CacheResult.Unknown, cacheFrom: undefined });
});

test('reads the network that owns the server address from an offline database', () => {
  for (const server of ['104.16.1.1:443', '[2606:4700::1]:443']) assert.equal(readCdn({}, server).asn, 13335);
  assert.equal(readCdn({}, '203.0.113.5:443').asn, undefined);
});

test('a content network in PeeringDB names the delivery network; any other keeps the header guess', () => {
  const r = (asn: number | undefined, name?: string) => ({ cdn: { asn, network: 'NET-AS', name, cache: CacheResult.Unknown } });
  const networks = { 1: { name: 'Example CDN', type: NetworkType.Content }, 2: { name: 'Example ISP', type: 'NSP' }, 3: {} };
  assert.equal(deliveryName(r(1), networks), 'Example CDN');
  assert.equal(deliveryName(r(2, 'Fastly'), networks), 'Fastly');
  assert.equal(deliveryName(r(3), networks), undefined);
  assert.equal(networkLabel(r(1)), 'AS1 NET-AS');
});

test('asks PeeringDB for a network once, by ASN only, and keeps the answer on disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bitdog-net-'));
  const asked: string[] = [];
  const fake = async (url: string) => { asked.push(url); return { ok: true, json: async () => ({ data: [{ name: 'Example CDN', info_type: 'Content' }] }) }; };
  const lookup = new NetworkLookup(dir, fake);
  const [a, b] = await Promise.all([lookup.lookup(64500), lookup.lookup(64500)]);
  assert.deepEqual([a, b], [{ name: 'Example CDN', type: 'Content' }, { name: 'Example CDN', type: 'Content' }]);
  assert.deepEqual(asked, ['https://www.peeringdb.com/api/net?asn=64500']);
  // A new lookup, as after a restart, reads the file and asks nothing.
  assert.deepEqual(await new NetworkLookup(dir, fake).lookup(64500), { name: 'Example CDN', type: 'Content' });
  assert.equal(asked.length, 1);
  // Unreachable: no answer, nothing cached, the next capture asks again.
  const down = new NetworkLookup(dir, async () => { throw new Error('offline'); });
  assert.equal(await down.lookup(64501), undefined);
  rmSync(dir, { recursive: true, force: true });
});
