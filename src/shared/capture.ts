import type { CacheResult, FetchedBy, RequestRole } from './constants.ts';
import type { MediaFacts } from './hls.ts';
import type { Picture } from './picture.ts';
import type { TrackKind } from './tracks.ts';

/** Milliseconds, from Chrome's own network timing. Missing steps did not happen, for example on a reused connection. */
export type RequestTiming = { dns?: number; connect?: number; tls?: number; firstByte?: number; download?: number; total?: number };

/** What a response says about the CDN, and the header that says it. */
/** `name`: the CDN its headers point to. `asn` and `network`: who announces the server's address (offline database). */
export type CdnInfo = { name?: string; asn?: number; network?: string; location?: string; locationFrom?: string; cache: CacheResult; cacheFrom?: string };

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
  /** Video: the share of the track's bytes in keyframes, 0 to 1. */
  keyframeShare?: number;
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
  /** Segments: picture and sound scores from FFmpeg, or why they are missing. Missing in older sessions. */
  picture?: Picture;
  /** Manifests and playlists: the text of this very response, unless it was very long. */
  text?: string;
  /** The playlist had the same text as request number `sameTextAs`, so it was not stored again. */
  sameTextAs?: number;
  /** Media playlists: what this very load listed, so each reload can be compared with the one before. */
  facts?: MediaFacts;
  /** The first bytes of the body, base64: enough to inspect, never enough to play. */
  head?: string;
  /** BitDog's own fault injection changed this request: the id of the rule. Not a CDN, origin or network fault. */
  injected?: string;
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

/** One TCP or QUIC connection to a server, from a packet capture. Times are ms since 1970; round trips in ms. */
export type Connection = {
  /** Unique within the session. */
  id: string;
  /** `ip:port`, the same form as a request's `server`. */
  local: string;
  remote: string;
  /** HTTP/3: packets are encrypted, so round trips and losses cannot be read. */
  quic: boolean;
  /** The TLS version the server chose, such as `TLS 1.3`. */
  tls?: string;
  /** The server name this Mac asked for. */
  sni?: string;
  /** The protocol the server chose when visible, otherwise the first one this Mac offered: TLS 1.3 encrypts the choice. */
  alpn?: string;
  start: number;
  end: number;
  sent: number;
  received: number;
  packets: number;
  rttMin?: number;
  rttMedian?: number;
  rttMax?: number;
  rttSamples: number;
  handshakeRtt?: number;
  retransmits: number;
  lost: number;
  duplicateAcks: number;
  zeroWindows: number;
  resets: number;
};

/** A network interface packets can be captured on, as `tshark -D` names it. */
export type CaptureInterface = { name: string; description?: string };

export type CaptureBatch ={ sessionId: string; requests: StreamRequest[]; samples: PlayerSample[] };

/**
 * The request (or row) numbered `no`, in a list of consecutive numbers such as the rolling window of a long run.
 * Undefined when `no` is outside the list.
 */
export function byNo<T extends { no: number }>(list: readonly T[], no: number): T | undefined {
  const found = list[no - (list[0]?.no ?? 1)];
  return found?.no === no ? found : undefined;
}
