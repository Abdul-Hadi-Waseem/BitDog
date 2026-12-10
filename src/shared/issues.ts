import type { StreamRequest } from './capture.ts';
import { RequestRole } from './constants.ts';
import type { Variant } from './hls.ts';
import { TrackKind } from './tracks.ts';

/** Anything closer than this counts as a match. */
const TOLERANCE = 0.1;
const SLOW_FIRST_BYTE_MS = 1000;

export const Severity = { Error: 'error', Warning: 'warning' } as const;
export type Severity = (typeof Severity)[keyof typeof Severity];
export type Issue = { name: string; severity: Severity; measured: string; expected: string; meaning: string };

/** The checks BitDog runs on one request. `variant` is what the manifest promised for its rung. */
export function findIssues(request: StreamRequest, variant: Variant | undefined): Issue[] {
  const { status, error, timing, duration, tracks = [], role } = request;
  const issues: Issue[] = [];
  const add = (severity: Severity, name: string, measured: string, expected: string, meaning: string) => issues.push({ severity, name, measured, expected, meaning });
  const differs = (a: number, b: number) => Math.abs(a - b) > b * TOLERANCE;

  if (error === 'net::ERR_ABORTED') return issues;
  if (error || (status ?? 0) >= 400) add(Severity.Error, 'Request failed', error ?? `HTTP ${status}`, 'HTTP 200', 'The player did not get this file.');
  // A low-latency server holds a blocking reload or a part open on purpose until it is ready.
  const heldOnPurpose = /[?&]_HLS_(msn|part)=/.test(request.url) || role === RequestRole.Part;
  if (!heldOnPurpose && (timing.firstByte ?? 0) > SLOW_FIRST_BYTE_MS) add(Severity.Warning, 'Slow first byte', `${Math.round(timing.firstByte!)} ms`, `under ${SLOW_FIRST_BYTE_MS} ms`, 'The server took long to start answering, often because the CDN had to ask the origin.');
  if (role !== RequestRole.Segment) return issues;
  if (duration && (timing.total ?? 0) > duration * 1000) add(Severity.Error, 'Slower than real time', `${(timing.total! / 1000).toFixed(2)} s`, `under ${Number(duration.toFixed(2))} s`, 'It took longer to download than to play, so the buffer shrinks.');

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
