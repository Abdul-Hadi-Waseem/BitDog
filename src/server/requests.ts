import PQueue from 'p-queue';
import type { BrowserContext, Request, Response } from 'playwright-core';
import type { RequestTiming, StreamRequest } from '../shared/capture.ts';
import { RequestRole } from '../shared/constants.ts';
import { serverAddress } from '../shared/packets.ts';
import { readCdn } from './cdn.ts';
import { hideSecrets } from './headers.ts';
import { Limits } from './config.ts';
import type { Recorder } from './recorder.ts';
import { readSegment } from './tracks.ts';


/** Records every request the page makes for the stream, and decodes each whole segment as it passes. */
export function watchRequests(context: BrowserContext, recorder: Recorder): void {
  const inits = new Map<string, Uint8Array>();
  const failed = (err: Error) => console.error(`BitDog could not record a request: ${err.message}`);
  // One at a time and in order: an init segment has to be held before the segments that need it.
  const queue = new PQueue({ concurrency: 1 });
  const record = (request: Request) => {
    queue.add(async () => {
      await recorder.settled();
      await add(request, recorder, inits);
    }).catch((err: Error) => {
      // The page closing while a request is read is normal; anything else is a fault worth seeing.
      if (!recorder.ended && !/closed|Target/.test(err.message)) failed(err);
    });
  };
  context.on('requestfinished', record);
  context.on('requestfailed', record);
}

type Row = Omit<StreamRequest, 'no'>;

async function add(request: Request, recorder: Recorder, inits: Map<string, Uint8Array>): Promise<void> {
  const url = request.url();
  const range = request.headers().range;
  // A playlist lists the address the player asked for; a redirect then answers from another.
  let first = request;
  for (let from = first.redirectedFrom(); from; from = first.redirectedFrom()) first = from;
  const role = recorder.roleOf(first.url(), request.method(), range) ?? recorder.roleOf(url, request.method(), range);
  if (!role || recorder.ended) return;
  const response = await request.response();
  // A service worker's fetch is reported again as the page's; the worker's own request has the real timing.
  if (response?.fromServiceWorker()) return;
  const timing = request.timing();
  const listed = recorder.listed(first.url(), range) ?? recorder.listed(url, range);
  const responseHeaders = (await response?.allHeaders()) ?? {};
  const record: Row = {
    at: Math.max(0, Math.round(timing.startTime - Date.parse(recorder.session.startedAt))), role, url, method: request.method(), status: response?.status(), error: request.failure()?.errorText,
    documentId: listed?.documentId, sequence: listed?.sequence, duration: listed?.duration, discontinuity: listed?.discontinuity,
    pdt: listed?.pdt, timing: readTiming(timing), cdn: readCdn(responseHeaders),
    requestHeaders: hideSecrets(await request.allHeaders()), responseHeaders: hideSecrets(responseHeaders),
  };
  let whole: Uint8Array | undefined;
  if (response) {
    const address = await response.serverAddr();
    record.server = address ? serverAddress(address.ipAddress, address.port) : undefined;
    record.cdn = readCdn(responseHeaders, record.server);
    record.protocol = await response.httpVersion();
    // Chrome reports a negative body size for a response it served from its own cache; the body length fills it in below.
    const size = (await request.sizes().catch(() => null))?.responseBodySize;
    record.bytes = size !== undefined && size > 0 ? size : undefined;
    if (role === RequestRole.Manifest || role === RequestRole.Playlist) record.text = await readText(response);
    if (role === RequestRole.Init || role === RequestRole.Segment) whole = await readBody(record, response, recorder, inits, listed);
  }
  // FFmpeg runs off the ordered queue; the recorder holds the row, and the rows after it, until it is done.
  recorder.addRequest(record, whole && record.tracks ? recorder.picture.check(whole, record.tracks) : undefined);
}

/** Decodes the segment's tracks into the record. Returns the whole segment when it decoded, for FFmpeg's picture checks. */
async function readBody(record: Row, response: Response, recorder: Recorder, inits: Map<string, Uint8Array>, listed: ReturnType<Recorder['listed']>): Promise<Uint8Array | undefined> {
  const { initUrl, encrypted } = listed ?? {};
  if (record.role === RequestRole.Part) return;
  if (!response.ok() || (record.bytes ?? 0) > Limits.segmentBytes) return;
  const body = await response.body().catch(() => null);
  if (!body) {
    Object.assign(record, { tracksError: 'Chrome did not keep the body of this response', tracksHidden: true });
    return;
  }
  record.bytes ||= body.length;
  record.head = body.subarray(0, Limits.headBytes).toString('base64');
  if (record.role === RequestRole.Init) {
    inits.set(initKey(record.url, record.requestHeaders.range), body);
    if (inits.size > Limits.inits) inits.delete(inits.keys().next().value!);
    return;
  }
  if (!listed) {
    Object.assign(record, { tracksError: 'No playlist BitDog has read lists this file, so its init segment is not known', tracksHidden: true });
    return;
  }
  const init = initUrl ? inits.get(initKey(initUrl)) : undefined;
  if (initUrl && !init) {
    Object.assign(record, { tracksError: 'The init segment was loaded before BitDog was watching', tracksHidden: true });
    return;
  }
  const whole = init ? Buffer.concat([init, body]) : body;
  try {
    record.tracks = await readSegment(whole);
    if (!record.tracks.length) record.tracksError = 'No audio or video was found in it';
  } catch (err) {
    record.tracksError = (err as Error).message;
  }
  if (record.tracksError && (encrypted || recorder.session.drmKeysAttached)) Object.assign(record, { tracksError: 'It is encrypted', tracksHidden: true });
  if (!record.tracksError && record.tracks?.length) return whole;
}

async function readText(response: Response): Promise<string | undefined> {
  const text = await response.text().catch(() => undefined);
  return text !== undefined && text.length <= Limits.textBytes ? text : undefined;
}

/** Chrome gives moments; what matters is how long each step took. */
function readTiming(t: ReturnType<Request['timing']>): RequestTiming {
  const step = (from: number, to: number) => (from >= 0 && to >= from ? Number((to - from).toFixed(1)) : undefined);
  return {
    dns: step(t.domainLookupStart, t.domainLookupEnd), connect: step(t.connectStart, t.connectEnd), tls: step(t.secureConnectionStart, t.connectEnd),
    firstByte: step(t.requestStart, t.responseStart), download: step(t.responseStart, t.responseEnd), total: step(0, t.responseEnd),
  };
}


/** Signed CDNs give the init segment a new token on every reload, while the player fetches it once. `url` may carry a range. */
function initKey(url: string, range?: string): string {
  const [address = url, listedRange] = url.split('#');
  return `${address.split('?')[0]}#${range ?? listedRange ?? ''}`;
}
