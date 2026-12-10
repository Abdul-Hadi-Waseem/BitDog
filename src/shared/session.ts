import type { DeliveryNetwork } from './networks.ts';
import type { DocumentKind, ThrottleChange, FetchedBy, IncidentSource, InputKind, RequestRole, SESSION_VERSION, SessionStatus } from './constants.ts';
import type { Connection, ServerStats } from './capture.ts';
import type { MediaFacts } from './hls.ts';
import type { TrackKind } from './tracks.ts';
import type { PlayerEvent } from './playback.ts';
import type { Finding, LivePoint } from './timing.ts';
import type { EmeEvent } from './eme.ts';
import type { FaultLog } from './faults.ts';
import type { Alert, MonitorState } from './monitor.ts';
import type { StillFrame } from './stills.ts';
import type { BundleOrigin } from './bundle.ts';

/** One manifest or playlist. Only the raw text is stored; everything shown about it is parsed from that text. */
export type CapturedDocument = {
  id: string;
  kind: DocumentKind;
  /** The URL asked for, which is what a master playlist lists. */
  requestedUrl: string;
  /** The URL that answered, after redirects. Relative URLs inside the text resolve against it. */
  url: string;
  /**
   * The newest full text. The dashboard gets it for manifests only: a media playlist can be megabytes and change every
   * few seconds, so the dashboard asks for it when it is opened, and works from `facts` otherwise.
   */
  text: string;
  /** Media playlists: a summary of the newest text. */
  facts?: MediaFacts;
  /** Who first asked for it. */
  fetchedBy: FetchedBy;
  firstSeenAt: string;
  /** When `text` was read. */
  textAt: string;
  /** How many times the page's player loaded it. */
  playerLoads: number;
  /** The kinds of track its segments hold, read once from the first bytes. Absent when they could not be read. */
  tracks?: TrackKind[];
};

export type PlayerLibrary = { name: string; evidence: string };

export type FetchFailure = { url: string; reason: string };

/** Something that went wrong while the page was playing. The same failure again raises `count`. */
export type Incident = {
  id: string;
  source: IncidentSource;
  /** What the page, Chrome or the server said. */
  message: string;
  firstAt: string;
  lastAt: string;
  count: number;
  /** For failed requests. `status` is missing when no answer came at all. */
  role?: RequestRole;
  url?: string;
  /** The Range header of a failed request, for a file cut into segments. */
  range?: string;
  status?: number;
};

/** What the page's Media Source Extensions did, watched in the browser itself whatever player the page uses. */
export const MseEventKind = {
  /** The browser could not parse or decode what was appended (the SourceBuffer's own error event). */
  AppendError: 'append-error',
  /** appendBuffer threw, such as QuotaExceededError or InvalidStateError. */
  AppendRefused: 'append-refused',
  RemoveRefused: 'remove-refused',
  /** The player cut an append short: normal on seeks and rung switches. */
  Aborted: 'abort',
  /** The player ended the stream with an error: endOfStream('decode') or ('network'). */
  EndedWithError: 'end-error',
  SourceClosed: 'source-close',
  /** A successful append: counted, not stored one by one. */
  Appended: 'appended',
} as const;
export type MseEventKind = (typeof MseEventKind)[keyof typeof MseEventKind];
/** `at`: ms since the session started. `mime`: the SourceBuffer's type. `bytes`: what the failing append carried. */
export type MseEvent = { at: number; kind: MseEventKind; mime?: string; bytes?: number; message?: string };
/** Successful appends are counted; everything else is kept as it happened. */
export type MseLog = { appends: number; appendedBytes: number; lastAppendAt?: number; events: MseEvent[] };

/** Packet-level numbers, such as round-trip time, need a packet capture. */
export type PacketCapture = { available: boolean; reason?: string; /** The interface packets are read from. */ interface?: string };

/** A session on disk, as the list of saved sessions shows it. */
export type SavedSession = Pick<Session, 'id' | 'startedAt' | 'endedAt' | 'status' | 'imported'> & { url: string; documents: number; incidents: number };

export type Session = {
  version: typeof SESSION_VERSION;
  id: string;
  /** `headerNames`: extra headers the user had BitDog send, by name only. */
  input: { url: string; kind: InputKind; headerNames?: string[] };
  status: SessionStatus;
  error?: string;
  /** Something that makes this recording incomplete, such as a full disk. */
  problem?: string;
  startedAt: string;
  endedAt?: string;
  players: PlayerLibrary[];
  /** True once a <video> has DRM keys attached; null when no <video> has been seen. */
  drmKeysAttached: boolean | null;
  /** The key systems those keys came from, as the page names them, such as `com.widevine.alpha`. */
  drmSystems: string[];
  incidents: Incident[];
  /** PeeringDB's entry for each server network (by ASN) seen in this session. Missing when it could not be reached. */
  networks?: Record<number, DeliveryNetwork>;
  /** Network limits set during a page capture, oldest first. */
  throttle?: ThrottleChange[];
  /** The main video's own events, for startup time, rebuffering and quality switches. Missing in older sessions. */
  playback?: PlayerEvent[];
  /** Media Source Extensions activity on the page. Missing in older sessions and when the page used none. */
  mse?: MseLog;
  /** Encrypted Media Extensions steps on the page, oldest first. Never a payload. Missing when the page used none. */
  eme?: EmeEvent[];
  /** Fault rules set during a page capture and every request BitDog changed with them. */
  faults?: FaultLog;
  packetCapture: PacketCapture;
  /** Per server, from the packet capture. Empty without one. */
  servers: ServerStats[];
  /** Connections to the stream's servers, from the packet capture. Missing in older sessions. */
  connections?: Connection[];
  /** Checks that need several requests, worked out by the engine. */
  timing: { findings: Finding[]; behindLive: LivePoint[] };
  documents: CapturedDocument[];
  /** Playlists BitDog asked for itself and could not read. */
  failures: FetchFailure[];
  /** Stills of the page's own video kept at stall starts and quality switches, saved beside the session. Never a sequence. */
  stills?: StillFrame[];
  /** Set while, or after, the stream was monitored. */
  monitor?: MonitorState;
  /** Opened from an evidence bundle: read-only and redacted. */
  imported?: BundleOrigin;
  /** Alerts raised while monitoring, oldest first. */
  alerts?: Alert[];
};
