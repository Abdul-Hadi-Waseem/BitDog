import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StillFrame, StillReason } from '../shared/stills.ts';
import type { Recorder } from './recorder.ts';

/**
 * Stills of the page's own video, for recognising what the viewer saw: at most one a second, 320 px wide, and only
 * the newest is held. Kept stills are sparse (a stall start or a quality switch) and capped per session, so neither
 * could ever be played back as video.
 */
export const Still = { widthPx: 320, quality: 60, kept: 50, folder: 'stills' } as const;

/** The newest still of the capture running now. One capture runs at a time. */
let latest: { sessionId: string; at: number; jpeg: Buffer } | undefined;

export const latestStill = (sessionId: string) => (latest?.sessionId === sessionId ? latest : undefined);

/** Holds `jpeg` as the newest still, and keeps it beside the session when `reason` says it marks an event. */
export function addStill(recorder: Recorder, jpeg: Buffer, height: number, reason?: StillReason): void {
  if (recorder.ended) return;
  const { session } = recorder;
  const at = Date.now() - Date.parse(session.startedAt);
  latest = { sessionId: session.id, at, jpeg };
  const stills = (session.stills ??= []);
  if (!reason || stills.length >= Still.kept) return;
  const still: StillFrame = { at, reason, file: `${at}-${reason}.jpg`, height };
  try {
    const folder = join(recorder.folder, Still.folder);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, still.file), jpeg, { mode: 0o600 });
    // Saved with the session's next write: the player's events that caused it make one.
    stills.push(still);
  } catch {
    // A full disk: the still is only missing from the session.
  }
}
