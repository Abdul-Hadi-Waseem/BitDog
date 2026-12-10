export const SESSION_VERSION = 1;

export const InputKind = { Page: 'page', Manifest: 'manifest' } as const;
export type InputKind = (typeof InputKind)[keyof typeof InputKind];

export const SessionStatus = { Opening: 'opening', Recording: 'recording', Ended: 'ended', Failed: 'failed' } as const;
export type SessionStatus = (typeof SessionStatus)[keyof typeof SessionStatus];

export const DocumentKind = { HlsMaster: 'hls-master', HlsMedia: 'hls-media', Dash: 'dash' } as const;
export type DocumentKind = (typeof DocumentKind)[keyof typeof DocumentKind];

/** Who asked for a document: the page's own player, or BitDog filling in playlists the player never loaded. */
export const FetchedBy = { Player: 'player', BitDog: 'bitdog' } as const;
export type FetchedBy = (typeof FetchedBy)[keyof typeof FetchedBy];

export const SegmentFormat = { Fmp4: 'fMP4', Ts: 'MPEG-TS', PackedAudio: 'Packed audio', WebVtt: 'WebVTT' } as const;
export type SegmentFormat = (typeof SegmentFormat)[keyof typeof SegmentFormat];

/** What a failed request was for. */
export const RequestRole = { Manifest: 'manifest', Playlist: 'playlist', Init: 'init', Segment: 'segment', Part: 'part', Key: 'key', Licence: 'licence' } as const;
export type RequestRole = (typeof RequestRole)[keyof typeof RequestRole];

/** Where BitDog saw a failure. */
export const IncidentSource = { Network: 'network', Video: 'video', Chrome: 'chrome', Drm: 'drm', Console: 'console' } as const;
export type IncidentSource = (typeof IncidentSource)[keyof typeof IncidentSource];

/** Whether a CDN answered from its cache. */
export const CacheResult = { Hit: 'hit', Miss: 'miss', Unknown: 'unknown' } as const;
export type CacheResult = (typeof CacheResult)[keyof typeof CacheResult];

/**
 * Requests held in memory, by the engine and by the dashboard: the newest this many. A long monitored run keeps every
 * request on disk in the session's capture file; request numbers keep counting up, so they stay unique and stable.
 */
export const REQUEST_WINDOW = 100_000;

export const Api = { session: '/api/session', events: '/api/events', saved: '/api/saved', requests: '/api/requests', documents: '/api/documents', setup: '/api/setup', report: '/api/report', throttle: '/api/throttle' } as const;
/** The live update that carries new rows; the plain update carries the session itself. */
export const CAPTURE_EVENT = 'capture';

/** A network limit for page captures, applied by Chrome itself. Mbps down and up; latency added to each request. */
export type Throttle = { mbps: number; latencyMs: number };
/** When the limit changed, in ms since the session started. `limit` is null when it was turned off. */
export type ThrottleChange = { at: number; name: string; limit: Throttle | null };

export const ThrottlePreset = { Off: 'off', Slow3g: 'slow-3g', Fast3g: 'fast-3g', Fast4g: 'fast-4g', Dsl: 'dsl' } as const;
export type ThrottlePreset = (typeof ThrottlePreset)[keyof typeof ThrottlePreset];
/** Figures close to Chrome DevTools' own presets. */
export const THROTTLE_PRESETS: Readonly<Record<ThrottlePreset, { name: string; limit: Throttle | null }>> = {
  [ThrottlePreset.Off]: { name: 'No limit', limit: null },
  [ThrottlePreset.Slow3g]: { name: 'Slow 3G, 0.4 Mbps, 400 ms', limit: { mbps: 0.4, latencyMs: 400 } },
  [ThrottlePreset.Fast3g]: { name: 'Fast 3G, 1.6 Mbps, 150 ms', limit: { mbps: 1.6, latencyMs: 150 } },
  [ThrottlePreset.Dsl]: { name: 'DSL, 5 Mbps, 40 ms', limit: { mbps: 5, latencyMs: 40 } },
  [ThrottlePreset.Fast4g]: { name: 'Fast 4G, 9 Mbps, 85 ms', limit: { mbps: 9, latencyMs: 85 } },
};
/** Throttling needs Chrome: a manifest address is read by BitDog itself. */
export const THROTTLE_NEEDS_PAGE = 'Network limits work on page captures only: open the web page that plays the stream, not the manifest address.';
