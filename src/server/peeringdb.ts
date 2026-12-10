import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DeliveryNetwork } from '../shared/networks.ts';
import { PeeringDb } from './config.ts';

type Entry = DeliveryNetwork & { at: number };
type Fetch = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

/**
 * Looks networks up in PeeringDB by ASN, kept in memory and in BitDog's data folder so each is asked for about once a
 * month. Undefined when PeeringDB could not be reached: the capture goes on, and the next one asks again.
 */
export class NetworkLookup {
  readonly #file: string;
  readonly #fetch: Fetch;
  #cache: Record<number, Entry> | undefined;
  readonly #pending = new Map<number, Promise<DeliveryNetwork | undefined>>();

  constructor(dataDir: string, fetcher: Fetch = fetch) {
    this.#file = join(dataDir, PeeringDb.cacheFile);
    this.#fetch = fetcher;
  }

  lookup(asn: number): Promise<DeliveryNetwork | undefined> {
    this.#cache ??= this.#read();
    const cached = this.#cache[asn];
    if (cached && Date.now() - cached.at < PeeringDb.maxAgeMs) return Promise.resolve({ name: cached.name, type: cached.type });
    let pending = this.#pending.get(asn);
    if (!pending) {
      pending = this.#ask(asn).finally(() => this.#pending.delete(asn));
      this.#pending.set(asn, pending);
    }
    return pending;
  }

  async #ask(asn: number): Promise<DeliveryNetwork | undefined> {
    try {
      const response = await this.#fetch(`${PeeringDb.url}${asn}`, { signal: AbortSignal.timeout(PeeringDb.timeoutMs), headers: { 'user-agent': 'BitDog' } });
      if (!response.ok) return undefined;
      const [net] = ((await response.json()) as { data?: { name?: unknown; info_type?: unknown }[] }).data ?? [];
      const found: DeliveryNetwork = { name: typeof net?.name === 'string' ? net.name : undefined, type: typeof net?.info_type === 'string' && net.info_type ? net.info_type : undefined };
      this.#cache![asn] = { ...found, at: Date.now() };
      writeFileSync(this.#file, JSON.stringify(this.#cache), { mode: 0o600 });
      return found;
    } catch {
      return undefined;
    }
  }

  #read(): Record<number, Entry> {
    try {
      return JSON.parse(readFileSync(this.#file, 'utf8')) as Record<number, Entry>;
    } catch {
      return {};
    }
  }
}
