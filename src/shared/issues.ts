import { WebVttParser, type TimestampMap } from '@svta/cml-webvtt';
import type { StreamRequest } from './capture.ts';
import { RequestRole, type ThrottleChange } from './constants.ts';
import type { Variant } from './hls.ts';
import { TrackKind } from './tracks.ts';

/** Anything closer than this counts as a match. */
const TOLERANCE = 0.1;
const SLOW_FIRST_BYTE_MS = 1000;

/** Info: something worth knowing that is no fault, such as BitDog's own injected faults. */
export const Severity = { Error: 'error', Warning: 'warning', Info: 'info' } as const;
export type Severity = (typeof Severity)[keyof typeof Severity];
export type Issue = { name: string; severity: Severity; measured: string; expected: string; meaning: string };

/** The network limit BitDog itself had set at `at` (ms since the session started); undefined when there was none. */
export function limitAt(throttle: ThrottleChange[] | undefined, at: number): string | undefined {
  const last = throttle?.findLast((change) => change.at <= at);
  return last?.limit ? last.name : undefined;
}

export const limitNote = (limit: string) => ` while BitDog limited the network to ${limit}`;
export const INJECTED_NOTE = ' (injected by BitDog)';

/** A finding a slow network alone can cause: under BitDog's own limit it says so and is only a warning. */
export function underLimit<T extends { severity: Severity; measured: string }>(finding: T, limit: string | undefined): T {
  return limit ? { ...finding, severity: Severity.Warning, measured: finding.measured + limitNote(limit) } : finding;
}

/** The checks BitDog runs on one request. `variant` is what the manifest promised for its rung; `throttle` is the session's network limits. */
export function findIssues(request: StreamRequest, variant: Variant | undefined, throttle?: ThrottleChange[]): Issue[] {
  const { status, error, timing, duration, tracks = [], role } = request;
  const issues: Issue[] = [];
  // BitDog's own fault injection changed this request: whatever it shows is a test fault, only a warning, and says so.
  const push = (issue: Issue) => issues.push(request.injected ? { ...issue, severity: Severity.Warning, measured: issue.measured + INJECTED_NOTE } : issue);
  const add = (severity: Severity, name: string, measured: string, expected: string, meaning: string) => push({ severity, name, measured, expected, meaning });
  const limit = limitAt(throttle, request.at);
  const slow = (severity: Severity, name: string, measured: string, expected: string, meaning: string) => push(underLimit({ severity, name, measured, expected, meaning }, limit));
  const differs = (a: number, b: number) => Math.abs(a - b) > b * TOLERANCE;

  if (error === 'net::ERR_ABORTED') return issues;
  if (error || (status ?? 0) >= 400) add(Severity.Error, 'Request failed', error ?? `HTTP ${status}`, 'HTTP 200', 'The player did not get this file.');
  // A low-latency server holds a blocking reload or a part open on purpose until it is ready.
  const heldOnPurpose = /[?&]_HLS_(msn|part)=/.test(request.url) || role === RequestRole.Part;
  if (!heldOnPurpose && (timing.firstByte ?? 0) > SLOW_FIRST_BYTE_MS) slow(Severity.Warning, 'Slow first byte', `${Math.round(timing.firstByte!)} ms`, `under ${SLOW_FIRST_BYTE_MS} ms`, 'The server took long to start answering, often because the CDN had to ask the origin.');
  if (role !== RequestRole.Segment) return issues;
  if (duration && (timing.total ?? 0) > duration * 1000) slow(Severity.Error, 'Slower than real time', `${(timing.total! / 1000).toFixed(2)} s`, `under ${Number(duration.toFixed(2))} s`, 'It took longer to download than to play, so the buffer shrinks.');

  // Subtitles hold no audio or video to decode: their one check is the header that ties cue times to the video.
  const timestampMap = request.head === undefined ? undefined : timestampMapOf(request.head);
  if (timestampMap === null) add(Severity.Warning, 'No X-TIMESTAMP-MAP', 'none in the WebVTT header', 'X-TIMESTAMP-MAP=LOCAL:…,MPEGTS:…', 'RFC 8216 3.5: without it the client must assume cue time 0 is MPEG-2 time 0, so subtitles can drift from the video.');
  if (timestampMap !== undefined) return issues;

  if (request.tracksError && !request.tracksHidden && status === 200) add(Severity.Error, 'Cannot be decoded', request.tracksError, 'audio or video', 'The file arrived but holds no readable media, so players stall or skip here.');

  const video = tracks.find((t) => t.kind === TrackKind.Video);
  const longest = video ?? tracks[0];
  // The last segment of a track can be a single audio frame, too short to measure.
  if (duration && longest && longest.packets > 2 && differs(longest.duration, duration)) add(Severity.Warning, 'Duration differs', `${longest.duration} s`, `${duration} s in EXTINF`, 'The playlist states the wrong length, which upsets seeking and live timing.');
  if (!video) return issues;
  if (!video.startsWithKeyframe) add(Severity.Error, 'No keyframe at the start', `${video.keyframes?.[0] ?? 'none'}`, 'keyframe first', 'A player cannot start or change quality cleanly on this segment.');
  if (variant?.height && (video.height !== variant.height || video.width !== variant.width)) add(Severity.Warning, 'Resolution differs', `${video.width}×${video.height}`, `${variant.width}×${variant.height}`, 'The manifest promises another picture size.');
  if (variant?.fps && video.fps && differs(video.fps, variant.fps)) add(Severity.Warning, 'Frame rate differs', `${video.fps} fps`, `${variant.fps} fps`, 'The manifest promises another frame rate.');
  if (variant?.bandwidth && video.kbps * 1000 > variant.bandwidth * (1 + TOLERANCE)) add(Severity.Warning, 'Above the declared bitrate', `${video.kbps} kbps`, `${Math.round(variant.bandwidth / 1000)} kbps peak`, 'Players choose a rung by its declared bitrate, so they may pick one the connection cannot carry.');
  return issues;
}

/** The X-TIMESTAMP-MAP of a WebVTT body (`head` is base64): null when the WebVTT header has none, undefined when it is not WebVTT. */
export function timestampMapOf(head: string): TimestampMap | null | undefined {
  const text = new TextDecoder().decode(Uint8Array.from(atob(head), (c) => c.charCodeAt(0)));
  if (!text.startsWith('WEBVTT')) return undefined;
  let map: TimestampMap | null = null;
  const parser = new WebVttParser();
  parser.ontimestampmap = (found) => (map = found);
  // Only the start of the body is kept, so the cut-off end is not flushed: the header is all that is needed.
  parser.parse(text);
  return map;
}
