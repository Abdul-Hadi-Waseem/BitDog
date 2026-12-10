import { closeSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { byNo, type CaptureBatch, type PlayerSample, type StreamRequest } from '../shared/capture.ts';
import { REQUEST_WINDOW } from '../shared/constants.ts';
import type { SavedSession, Session } from '../shared/session.ts';
import { CAPTURE_FILE, DOCUMENTS_FILE, READ_CHUNK_BYTES, SESSION_FILE, SESSIONS_FOLDER } from './config.ts';

/** Every session on this machine, newest first. A folder that can't be read is left out. */
export function listSaved(dataDir: string): SavedSession[] {
  const root = join(dataDir, SESSIONS_FOLDER);
  const folders = (() => {
    try {
      return readdirSync(root);
    } catch {
      return [];
    }
  })();
  return folders.toSorted().toReversed().flatMap((id) => {
    try {
      const { input, startedAt, endedAt, status, documents, incidents, imported } = JSON.parse(readFileSync(join(root, id, SESSION_FILE), 'utf8')) as Session;
      return [{ id, url: input.url, startedAt, endedAt, status, documents: documents.length, incidents: incidents.length, imported }];
    } catch {
      return [];
    }
  });
}

/** A saved session: the newest `REQUEST_WINDOW` requests in memory, `total` in the file, `request` for any of them. */
export type Saved = { session: Session; capture: CaptureBatch; total: number; request: (no: number) => StreamRequest | undefined };

/** Each line of a file with where it starts, read a chunk at a time so a large file never sits in memory whole. */
function* fileLines(file: string): Generator<{ line: string; offset: number; bytes: number }> {
  const fd = openSync(file, 'r');
  try {
    const chunk = Buffer.alloc(READ_CHUNK_BYTES);
    let rest = Buffer.alloc(0);
    let offset = 0;
    for (let read; (read = readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
      let data = Buffer.concat([rest, chunk.subarray(0, read)]);
      for (let end; (end = data.indexOf(0x0a)) >= 0; data = data.subarray(end + 1)) {
        yield { line: data.subarray(0, end).toString('utf8'), offset, bytes: end + 1 };
        offset += end + 1;
      }
      rest = Buffer.from(data);
    }
    if (rest.length) yield { line: rest.toString('utf8'), offset, bytes: rest.length };
  } finally {
    closeSync(fd);
  }
}

/** One saved session, its newest requests and every sample. Null when there is no such session. */
export function loadSaved(dataDir: string, id: string): Saved | null {
  // Only a name from the listing, so nothing outside the sessions folder can be read.
  if (!listSaved(dataDir).some((saved) => saved.id === id)) return null;
  const folder = join(dataDir, SESSIONS_FOLDER, id);
  const session = JSON.parse(readFileSync(join(folder, SESSION_FILE), 'utf8')) as Session;
  const lines = function* <T>(file: string): Generator<T & { offset: number; bytes: number }> {
    try {
      for (const { line, offset, bytes } of fileLines(join(folder, file))) if (line) yield { ...(JSON.parse(line) as T), offset, bytes };
    } catch {
      // A missing or damaged file holds nothing more.
    }
  };
  // The newest text of each media playlist; the session file holds them without it.
  const texts = new Map<string, string>();
  for (const { id: doc, text } of lines<{ id: string; text: string }>(DOCUMENTS_FILE)) texts.set(doc, text);
  session.documents.forEach((d) => { d.text = texts.get(d.id) ?? d.text; });
  // Where each batch starts, as the recorder keeps it, to read an older request back.
  const batches: { first: number; offset: number; bytes: number }[] = [];
  const requests: StreamRequest[] = [];
  const samples: PlayerSample[] = [];
  let total = 0;
  for (const { requests: r, samples: s, offset, bytes } of lines<CaptureBatch>(CAPTURE_FILE)) {
    if (r[0]) batches.push({ first: r[0].no, offset, bytes });
    total += r.length;
    requests.push(...r);
    samples.push(...s);
    if (requests.length > 2 * REQUEST_WINDOW) requests.splice(0, requests.length - REQUEST_WINDOW);
  }
  requests.splice(0, requests.length - REQUEST_WINDOW);
  const at = (no: number): StreamRequest | undefined => {
    const found = byNo(requests, no);
    const batch = found ? undefined : batches.findLast((b) => b.first <= no);
    if (!batch) return found;
    const line = Buffer.alloc(batch.bytes);
    const fd = openSync(join(folder, CAPTURE_FILE), 'r');
    try {
      readSync(fd, line, 0, batch.bytes, batch.offset);
      return byNo((JSON.parse(line.toString()) as CaptureBatch).requests, no);
    } catch {
      return undefined;
    } finally {
      closeSync(fd);
    }
  };
  const request = (no: number) => {
    const found = at(no);
    return found?.sameTextAs ? { ...found, text: at(found.sameTextAs)?.text } : found;
  };
  return { session, capture: { sessionId: id, requests, samples }, total, request };
}
