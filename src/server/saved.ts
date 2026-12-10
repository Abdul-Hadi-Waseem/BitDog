import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CaptureBatch } from '../shared/capture.ts';
import type { SavedSession, Session } from '../shared/session.ts';
import { CAPTURE_FILE, DOCUMENTS_FILE, SESSION_FILE, SESSIONS_FOLDER } from './config.ts';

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
      const { input, startedAt, endedAt, status, documents, incidents } = JSON.parse(readFileSync(join(root, id, SESSION_FILE), 'utf8')) as Session;
      return [{ id, url: input.url, startedAt, endedAt, status, documents: documents.length, incidents: incidents.length }];
    } catch {
      return [];
    }
  });
}

/** One saved session with everything it captured. Null when there is no such session. */
export function loadSaved(dataDir: string, id: string): { session: Session; capture: CaptureBatch } | null {
  // Only a name from the listing, so nothing outside the sessions folder can be read.
  if (!listSaved(dataDir).some((saved) => saved.id === id)) return null;
  const folder = join(dataDir, SESSIONS_FOLDER, id);
  const session = JSON.parse(readFileSync(join(folder, SESSION_FILE), 'utf8')) as Session;
  const lines = <T>(file: string): T[] => {
    try {
      return readFileSync(join(folder, file), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as T);
    } catch {
      return [];
    }
  };
  // The newest text of each media playlist; the session file holds them without it.
  const texts = new Map(lines<{ id: string; text: string }>(DOCUMENTS_FILE).map(({ id, text }) => [id, text]));
  session.documents.forEach((d) => { d.text = texts.get(d.id) ?? d.text; });
  const batches = lines<CaptureBatch>(CAPTURE_FILE);
  return { session, capture: { sessionId: id, requests: batches.flatMap((b) => b.requests), samples: batches.flatMap((b) => b.samples) } };
}
