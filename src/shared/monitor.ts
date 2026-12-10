export const MONITOR_PATH = '/api/monitor';

export const AlertKind = {
  PlaylistStalled: 'playlist-stalled', SegmentsFailing: 'segments-failing', Rebuffering: 'rebuffering',
  RungFailing: 'rung-failing', BehindLive: 'behind-live', ErrorIncident: 'error-incident',
} as const;
export type AlertKind = (typeof AlertKind)[keyof typeof AlertKind];
export const ALERT_KINDS: readonly AlertKind[] = Object.values(AlertKind);
export const ALERT_NAMES: Readonly<Record<AlertKind, string>> = {
  [AlertKind.PlaylistStalled]: 'Playlist stopped advancing', [AlertKind.SegmentsFailing]: 'Segments failing',
  [AlertKind.Rebuffering]: 'Rebuffering', [AlertKind.RungFailing]: 'Rung missing or failing',
  [AlertKind.BehindLive]: 'Falling behind live', [AlertKind.ErrorIncident]: 'Error in the diagnosis',
};

/** Defaults; every one is a judgement call, tuned for alerts that mean something on an unattended run. */
export const ALERT_THRESHOLDS = {
  /** A live playlist reloaded without a new segment for this many target durations… */
  stalledTargets: 3,
  /** …and at least this long. */
  stalledMinMs: 15_000,
  /** Segment failures are counted over this window… */
  failureWindowMs: 60_000,
  /** …and alert from this many, when they are also this share of the segments asked for. */
  failures: 3,
  failureShare: 0.1,
  /** A rung's newest requests all failed, this many in a row. */
  rungFailuresInRow: 3,
  behindLiveS: 30,
  /** A diagnosis incident of severity error alerts while it is this recent. */
  incidentWindowMs: 60_000,
} as const;

/** How alerts are kept from flapping and from flooding notifications. */
export const ALERT_DAMPING = {
  /** An alert closes only once its condition has been absent for this many checks in a row. */
  clearTicks: 3,
  /** A condition that returns this soon after its alert closed reopens that alert, with the same id and no new notification. */
  reopenMs: 120_000,
  /** Notifications per alert kind: at most one in this time. */
  notifyEveryMs: 5 * 60_000,
  /** Rebuffering is one alert counting the stalls in this window, not one alert per stall. */
  rebufferWindowMs: 5 * 60_000,
  /** The full diagnosis behind error-incident alerts runs at most this often. */
  diagnoseEveryMs: 30_000,
} as const;

/** `start` and `end` are ms since the session started; `end` is missing while it lasts. `evidence`: request numbers. */
export type Alert = { id: string; kind: AlertKind; key: string; title: string; detail: string; start: number; end?: number; evidence: number[] };
/** One minute of a monitored run, kept when the raw rows would not be: requests, failures and bytes. */
export type MinuteSummary = { minute: number; requests: number; failed: number; bytes: number };
/** `since`/`until`: ms since the session started. `kinds`: the alert types turned on. */
export type MonitorState = { since: number; until?: number; kinds: AlertKind[]; minutes: MinuteSummary[] };
