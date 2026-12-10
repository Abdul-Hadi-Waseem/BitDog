import { homedir } from 'node:os';
import { join } from 'node:path';

/** Sessions and the kept Chrome profile. BITDOG_DATA_DIR moves them, for development. */
export const DATA_DIR = process.env.BITDOG_DATA_DIR ?? join(homedir(), 'Library', 'Application Support', 'BitDog');
export const SESSIONS_FOLDER = 'sessions';
export const PROFILE_FOLDER = 'chrome-profile';
export const SESSION_COOKIES_FILE = 'session-cookies.json';
/** Clean Chrome profiles, one per capture; emptied when the next capture starts, as Chrome writes a little after it exits. */
export const CLEAN_PROFILES_FOLDER = 'clean-profiles';
/** Requests and player samples, one batch per line. */
export const CAPTURE_FILE = 'capture.jsonl';
/** The texts of media playlists, appended each time one changes. */
export const DOCUMENTS_FILE = 'documents.jsonl';
export const SESSION_FILE = 'session.json';
/** Saved files are read this much at a time. */
export const READ_CHUNK_BYTES = 1024 * 1024;

export const LOOPBACK = '127.0.0.1';
export const LOOPBACK_NAMES: readonly string[] = [LOOPBACK, 'localhost'];
export const DEV_PORT = 4310;

export const Limits = {
  requestBodyBytes: 64 * 1024,
  /** Responses with no sign of being a manifest are only read to check when they say they are this small. */
  sniffBytes: 256 * 1024,
  scriptBytes: 8 * 1024 * 1024,
  /** Large enough for one 4K segment. */
  responseBytes: 64 * 1024 * 1024,
  /** Enough for an init segment, or for the tables that open an MPEG-TS segment. */
  trackBytes: 64 * 1024,
  documents: 200,
  /** Points of the distance-behind-live graph that are kept. */
  livePoints: 5000,
  /** Video element events kept per session. */
  playerEvents: 50_000,
  /** Most requests an imported evidence bundle may hold. */
  requests: 100_000,
  /** Addresses the segment index remembers. */
  listed: 50_000,
  /** Init segments held for decoding. */
  inits: 200,
  /** Kept of each segment for the byte view. */
  headBytes: 512,
  textBytes: 64 * 1024,
  segmentBytes: 64 * 1024 * 1024,
  incidents: 500,
  /** Media Source Extensions failures kept per session; successful appends are only counted. */
  mseEvents: 2000,
  messageChars: 500,
  redirects: 10,
  /** Segments BitDog fetches at once when it follows a stream without a player. */
  segmentFetches: 4,
} as const;

export const Timing = {
  notifyMs: 250,
  saveMs: 1000,
  pageFactsMs: 1000,
  followMs: 500,
  /** The longest wait between tries of a live playlist that keeps failing. */
  followMaxMs: 60_000,
  cookiesMs: 5000,
  evaluateMs: 2000,
  checksMs: 2000,
  settleMs: 2000,
  fetchMs: 15_000,
  navigationMs: 60_000,
} as const;

/**
 * CDN networks by the ASN that announces the server's address: the network itself, not a header the server writes.
 * Only well-known ASNs that belong to the CDN or cloud named; anything else shows its ASN and network name as is.
 */
export const CDN_NETWORKS: Readonly<Record<number, string>> = {
  13335: 'Cloudflare', 20940: 'Akamai', 16625: 'Akamai', 54113: 'Fastly', 15133: 'Edgio', 22822: 'Edgio',
  16509: 'Amazon (CloudFront or AWS)', 15169: 'Google', 8075: 'Microsoft', 45102: 'Alibaba Cloud',
};
