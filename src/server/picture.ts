import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';
import PQueue from 'p-queue';
import type { SegmentTrack } from '../shared/capture.ts';
import { PictureSkip, type Picture, type PictureScores, type Span } from '../shared/picture.ts';
import { TrackKind } from '../shared/tracks.ts';
import { PictureLimits, QualityModel } from './config.ts';
import { hasQualityModel, qualityFilter, rgbFrames, scoreQuality } from './quality.ts';

const FFMPEG = 'ffmpeg';
/**
 * The bytes come in on stdin and only numbers come out: the null muxer writes nothing. blurdetect and blockdetect
 * print every sampled frame's score to stdout; black, freeze and silence print their spans to stderr.
 */
const ARGS = [
  '-hide_banner', '-nostats', '-threads', '1', '-i', 'pipe:0',
  '-vf', `fps=${PictureLimits.fps},blurdetect,blockdetect,blackdetect=d=${PictureLimits.minS},freezedetect=d=${PictureLimits.freezeS},metadata=print:file=-`,
  '-af', `silencedetect=d=${PictureLimits.minS}`, '-f', 'null', '-',
];
/** Raw 1080p RGB for the quality model, never more frames than a segment of `QualityModel.maxS` has. */
const qualityArgs = (portrait: boolean) => [
  '-v', 'error', '-threads', '1', '-i', 'pipe:0', '-vf', qualityFilter(portrait), '-frames:v', String(QualityModel.maxS * QualityModel.fps), '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
];

/** Where FFmpeg is: on the PATH, or where Homebrew puts it, since an app opened from the Finder has a short PATH. */
export function findFfmpeg(): string | undefined {
  return [...(process.env.PATH ?? '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin'].map((dir) => join(dir, FFMPEG)).find((path) => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** One per session: one FFmpeg at a time, a short wait list, and a budget for the whole session. */
export class PictureChecker {
  readonly #ffmpeg = findFfmpeg();
  readonly #queue = new PQueue({ concurrency: 1 });
  readonly #stopped = new AbortController();
  #checked = 0;

  /** When the capture ends: FFmpeg runs stop, and nothing more is checked. */
  stop(): void {
    this.#stopped.abort();
  }

  /**
   * Never throws: a failure is kept as the reason. `tracks`: the segment's, decoded; their length closes a span that
   * runs to the end. One deadline covers the wait and the work, since the recorder holds later rows behind this one.
   */
  check(bytes: Uint8Array, tracks: SegmentTrack[], deadlineMs: number = PictureLimits.deadlineMs): Promise<Picture> {
    const duration = Math.max(...tracks.map((t) => t.duration));
    const ffmpeg = this.#ffmpeg;
    if (this.#stopped.signal.aborted) return Promise.resolve({ skipped: PictureSkip.Ended });
    if (!ffmpeg) return Promise.resolve({ skipped: PictureSkip.NoFfmpeg });
    if (this.#checked >= PictureLimits.segments) return Promise.resolve({ skipped: PictureSkip.Budget });
    if (this.#queue.size >= PictureLimits.waiting) return Promise.resolve({ skipped: PictureSkip.Busy });
    this.#checked++;
    const signal = AbortSignal.any([this.#stopped.signal, AbortSignal.timeout(deadlineMs)]);
    return this.#queue.add(() => {
      signal.throwIfAborted();
      return scoreSegment(ffmpeg, bytes, tracks, duration, signal);
    }).catch((err: Error) => ({ skipped: this.#stopped.signal.aborted ? PictureSkip.Ended : signal.aborted ? PictureSkip.Late : `Not checked: ${err.message}` }));
  }
}

/** FFmpeg's scores, then the quality model's on video. The model's failure is kept beside the other scores. */
async function scoreSegment(ffmpeg: string, bytes: Uint8Array, tracks: SegmentTrack[], duration: number, signal: AbortSignal): Promise<PictureScores> {
  const scores = await scorePicture(ffmpeg, bytes, duration, signal);
  const video = tracks.find((t) => t.kind === TrackKind.Video);
  if (!video) return scores;
  if (!hasQualityModel()) return { ...scores, qualitySkipped: PictureSkip.NoModel };
  // A whole file rather than a segment: the model would take too long, so it is left unscored rather than half scored.
  if (duration > QualityModel.maxS) return { ...scores, qualitySkipped: PictureSkip.TooLong };
  const started = Date.now();
  const { child, done } = start(ffmpeg, qualityArgs((video.height ?? 0) > (video.width ?? 0)), bytes, signal);
  try {
    // One raw frame at a time travels through the pipe, and is let go once scored.
    const [quality] = await Promise.all([scoreQuality(rgbFrames(child.stdout), signal), done]);
    return { ...scores, quality, ms: scores.ms + Date.now() - started };
  } catch (err) {
    if (endedFirst(signal)) throw err;
    return { ...scores, qualitySkipped: signal.aborted ? PictureSkip.Late : `Not scored: ${(err as Error).message}` };
  } finally {
    child.kill();
  }
}

/** The capture ended, as against the check's own deadline passing. */
function endedFirst(signal: AbortSignal): boolean {
  return signal.aborted && (signal.reason as Error | undefined)?.name !== 'TimeoutError';
}

/** Runs FFmpeg on one whole segment (for fMP4, the init segment first) held in memory. */
export async function scorePicture(ffmpeg: string, bytes: Uint8Array, duration: number, signal?: AbortSignal): Promise<PictureScores> {
  const started = Date.now();
  const { child, done } = start(ffmpeg, ARGS, bytes, signal);
  let stdout = '';
  for await (const chunk of child.stdout.setEncoding('utf8')) stdout += chunk as string;
  const stderr = await done;
  // A flat frame, such as black, has no edges to measure: its blur is NaN, and it is left out of both means.
  const detailed = stdout.split(/^frame:/m).slice(1).map((frame) => ({ blur: metric(frame, 'blur'), block: metric(frame, 'block') })).filter((f) => Number.isFinite(f.blur));
  const mean = (values: number[]) => (values.length ? round(values.reduce((a, b) => a + b, 0) / values.length) : undefined);
  // Video is sampled: the last sampled frame stands for the rest of the segment. Sound is measured to the sample.
  const close = (t: number) => (t >= duration - 1 / PictureLimits.fps ? duration : t);
  const spans = (start: string, end: string, sampled: boolean): Span[] => {
    const ends = [...stderr.matchAll(new RegExp(`${end}:\\s*(\\S+)`, 'g'))].map((m) => Number(m[1]));
    // A span still open when the segment ends has no end line.
    return [...stderr.matchAll(new RegExp(`${start}:\\s*(\\S+)`, 'g'))].map((m, i) => {
      const last = ends[i] ?? duration;
      return [round(Math.max(0, Number(m[1]))), round(sampled ? close(last) : last)];
    });
  };
  return {
    frames: stdout.match(/^frame:/gm)?.length ?? 0, blur: mean(detailed.map((f) => f.blur)), block: mean(detailed.map((f) => f.block).filter(Number.isFinite)),
    black: spans('black_start', 'black_end', true), frozen: spans('freeze_start', 'freeze_end', true), silent: spans('silence_start', 'silence_end', false), ms: Date.now() - started,
  };
}

function metric(frame: string, name: string): number {
  return Number(new RegExp(`^lavfi\\.${name}=(\\S+)$`, 'm').exec(frame)?.[1]);
}

const round = (value: number) => Number(value.toFixed(3));

/** Starts FFmpeg with the bytes on stdin. `done` settles with stderr when it exits, or with its last error line. */
function start(ffmpeg: string, args: string[], bytes: Uint8Array, signal?: AbortSignal): { child: ChildProcessWithoutNullStreams; done: Promise<string> } {
  const child = spawn(ffmpeg, args, { signal });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  // FFmpeg stops reading when it gives up on the input, or once it has the frames it needs; its own message says why.
  child.stdin.on('error', () => {});
  const done = new Promise<string>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(stderr) : reject(new Error(stderr.trim().split('\n').at(-1) || `FFmpeg stopped with code ${code}`))));
  });
  // The caller awaits it; this only keeps a failure that comes first from being reported as unhandled.
  done.catch(() => {});
  child.stdin.end(bytes);
  return { child, done };
}
