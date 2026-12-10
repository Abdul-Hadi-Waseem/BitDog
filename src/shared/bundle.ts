/** Evidence bundles: one gzipped NDJSON file holding a redacted saved session, for another engineer to open. */
export const BUNDLE_EXTENSION = '.bitdog';
export const BUNDLE_FORMAT = 'bitdog-bundle';
/** Bumped when a reader of the old format could not read the new one. */
export const BUNDLE_VERSION = 1;

/** `export` and `preview` take the saved session id; `import` takes the file in the body and its name as `?name=`. */
export const BundleApi = { export: '/api/bundle', preview: '/api/bundle/preview', import: '/api/bundle/import' } as const;

/** One line of the file. The manifest comes first, then the session, then the requests in chunks, then packet files. */
export const BundlePart = { Manifest: 'manifest', Session: 'session', Capture: 'capture', Packets: 'packets' } as const;
export type BundlePart = (typeof BundlePart)[keyof typeof BundlePart];

export const BundleLimits = {
  /** The file as uploaded. */
  compressedBytes: 200 * 1024 * 1024,
  /** Unpacked: a file that unpacks to more is refused before it is read, so a gzip bomb cannot fill memory. */
  decompressedBytes: 256 * 1024 * 1024,
  /** Requests per capture line. */
  chunk: 1000,
  /** URLs shown before export. */
  samples: 5,
} as const;

/**
 * Query keys kept as they are on export. Every other key is replaced by one keyed hash, so a URL still matches itself
 * across the bundle without its token. Empty by default: any key can carry a login on some site.
 */
export const KEPT_QUERY_KEYS: readonly string[] = [];
/** The query key that holds the hash of the keys BitDog removed. */
export const REDACTED_QUERY_KEY = 'bitdog-redacted';

export type BundleOptions = { includePackets: boolean; hideIps: boolean };

/** What every export does to the data, and what the options add. Shown before export and kept in the manifest. */
export const Redaction = {
  Query: 'Query strings replaced by a hash (same URL, same hash), except CMCD',
  Headers: 'Cookies, authorization and every header BitDog does not need removed',
  Cmcd: 'CMCD session and content ids (sid, cid) hashed, CMCD custom keys removed',
  PathTokens: 'Token-like path parts (long ids, parts with = or ~ such as signatures, JWTs) replaced by a hash; other path parts are kept',
  KeyUris: 'Keys written into playlists as data: URIs removed',
  PageUrl: 'Page address kept as host and path only',
  Bodies: 'First bytes kept for media segments only: never for playlists, keys or licences',
  Ips: 'IP addresses replaced by a hash',
  Packets: 'Packet file included as captured: it holds IP addresses and the first bytes of each packet, so it is not redacted',
} as const;
export type Redaction = (typeof Redaction)[keyof typeof Redaction];

export type BundleManifest = {
  part: typeof BundlePart.Manifest;
  format: typeof BUNDLE_FORMAT;
  version: typeof BUNDLE_VERSION;
  appVersion: string;
  exportedAt: string;
  /** The session as it was on the exporting Mac: its address already redacted. */
  source: { id: string; url: string; startedAt: string };
  options: BundleOptions;
  redactions: Redaction[];
  /** `sessionRequests`: how many the session had; the bundle holds the newest `requests` of them. Missing in older bundles. */
  contents: { requests: number; sessionRequests?: number; samples: number; documents: number; packetFiles: number; bytes: { session: number; capture: number; packets: number } };
};

/** Shown before export: the manifest, the size of the file, and a few addresses as they will leave this Mac. */
export type BundlePreview = { manifest: BundleManifest; fileBytes: number; samples: { before: string; after: string }[] };

/** Kept in an imported session, so it is shown as imported and redacted. */
export type BundleOrigin = { file: string; exportedAt: string; appVersion: string; redactions: Redaction[] };
