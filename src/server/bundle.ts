import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { basename, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { CMCD_PARAM, decodeCmcd, encodeCmcd, type Cmcd } from '@svta/cml-cmcd';
import { Ajv } from 'ajv';
import {
  BUNDLE_FORMAT, BUNDLE_VERSION, BundleLimits, BundlePart, KEPT_QUERY_KEYS, REDACTED_QUERY_KEY, Redaction,
  type BundleManifest, type BundleOptions, type BundlePreview,
} from '../shared/bundle.ts';
import type { CaptureBatch, PlayerSample, StreamRequest } from '../shared/capture.ts';
import { DocumentKind, FetchedBy, InputKind, RequestRole, SESSION_VERSION, SessionStatus } from '../shared/constants.ts';
import { EmeEventKind } from '../shared/eme.ts';
import { ALERT_KINDS } from '../shared/monitor.ts';
import { PlayerEventKind } from '../shared/playback.ts';
import type { Session } from '../shared/session.ts';
import { CAPTURE_FILE, Limits, SESSION_FILE, SESSIONS_FOLDER } from './config.ts';
import { KEPT_HEADER } from './headers.ts';
import { PacketFile, packetFiles } from './packets.ts';
import { loadSaved } from './saved.ts';

/** A bundle that cannot be made or read; the message is for the user. */
export class BundleError extends Error {}

const APP_VERSION = (createRequire(import.meta.url)('../../package.json') as { version: string }).version;
/** A query string inside any text: a URL, a playlist line, a header value, a message. Not `<?xml`. */
const QUERY_IN_TEXT = /(?<!<)\?([^\s"'<>]+)/g;
/** Candidates only: each is checked with `isIP`, so a version such as 1.2.3.4.5 or a time such as 12:30:45 is kept. */
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const IPV6_BRACKETED = /\[[0-9a-f:.]*:[0-9a-f:.]*\]/gi;
const IPV6 = /(?<![\w:.])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f.]*(?![\w:])/gi;
/** A path segment, from the `/` before it to the next `/`, query, fragment or end of the address. */
const PATH_SEGMENT = /(?<=\/)[^/\s"'<>?#]+(?=[/?#\s"'<>]|$)/g;
/** Long base64 or hex ids, signed parts with `=` or `~` (such as `exp=…~acl=…~hmac=…`), and JWTs. */
const TOKEN_SEGMENT = /^[\w-]{32,}$|[=~]|^eyJ[\w-]*\.[\w-]+\./;
/** A key inlined in a playlist as a `data:` URI. */
const KEY_DATA_URI = /(#EXT-X-(?:SESSION-)?KEY:[^\n]*?URI=")data:[^"]*/g;
const CMCD_HEADER = /^cmcd-/i;
/** The roles whose first bytes are media; for any other the first bytes are a playlist, a key or a licence. */
const MEDIA_ROLES: readonly string[] = [RequestRole.Segment, RequestRole.Init, RequestRole.Part];

type Hash = (value: string) => string;
type Line = BundleManifest | { part: typeof BundlePart.Session; session: Session } | { part: typeof BundlePart.Capture; requests: StreamRequest[]; samples: PlayerSample[] } | { part: typeof BundlePart.Packets; name: string; data: string };

/** Every string in `value`, changed by `fix`. */
export const walk =<T>(value: T, fix: (text: string) => string): T => {
  if (typeof value === 'string') return fix(value) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => walk(v, fix)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, fix)])) as T;
  return value;
};

/** A CMCD value with sid and cid hashed and custom keys removed; null when it does not decode. */
function redactCmcd(value: string, hash: Hash): string | null {
  try {
    const data = decodeCmcd(value);
    const fields = data as Record<string, unknown>;
    Object.keys(fields).filter((key) => key.includes('-')).forEach((key) => delete fields[key]);
    for (const key of ['sid', 'cid']) if (typeof fields[key] === 'string') fields[key] = hash(fields[key]);
    // The library types its input as version 2 data; it encodes version 1 data when asked to.
    return encodeCmcd(data as Cmcd, { version: data.v === 2 ? 2 : 1 });
  } catch {
    return null;
  }
}

/** Kept keys and CMCD stay; everything else becomes one hash of itself, so the same query gives the same hash. */
function redactQuery(query: string, hash: Hash): string {
  const kept = new URLSearchParams();
  const removed = new URLSearchParams();
  for (const [key, value] of new URLSearchParams(query)) {
    if (key === CMCD_PARAM) {
      const cmcd = redactCmcd(value, hash);
      if (cmcd) kept.append(key, cmcd);
    } else (KEPT_QUERY_KEYS.includes(key) ? kept : removed).append(key, value);
  }
  if (removed.size) kept.append(REDACTED_QUERY_KEY, hash(removed.toString()));
  return kept.toString();
}

/** Redacts every query string, token-like path part and inline key in a text. Exported for tests. */
export function redactText(text: string, hash: Hash, hideIps: boolean): string {
  const out = text.replace(KEY_DATA_URI, '$1data:,')
    .replace(QUERY_IN_TEXT, (_, query: string) => { const q = redactQuery(query, hash); return q ? `?${q}` : ''; })
    .replace(PATH_SEGMENT, (part) => (TOKEN_SEGMENT.test(part) ? `${REDACTED_QUERY_KEY}-${hash(part)}` : part));
  if (!hideIps) return out;
  const ip = (version: number) => (found: string) => (isIP(found) === version ? `ip-${hash(found)}` : found);
  return out.replace(IPV6_BRACKETED, (found) => `[ip-${hash(found)}]`).replace(IPV6, ip(6)).replace(IPV4, ip(4));
}

const redactHeaders = (headers: Record<string, string>, hash: Hash) => Object.fromEntries(Object.entries(headers).flatMap(([name, value]) => {
  if (!KEPT_HEADER.test(name)) return [];
  const kept = CMCD_HEADER.test(name) ? redactCmcd(value, hash) : value;
  return kept === null ? [] : [[name, kept]];
}));

/** A keyed hash: the key is made for one export and never stored, so a short value such as a user id cannot be guessed back. */
export const bundleHash = (key: Buffer): Hash => (value) => createHmac('sha256', key).update(value).digest('hex').slice(0, 12);

/** A saved session and its capture, redacted, as the bundle holds them. Exported for tests. */
export function redactSession(saved: { session: Session; capture: CaptureBatch }, hash: Hash, hideIps: boolean): { session: Session; requests: StreamRequest[]; samples: PlayerSample[] } {
  const fix = (text: string) => redactText(text, hash, hideIps);
  const { stills: _stills, ...rest } = saved.session;
  const page = rest.input.kind === InputKind.Page && URL.canParse(rest.input.url) ? new URL(rest.input.url) : null;
  const session = walk({ ...rest, input: { ...rest.input, url: page ? `${page.origin}${page.pathname}` : rest.input.url } }, fix);
  // The first bytes are base64, not text: redacting them would only damage them.
  const requests = saved.capture.requests.map(({ head, text, requestHeaders, responseHeaders, ...r }) => ({
    ...walk({
      ...r, requestHeaders: redactHeaders(requestHeaders, hash), responseHeaders: redactHeaders(responseHeaders, hash),
      ...(r.role !== RequestRole.Key && r.role !== RequestRole.Licence && text !== undefined ? { text } : {}),
    }, fix),
    ...(MEDIA_ROLES.includes(r.role) && head !== undefined ? { head } : {}),
  }));
  return { session, requests, samples: saved.capture.samples };
}

function build(dataDir: string, id: string, options: BundleOptions) {
  const saved = loadSaved(dataDir, id);
  if (!saved) throw new BundleError('That session is not on this Mac any more.');
  // The packet file holds the addresses: hiding them leaves it out.
  const includePackets = options.includePackets && !options.hideIps;
  const hash = bundleHash(randomBytes(32));
  // A playlist that did not change points at an earlier request's text; one before the window takes the text with it.
  const first = saved.capture.requests[0]?.no ?? 1;
  const older = new Map<number, string | undefined>();
  const textOf = (no: number) => (older.has(no) ? older.get(no) : older.set(no, saved.request(no)?.text).get(no));
  const own = saved.capture.requests.map((r) => (r.sameTextAs && r.sameTextAs < first ? { ...r, text: textOf(r.sameTextAs), sameTextAs: undefined } : r));
  const { session, requests, samples } = redactSession({ ...saved, capture: { ...saved.capture, requests: own } }, hash, options.hideIps);
  const packets = includePackets ? packetFiles(join(dataDir, SESSIONS_FOLDER, id)).map((file) => ({ part: BundlePart.Packets, name: basename(file), data: readFileSync(file).toString('base64') })) : [];
  const chunks = Array.from({ length: Math.ceil(requests.length / BundleLimits.chunk) || 1 }, (_, i) => ({
    part: BundlePart.Capture, requests: requests.slice(i * BundleLimits.chunk, (i + 1) * BundleLimits.chunk), samples: i ? [] : samples,
  }));
  const text = (lines: Line[]) => lines.map((line) => JSON.stringify(line)).join('\n');
  const body = { session: text([{ part: BundlePart.Session, session }]), capture: text(chunks), packets: text(packets) };
  const manifest: BundleManifest = {
    part: BundlePart.Manifest, format: BUNDLE_FORMAT, version: BUNDLE_VERSION, appVersion: APP_VERSION, exportedAt: new Date().toISOString(),
    source: { id, url: session.input.url, startedAt: session.startedAt }, options: { includePackets, hideIps: options.hideIps },
    redactions: [Redaction.Query, Redaction.PathTokens, Redaction.KeyUris, Redaction.Headers, Redaction.Cmcd, Redaction.PageUrl, Redaction.Bodies, ...(options.hideIps ? [Redaction.Ips] : []), ...(includePackets ? [Redaction.Packets] : [])],
    contents: {
      requests: requests.length, sessionRequests: saved.total, samples: samples.length, documents: session.documents.length, packetFiles: packets.length,
      bytes: { session: Buffer.byteLength(body.session), capture: Buffer.byteLength(body.capture), packets: Buffer.byteLength(body.packets) },
    },
  };
  const file = gzipSync([JSON.stringify(manifest), body.session, body.capture, body.packets].filter(Boolean).join('\n'));
  const urls = [...new Set(saved.capture.requests.map((r) => r.url))].filter((url) => url.includes('?')).slice(0, BundleLimits.samples);
  return { manifest, file, samples: urls.map((before) => ({ before, after: redactText(before, hash, options.hideIps) })) };
}

/** The gzipped bundle of a saved session. */
export function exportBundle(dataDir: string, id: string, options: BundleOptions): { manifest: BundleManifest; file: Buffer } {
  const { manifest, file } = build(dataDir, id, options);
  return { manifest, file };
}

/** Exactly what `exportBundle` would write, without writing it. */
export function previewBundle(dataDir: string, id: string, options: BundleOptions): BundlePreview {
  const { manifest, file, samples } = build(dataDir, id, options);
  return { manifest, fileBytes: file.length, samples };
}

const strings = { type: 'array', items: { type: 'string' } } as const;
const headers = { type: 'object', additionalProperties: { type: 'string' } } as const;
const MANIFEST_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['part', 'format', 'version', 'appVersion', 'exportedAt', 'source', 'options', 'redactions', 'contents'],
  properties: {
    part: { const: BundlePart.Manifest }, format: { const: BUNDLE_FORMAT }, version: { const: BUNDLE_VERSION }, appVersion: { type: 'string', maxLength: 64 }, exportedAt: { type: 'string', maxLength: 64 },
    source: { type: 'object', required: ['id', 'url', 'startedAt'], properties: { id: { type: 'string' }, url: { type: 'string' }, startedAt: { type: 'string' } } },
    options: { type: 'object', required: ['includePackets', 'hideIps'], properties: { includePackets: { type: 'boolean' }, hideIps: { type: 'boolean' } } },
    redactions: { type: 'array', items: { enum: Object.values(Redaction) } },
    contents: {
      type: 'object', required: ['requests', 'samples', 'documents', 'packetFiles'],
      properties: { requests: { type: 'integer', minimum: 0, maximum: Limits.requests }, sessionRequests: { type: 'integer', minimum: 0 }, samples: { type: 'integer', minimum: 0 }, documents: { type: 'integer', minimum: 0, maximum: Limits.documents }, packetFiles: { type: 'integer', minimum: 0, maximum: PacketFile.files } },
    },
  },
} as const;
const SESSION_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['part', 'session'],
  properties: {
    part: { const: BundlePart.Session },
    session: {
      type: 'object', additionalProperties: false,
      required: ['version', 'id', 'input', 'status', 'startedAt', 'players', 'drmKeysAttached', 'drmSystems', 'incidents', 'packetCapture', 'servers', 'timing', 'documents', 'failures'],
      properties: {
        version: { const: SESSION_VERSION }, id: { type: 'string' }, status: { enum: Object.values(SessionStatus) }, startedAt: { type: 'string' }, endedAt: { type: 'string' },
        error: { type: 'string' }, problem: { type: 'string' },
        input: { type: 'object', required: ['url', 'kind'], properties: { url: { type: 'string' }, kind: { enum: Object.values(InputKind) }, headerNames: strings } },
        players: { type: 'array', items: { type: 'object', required: ['name', 'evidence'], properties: { name: { type: 'string' }, evidence: { type: 'string' } } } },
        drmKeysAttached: { type: ['boolean', 'null'] }, drmSystems: strings,
        incidents: { type: 'array', maxItems: Limits.incidents, items: { type: 'object', required: ['id', 'source', 'message', 'firstAt', 'lastAt', 'count'], properties: { message: { type: 'string' }, count: { type: 'integer' } } } },
        packetCapture: { type: 'object', required: ['available'], properties: { available: { type: 'boolean' } } },
        servers: { type: 'array', items: { type: 'object', required: ['server'], properties: { server: { type: 'string' } } } },
        connections: { type: 'array', items: { type: 'object', required: ['id', 'local', 'remote', 'quic', 'start', 'end'], properties: { id: { type: 'string' }, local: { type: 'string' }, remote: { type: 'string' }, quic: { type: 'boolean' }, start: { type: 'number' }, end: { type: 'number' } } } },
        timing: { type: 'object', required: ['findings', 'behindLive'], properties: { findings: { type: 'array', items: { type: 'object' } }, behindLive: { type: 'array', items: { type: 'object' } } } },
        documents: {
          type: 'array', maxItems: Limits.documents,
          items: {
            type: 'object', required: ['id', 'kind', 'requestedUrl', 'url', 'text', 'fetchedBy', 'firstSeenAt', 'textAt', 'playerLoads'],
            properties: { id: { type: 'string' }, kind: { enum: Object.values(DocumentKind) }, requestedUrl: { type: 'string' }, url: { type: 'string' }, text: { type: 'string' }, fetchedBy: { enum: Object.values(FetchedBy) }, playerLoads: { type: 'integer' } },
          },
        },
        failures: { type: 'array', items: { type: 'object', required: ['url', 'reason'], properties: { url: { type: 'string' }, reason: { type: 'string' } } } },
        playback: { type: 'array', items: { type: 'object', required: ['at', 'kind', 'position', 'height'], properties: { at: { type: 'number' }, kind: { enum: Object.values(PlayerEventKind) }, position: { type: 'number' }, height: { type: 'number' } } } },
        eme: { type: 'array', items: { type: 'object', required: ['at', 'kind'], properties: { at: { type: 'number' }, kind: { enum: Object.values(EmeEventKind) } } } },
        throttle: { type: 'array', items: { type: 'object', required: ['at', 'name'], properties: { at: { type: 'number' }, name: { type: 'string' } } } },
        mse: { type: 'object', required: ['appends', 'appendedBytes', 'events'], properties: { appends: { type: 'number' }, appendedBytes: { type: 'number' }, events: { type: 'array', items: { type: 'object' } } } },
        faults: { type: 'object', required: ['rules', 'injected'], properties: { rules: { type: 'array', items: { type: 'object', required: ['id'] } }, injected: { type: 'array', items: { type: 'object', required: ['at', 'ruleId'] } } } },
        monitor: {
          type: 'object', required: ['since', 'kinds', 'minutes'],
          properties: { since: { type: 'number' }, until: { type: 'number' }, kinds: { type: 'array', items: { enum: ALERT_KINDS } }, minutes: { type: 'array', items: { type: 'object', required: ['minute', 'requests', 'failed', 'bytes'] } } },
        },
        alerts: {
          type: 'array',
          items: {
            type: 'object', required: ['id', 'kind', 'key', 'title', 'detail', 'start', 'evidence'],
            properties: { id: { type: 'string' }, kind: { enum: ALERT_KINDS }, key: { type: 'string' }, title: { type: 'string' }, detail: { type: 'string' }, start: { type: 'number' }, end: { type: 'number' }, evidence: { type: 'array', items: { type: 'integer' } } },
          },
        },
      },
    },
  },
} as const;
const CAPTURE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['part', 'requests', 'samples'],
  properties: {
    part: { const: BundlePart.Capture },
    requests: {
      type: 'array', maxItems: BundleLimits.chunk,
      items: {
        type: 'object', required: ['no', 'at', 'role', 'method', 'url', 'timing', 'cdn', 'requestHeaders', 'responseHeaders'],
        properties: {
          no: { type: 'integer', minimum: 1 }, at: { type: 'number' }, role: { enum: Object.values(RequestRole) }, method: { type: 'string' }, url: { type: 'string' }, status: { type: 'integer' },
          timing: { type: 'object', additionalProperties: { type: 'number' } }, cdn: { type: 'object', required: ['cache'], properties: { cache: { type: 'string' } } },
          requestHeaders: headers, responseHeaders: headers, tracks: { type: 'array', items: { type: 'object' } }, text: { type: 'string' }, head: { type: 'string' }, facts: { type: 'object' },
        },
      },
    },
    samples: { type: 'array', items: { type: 'object', required: ['at', 'position', 'buffer', 'width', 'height', 'paused', 'dropped', 'frames'] } },
  },
} as const;
const PACKETS_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['part', 'name', 'data'],
  properties: { part: { const: BundlePart.Packets }, name: { type: 'string', pattern: PacketFile.pattern.source }, data: { type: 'string', contentEncoding: 'base64' } },
} as const;
const ajv = new Ajv({ strict: false });
const VALID = {
  [BundlePart.Manifest]: ajv.compile(MANIFEST_SCHEMA), [BundlePart.Session]: ajv.compile(SESSION_SCHEMA),
  [BundlePart.Capture]: ajv.compile(CAPTURE_SCHEMA), [BundlePart.Packets]: ajv.compile(PACKETS_SCHEMA),
};

/** The lines of a bundle, each checked against its schema. Nothing in the file is ever run: it is only parsed as JSON. */
function readLines(file: Buffer, limits: Pick<typeof BundleLimits, 'compressedBytes' | 'decompressedBytes'>): Line[] {
  if (file.length > limits.compressedBytes) throw new BundleError(`That file is larger than ${limits.compressedBytes / 1024 / 1024} MB.`);
  let text: string;
  try {
    text = gunzipSync(file, { maxOutputLength: limits.decompressedBytes }).toString('utf8');
  } catch (err) {
    throw new BundleError((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE'
      ? `That file unpacks to more than ${limits.decompressedBytes / 1024 / 1024} MB, so it was not opened.` : 'That is not a BitDog evidence bundle: it is not gzip.');
  }
  return text.split('\n').filter(Boolean).map((raw, i) => {
    let line: unknown;
    try {
      line = JSON.parse(raw);
    } catch {
      throw new BundleError(`That bundle is damaged: line ${i + 1} is not JSON.`);
    }
    const part = (line as { part?: unknown } | null)?.part;
    const validate = typeof part === 'string' ? VALID[part as BundlePart] : undefined;
    if (!validate?.(line) || (i === 0) !== (part === BundlePart.Manifest)) {
      throw new BundleError(`That bundle is damaged or from another version: line ${i + 1} ${validate?.errors?.[0] ? `${validate.errors[0].instancePath} ${validate.errors[0].message}` : 'is not what a bundle holds'}.`);
    }
    return line as Line;
  });
}

/** Imports a bundle as a new read-only saved session; returns its id. `limits` is for tests. */
export function importBundle(dataDir: string, file: Buffer, fileName: string, limits = BundleLimits): string {
  const lines = readLines(file, limits);
  const manifest = lines[0] as BundleManifest;
  const sessions = lines.flatMap((l) => (l.part === BundlePart.Session ? [l.session] : []));
  const chunks = lines.flatMap((l) => (l.part === BundlePart.Capture ? [l] : []));
  const packets = lines.flatMap((l) => (l.part === BundlePart.Packets ? [l] : []));
  const requests = chunks.flatMap((c) => c.requests);
  const [session] = sessions;
  if (!session || sessions.length > 1) throw new BundleError('That bundle is damaged: it must hold exactly one session.');
  if (requests.some((r, i) => r.no !== (requests[0]?.no ?? 1) + i) || requests.length !== manifest.contents.requests || packets.length !== manifest.contents.packetFiles
    || new Set(packets.map((p) => p.name)).size !== packets.length) {
    throw new BundleError('That bundle is damaged: what it holds does not match its manifest.');
  }
  const startedAt = new Date().toISOString();
  const id = `${startedAt.replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const folder = join(dataDir, SESSIONS_FOLDER, id);
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, CAPTURE_FILE), chunks.map(({ requests: r, samples }) => `${JSON.stringify({ sessionId: id, requests: r, samples } satisfies CaptureBatch)}\n`).join(''), { mode: 0o600 });
    for (const { name, data } of packets) {
      writeFileSync(join(folder, name), Buffer.from(data, 'base64'), { mode: PacketFile.mode });
      chmodSync(join(folder, name), PacketFile.mode);
    }
    const imported = { file: basename(fileName).slice(0, 200), exportedAt: manifest.exportedAt, appVersion: manifest.appVersion, redactions: manifest.redactions };
    // Written last: the saved list skips a folder without it, so a failed import never shows.
    const status = session.status === SessionStatus.Failed ? session.status : SessionStatus.Ended;
    writeFileSync(join(folder, SESSION_FILE), JSON.stringify({ ...session, id, status, imported } satisfies Session), { mode: 0o600 });
  } catch (err) {
    rmSync(folder, { recursive: true, force: true });
    throw err;
  }
  return id;
}
