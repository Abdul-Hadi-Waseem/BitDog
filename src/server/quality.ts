import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import type { InferenceSession } from 'onnxruntime-node';
import { QualityModel } from './config.ts';

const { width: W, height: H } = QualityModel;
const PLANE = W * H;
/** One frame as FFmpeg's raw RGB gives it: 6,220,800 bytes. */
export const QUALITY_FRAME_BYTES = PLANE * 3;
/** FFmpeg's filters for the model's input: one frame a second, at 1080p. A portrait picture is turned first. */
export const qualityFilter = (portrait: boolean) => `${portrait ? 'transpose=2,' : ''}fps=${QualityModel.fps}:start_time=0:round=up,scale=w=${W}:h=${H}:flags=bicubic,format=rgb24`;

export function hasQualityModel(): boolean {
  return existsSync(QualityModel.file);
}

/** Loaded once per BitDog, on the first segment to score, so a session that never scores pays nothing. */
let loaded: Promise<{ ort: typeof import('onnxruntime-node'); session: InferenceSession }> | undefined;
function model() {
  loaded ??= (async () => {
    const ort = await import('onnxruntime-node');
    // Errors only: CoreML's notes on which nodes it runs are expected and would print on every start.
    const session = await ort.InferenceSession.create(QualityModel.file, { executionProviders: [{ name: 'coreml', coreMlFlags: QualityModel.coreMlFlags }, 'cpu'], logSeverityLevel: 3 });
    return { ort, session };
  })();
  // A failed load is tried again on the next segment, for example after the model is downloaded again.
  loaded.catch(() => (loaded = undefined));
  return loaded;
}

/** One frame of FFmpeg's interleaved RGB bytes, at `offset`, as the model's planar input in [-1, 1]. */
export function toChw(raw: Uint8Array, offset: number, out: Float32Array): Float32Array {
  for (let i = 0; i < PLANE; i++) {
    const p = offset + 3 * i;
    out[i] = raw[p]! / 127.5 - 1;
    out[PLANE + i] = raw[p + 1]! / 127.5 - 1;
    out[2 * PLANE + i] = raw[p + 2]! / 127.5 - 1;
  }
  return out;
}

/**
 * FFmpeg's raw RGB output cut into whole frames. One buffer is reused: each frame is only valid until the next is
 * asked for, so at most one frame is held whatever the length of the input. A partial frame at the end is dropped.
 */
export async function* rgbFrames(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const frame = new Uint8Array(QUALITY_FRAME_BYTES);
  let filled = 0;
  for await (const chunk of chunks) {
    for (let used = 0; used < chunk.length;) {
      const n = Math.min(chunk.length - used, QUALITY_FRAME_BYTES - filled);
      frame.set(chunk.subarray(used, used + n), filled);
      filled += n;
      used += n;
      if (filled === QUALITY_FRAME_BYTES) {
        yield frame;
        filled = 0;
      }
    }
  }
}

/** The mean score over the frames, scored as they arrive. Throws when there is none, the model gives no number, or `signal` aborts. */
export async function scoreQuality(frames: AsyncIterable<Uint8Array>, signal?: AbortSignal): Promise<number> {
  const { ort, session } = await model();
  const input = new Float32Array(QUALITY_FRAME_BYTES);
  let sum = 0;
  let count = 0;
  for await (const frame of frames) {
    signal?.throwIfAborted();
    const { score } = await session.run({ frames: new ort.Tensor('float32', toChw(frame, 0, input), [1, 1, 3, H, W]) });
    sum += Number(score?.data[0]);
    count++;
  }
  if (!count) throw new Error('FFmpeg gave no frame to score');
  if (!Number.isFinite(sum)) throw new Error('The quality model gave no score');
  return Number((sum / count).toFixed(3));
}

/** Downloads the model beside the sessions, and keeps it only when its SHA-256 matches. */
export async function downloadQualityModel(progress: (text: string) => void): Promise<void> {
  const response = await fetch(QualityModel.url);
  if (!response.ok || !response.body) throw new Error(`The download failed: HTTP ${response.status}`);
  const total = Number(response.headers.get('content-length')) || 0;
  const part = `${QualityModel.file}.part`;
  const hash = createHash('sha256');
  let received = 0;
  mkdirSync(dirname(part), { recursive: true });
  try {
    await pipeline(Readable.fromWeb(response.body as ReadableStream<Uint8Array>), async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        hash.update(chunk);
        received += chunk.length;
        progress(`Downloading the quality model: ${Math.round(received / 1e6)}${total ? ` of ${Math.round(total / 1e6)}` : ''} MB`);
        yield chunk;
      }
    }, createWriteStream(part));
    if (hash.digest('hex') !== QualityModel.sha256) throw new Error('The downloaded model does not match its SHA-256, so it was thrown away');
    renameSync(part, QualityModel.file);
  } finally {
    rmSync(part, { force: true });
  }
}
