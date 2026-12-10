import { useEffect, useReducer, useState } from 'react';
import type { CaptureBatch, PlayerSample, StreamRequest } from '../shared/capture.ts';
import { Api, CAPTURE_EVENT, REQUEST_WINDOW, type ThrottlePreset } from '../shared/constants.ts';
import type { SavedSession, Session } from '../shared/session.ts';

/** `connected` is false when the engine stopped answering. */
export type Live = { session: Session | null; requests: StreamRequest[]; samples: PlayerSample[]; captureOf: string | null; connected: boolean };
type Change = { session: Session | null } | { batch: CaptureBatch } | { connected: boolean };

const EMPTY: Live = { session: null, requests: [], samples: [], captureOf: null, connected: true };

function apply(live: Live, change: Change): Live {
  if ('session' in change) {
    const { session } = change;
    return session?.id === live.captureOf ? { ...live, session } : { ...live, session, requests: [], samples: [], captureOf: session?.id ?? null };
  }
  if ('batch' in change) {
    const { sessionId, requests, samples } = change.batch;
    // A batch that does not follow on from the newest request is the whole capture, sent again, for example on reopening.
    const same = sessionId === live.captureOf && (requests[0]?.no ?? Infinity) > (live.requests.at(-1)?.no ?? 0);
    // Only the newest requests are held, as in the engine; numbers keep counting, so older ones are still asked for by number.
    return { ...live, captureOf: sessionId, requests: (same ? [...live.requests, ...requests] : requests).slice(-REQUEST_WINDOW), samples: same ? [...live.samples, ...samples] : samples };
  }
  // A new connection sends everything again.
  return change.connected ? { ...live, connected: true, requests: [], samples: [] } : { ...live, connected: false };
}

/** The running session and everything captured in it, kept current by the engine. */
export function useSession(): Live {
  const [live, change] = useReducer(apply, EMPTY);
  useEffect(() => {
    const events = new EventSource(Api.events);
    events.onopen = () => change({ connected: true });
    events.onerror = () => change({ connected: false });
    events.onmessage = (event: MessageEvent<string>) => change({ session: JSON.parse(event.data) as Session | null });
    events.addEventListener(CAPTURE_EVENT, (event: MessageEvent<string>) => change({ batch: JSON.parse(event.data) as CaptureBatch }));
    return () => events.close();
  }, []);
  return live;
}

/** Fetches JSON from the engine when `path` changes; undefined until it arrives, or when `path` is null. */
export function useFetched<T>(path: string | null): T | undefined {
  const [result, setResult] = useState<{ path: string; value: T }>();
  useEffect(() => {
    if (!path) return;
    let current = true;
    void fetch(path).then(async (response) => {
      if (current && response.ok) setResult({ path, value: (await response.json()) as T });
    }).catch(() => {});
    return () => { current = false; };
  }, [path]);
  return result?.path === path ? result.value : undefined;
}

/** Returns what went wrong, or null. */
export async function openUrl(url: string, headers: Record<string, string> = {}, keepSignedIn = false): Promise<string | null> {
  return send({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, headers, keepSignedIn }) });
}

export async function openSaved(id: string): Promise<string | null> {
  return send({ method: 'POST' }, `${Api.saved}/${encodeURIComponent(id)}`);
}

export async function listSaved(): Promise<SavedSession[]> {
  const response = await fetch(Api.saved);
  return response.ok ? ((await response.json()) as SavedSession[]) : [];
}

/** A preset by name, or a custom limit. Returns what went wrong, or null. */
export async function setThrottle(body: { preset: ThrottlePreset } | { mbps: number; latencyMs: number }): Promise<string | null> {
  return send({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, Api.throttle);
}

/** The report of the session on screen, or of a saved one. */
export function reportUrl(savedId?: string): string {
  return savedId ? `${Api.saved}/${encodeURIComponent(savedId)}/report` : Api.report;
}

export async function stopSession(): Promise<string | null> {
  return send({ method: 'DELETE' });
}

async function send(init: RequestInit, path: string = Api.session): Promise<string | null> {
  try {
    const response = await fetch(path, init);
    return response.ok ? null : ((await response.json()) as { message: string }).message;
  } catch {
    return 'BitDog’s engine is not answering. Quit BitDog and open it again.';
  }
}
