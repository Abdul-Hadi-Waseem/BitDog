import type { StreamRequest } from './capture.ts';

/** How a network describes itself in PeeringDB. `Content` covers CDNs, and also big streaming and cloud companies. */
export const NetworkType = { Content: 'Content' } as const;

/** A network's PeeringDB entry. `name` and `type` are missing when the network is not listed there. */
export type DeliveryNetwork = { name?: string; type?: string };

/** The network a request came from, by ASN: its PeeringDB entry when it is a content network, else the header guess. */
export function deliveryName(r: Pick<StreamRequest, 'cdn'>, networks: Readonly<Record<number, DeliveryNetwork>> | undefined): string | undefined {
  const known = r.cdn.asn === undefined ? undefined : networks?.[r.cdn.asn];
  return known?.type === NetworkType.Content ? known.name : r.cdn.name;
}

/** The network itself, as ASN and name: the stronger identity, so a change of it is a change of delivery network. */
export function networkLabel(r: Pick<StreamRequest, 'cdn'>): string | undefined {
  return r.cdn.asn === undefined ? r.cdn.name : `AS${r.cdn.asn} ${r.cdn.network ?? ''}`.trim();
}
