import { CMCD_HEADER_FIELDS, CMCD_PARAM, CmcdObjectType, CmcdStreamingFormat, CmcdStreamType, fromCmcdHeaders, fromCmcdQuery } from '@svta/cml-cmcd';
import type { StreamRequest } from './capture.ts';
import { FetchedBy, RequestRole } from './constants.ts';

/** CTA-5004 key names, with their units. Keys not listed are shown by their own name. */
const LABELS: Readonly<Record<string, string>> = {
  br: 'Encoded bitrate (kbps)', bl: 'Buffer length (ms)', d: 'Object duration (ms)', mtp: 'Measured throughput (kbps)', ot: 'Object type', sf: 'Streaming format',
  sid: 'Session id', cid: 'Content id', su: 'Startup', tb: 'Top bitrate (kbps)', rtp: 'Requested max throughput (kbps)', nor: 'Next object request', nrr: 'Next range request',
  pr: 'Playback rate', st: 'Stream type', v: 'CMCD version', bs: 'Buffer starvation', dl: 'Deadline (ms)',
};
/** The library's value names, turned round so a code reads as a word. */
const NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.fromEntries(
  ([['ot', CmcdObjectType], ['sf', CmcdStreamingFormat], ['st', CmcdStreamType]] as const).map(([key, values]) => [key, Object.fromEntries(Object.entries(values).map(([name, code]) => [code, name.toLowerCase().replace(/_/g, ' ')]))]),
);

export type CmcdField = { key: string; label: string; value: string };
/** `unreadable`: CMCD headers whose value would not decode, such as one BitDog hid. `custom`: how many custom keys were left out. */
export type CmcdReading = { fields: CmcdField[]; unreadable: [name: string, value: string][]; custom: number };
export const CUSTOM_KEYS_NOTE = 'custom keys not shown';

/** The CMCD a request carried, from its `CMCD` query parameter and its CMCD-* headers. */
export function readCmcd(request: Pick<StreamRequest, 'url' | 'requestHeaders'>): CmcdReading {
  const data: Record<string, unknown> = {};
  const unreadable: CmcdReading['unreadable'] = [];
  try {
    Object.assign(data, fromCmcdQuery(new URL(request.url).searchParams));
  } catch {
    const value = new URL(request.url).searchParams.get(CMCD_PARAM);
    if (value) unreadable.push([CMCD_PARAM, value]);
  }
  const headers = new Set(CMCD_HEADER_FIELDS.map((f) => f.toLowerCase()));
  for (const [name, value] of Object.entries(request.requestHeaders).filter(([name]) => headers.has(name.toLowerCase()))) {
    try {
      Object.assign(data, fromCmcdHeaders({ [name]: value }));
    } catch {
      unreadable.push([name, value]);
    }
  }
  // CTA-5004 custom keys hold a hyphen and can carry anything, user ids included, so they are not shown.
  const entries = Object.entries(data);
  const fields = entries.filter(([key]) => !key.includes('-')).map(([key, value]) => ({ key, label: LABELS[key] ?? key, value: format(key, value) }));
  return { unreadable, fields, custom: entries.length - fields.length };
}

function format(key: string, value: unknown): string {
  if (Array.isArray(value)) return value.map((v) => format(key, v)).join(', ');
  if (value && typeof value === 'object' && 'value' in value) return format(key, value.value);
  if (value === true) return 'yes';
  const name = NAMES[key]?.[String(value)];
  return name ? `${name} (${String(value)})` : String(value);
}

/** One line for the request list when the player's segment requests carry no CMCD at all, or only headers BitDog hid. */
export function cmcdNote(requests: Pick<StreamRequest, 'url' | 'requestHeaders' | 'role' | 'fetchedBy'>[]): string | null {
  const segments = requests.filter((r) => r.role === RequestRole.Segment && r.fetchedBy !== FetchedBy.BitDog);
  if (!segments.length) return null;
  const readings = segments.map(readCmcd);
  if (readings.some((r) => r.fields.length)) return null;
  if (readings.some((r) => r.unreadable.length)) return 'The player sends CMCD headers, but BitDog hides their values, so they cannot be decoded.';
  return 'The player sends no CMCD (CTA-5004 client data) with its segment requests, so the CDN cannot see its buffer or bitrate.';
}
