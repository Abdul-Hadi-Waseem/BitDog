import type { CacheResult, FetchedBy, RequestRole } from './constants.ts';
import type { MediaFacts } from './hls.ts';
import type { TrackKind } from './tracks.ts';

/** Milliseconds, from Chrome's own network timing. Missing steps did not happen, for example on a reused connection. */
export type RequestTiming = { dns?: number; connect?: number; tls?: number; firstByte?: number; download?: number; total?: number };

/** What a response says about the CDN, and the header that says it. */
export type CdnInfo = { name?: string; location?: string; locationFrom?: string; cache: CacheResult; cacheFrom?: string };

/** One track of one segment, read from the segment itself. Times are in seconds. */
export type SegmentTrack = {
  kind: TrackKind;
  codec: string;
  packets: number;
  /** Timestamps of the first and last packet, and the length from first start to last end. */
  first: number;
  last: number;
  duration: number;
  kbps: number;
  width?: number;
  height?: number;
  fps?: number;
  /** Video: where each keyframe stands, from the start of the segment. */
  keyframes?: number[];
  startsWithKeyframe?: boolean;
  sampleRate?: number;
  channels?: number;
  /** Audio: how long the last frame says it lasts, as written in the segment. */
  lastFrameDuration?: number;
};

/** One request the page made for the stream. */
export type StreamRequest = {
  no: number;
  /** BitDog's own request, to measure a rung the player did not play. Missing means the player made it. */
  fetchedBy?: FetchedBy;
  /** Milliseconds since the session started. */
  at: number;
  role: RequestRole;
  method: string;
  url: string;
  status?: number;
  error?: string;
  /** The playlist that lists this segment, or the playlist itself. */
  documentId?: string;
  sequence?: number;
  /** Seconds of media, as the playlist states it. */
  duration?: number;
  /** The segment's PROGRAM-DATE-TIME, worked forward from the last one stated. Milliseconds since 1970. */
  pdt?: number;
  /** The playlist puts a discontinuity right before this segment. */
  discontinuity?: boolean;
  bytes?: number;
  protocol?: string;
  server?: string;
  fromCache?: boolean;
  timing: RequestTiming;
  cdn: CdnInfo;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  tracks?: SegmentTrack[];
  /** Why the tracks are missing. */
  tracksError?: string;
  /** They are missing for a good reason: encryption, or BitDog came too late to see the init segment. */
  tracksHidden?: boolean;
  /** Manifests and playlists: the text of this very response, unless it was very long. */
  text?: string;
  /** The playlist had the same text as request number `sameTextAs`, so it was not stored again. */
  sameTextAs?: number;
  /** Media playlists: what this very load listed, so each reload can be compared with the one before. */
  facts?: MediaFacts;
  /** The first bytes of the body, base64: enough to inspect, never enough to play. */
  head?: string;
};

/** The playing video, once a second. */
export type PlayerSample = {
  at: number;
  position: number;
  /** Seconds buffered beyond the position. */
  buffer: number;
  width: number;
  height: number;
  paused: boolean;
  dropped: number;
  frames: number;
  /** HTMLMediaElement readyState (0 nothing … 4 enough data) and networkState (0 empty … 3 no source). Missing in older sessions. */
  readyState?: number;
  networkState?: number;
  /** The end of the seekable range: the live edge the player could jump to, in the same seconds as `position`. */
  seekableEnd?: number;
  /** The element's size on screen in device pixels: players often cap the rung at it. */
  shownWidth?: number;
  shownHeight?: number;
  /** The page was hidden (window minimised or covered, tab in the background): Chrome may stop drawing video then. */
  hidden?: boolean;
};

/** One server, from a packet capture. Round-trip times are in milliseconds; missing when nothing was measured. */
export type ServerStats = {
  /** `ip:port`, the same form as a request's `server`. */
  server: string;
  /** HTTP/3: packets are encrypted, so only a count is possible. */
  quic: boolean;
  rttMin?: number;
  rttMedian?: number;
  rttMax?: number;
  rttSamples: number;
  /** The connection handshake, for the first connection seen. */
  handshakeRtt?: number;
  retransmits: number;
  lost: number;
};

export type CaptureBatch = { sessionId: string; requests: StreamRequest[]; samples: PlayerSample[] };
