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

export const Api = { session: '/api/session', events: '/api/events', saved: '/api/saved', requests: '/api/requests', documents: '/api/documents', setup: '/api/setup' } as const;
/** The live update that carries new rows; the plain update carries the session itself. */
export const CAPTURE_EVENT = 'capture';
