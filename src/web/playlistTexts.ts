import { useEffect, useRef, useState } from 'react';
import type { StreamRequest } from '../shared/capture.ts';
import { Api } from '../shared/constants.ts';
import type { Row } from './rows.ts';

/** The view is drawn again after this many loads are read, not after each one. */
const READ_BATCH = 50;

/** Which loads a view has read, kept outside the view so a tab switch reads nothing again. Only one session is kept. */
export type TextCache = { session: string; read: Set<number> };

/**
 * Reads each load's text from the engine once, one at a time and in order, and hands it to `consume`. `source` names the
 * request whose text to fetch (by default the load itself), or `undefined` when no fetch is needed. `reset` clears the
 * view's own results when the session changes. Returns `snapshot()` of those results, taken again as texts arrive, and how
 * many loads are unread.
 */
export function useLoadTexts<T>(
  cache: TextCache, session: string, loads: Row[], consume: (row: Row, text: string | undefined) => void, reset: () => void, snapshot: () => T,
  source: (row: Row) => number | undefined = (row) => row.no,
): { value: T; pending: number } {
  const latest = useRef({ loads, consume, source, snapshot });
  const loop = useRef<AbortController | null>(null);
  // Request numbers restart with each session.
  if (cache.session !== session) {
    Object.assign(cache, { session, read: new Set() });
    reset();
  }
  const [value, setValue] = useState(snapshot);
  const show = () => setValue(latest.current.snapshot());
  useEffect(() => () => loop.current?.abort(), []);
  useEffect(() => {
    latest.current = { loads, consume, source, snapshot };
  });
  useEffect(() => {
    // One loop at a time: it picks up loads that arrive while it runs.
    if (loop.current && !loop.current.signal.aborted) return;
    const controller = (loop.current = new AbortController());
    void (async () => {
      let count = 0;
      const missing = () => latest.current.loads.filter((r) => !cache.read.has(r.no));
      for (let batch = missing(); batch.length; batch = missing()) {
        for (const row of batch) {
          const no = latest.current.source(row);
          const response = no === undefined ? null : await fetch(`${Api.requests}/${no}`, { signal: controller.signal }).catch(() => null);
          const text = response?.ok ? ((await response.json().catch(() => null)) as StreamRequest | null)?.text : undefined;
          if (controller.signal.aborted) return;
          latest.current.consume(row, text);
          cache.read.add(row.no);
          if (++count % READ_BATCH === 0) show();
        }
      }
      loop.current = null;
      show();
    })();
  }, [loads, cache.read]);
  return { value, pending: loads.filter((r) => !cache.read.has(r.no)).length };
}
