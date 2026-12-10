import { useMemo } from 'react';
import { AV_LABEL, avOffsets, edgeSwitches, playlistChanges, type PlaylistChange, type PlaylistText } from '../../shared/changes.ts';
import { RequestRole } from '../../shared/constants.ts';
import { sessionQoe } from '../../shared/playback.ts';
import type { Session } from '../../shared/session.ts';
import { useLoadTexts, type TextCache } from '../playlistTexts.ts';
import type { Row } from '../rows.ts';
import { byNo } from '../../shared/capture.ts';

/**
 * Each playlist's last text, and the changes found so far, outside the view so a tab switch reads nothing again. A load
 * with the same text as an earlier one is fetched only when that earlier text is not the last one seen (A → B → A).
 */
const cache: TextCache & { last: Map<string, PlaylistText & { root: number }>; changes: PlaylistChange[] } = { session: '', read: new Set(), last: new Map(), changes: [] };

function addText(row: Row, text: string | undefined): void {
  const { request } = row;
  const id = request.documentId!;
  const last = cache.last.get(id);
  if (text === undefined) return;
  const now = { no: row.no, at: request.at, rung: row.rung || row.file, documentId: id, url: request.url, text, root: request.sameTextAs ?? row.no };
  if (last) cache.changes.push(...playlistChanges([last, now]));
  cache.last.set(id, now);
}
const reset = () => Object.assign(cache, { last: new Map(), changes: [] });
const changesNow = () => cache.changes.toSorted((a, b) => a.at - b.at);
const source = (row: Row) => {
  const same = row.request.sameTextAs;
  return same === undefined ? row.no : cache.last.get(row.request.documentId!)?.root === same ? undefined : same;
};

const time = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const DIFF_TONE = (line: string) => (line.startsWith('+') ? 'text-good' : line.startsWith('-') ? 'text-error' : line.startsWith('@@') ? 'text-muted' : '');

/** How the stream changed over the session: playlist texts, audio/video timestamps and the edges that answered. */
export function Changes({ session, rows }: { session: Session; rows: Row[] }) {
  const loads = useMemo(() => rows.filter((r) => (r.type === RequestRole.Playlist || r.type === RequestRole.Manifest) && r.request.documentId && typeof r.status === 'number' && r.status < 400), [rows]);
  const { value: changes, pending } = useLoadTexts(cache, session.id, loads, addText, reset, changesNow, source);
  const requests = useMemo(() => rows.map((r) => r.request), [rows]);
  const av = useMemo(() => avOffsets(requests, (r) => byNo(rows, r.no)?.rung ?? ''), [requests, rows]);
  const { switches, unsettled } = useMemo(() => edgeSwitches(requests.filter((r) => !r.fetchedBy), sessionQoe(session).stalls), [requests, session]);
  const playlists = new Set(loads.map((r) => r.request.documentId)).size;
  const kinds = [...new Set(changes.map((x) => x.kind))];
  return (
    <div className="h-full overflow-auto select-text">
      <p className="border-b border-line bg-bar px-3 py-1.5">
        {pending > 0 && <span className="text-muted">Reading {pending} of {loads.length} playlist loads… </span>}
        {changes.length
          ? <span className="text-warn">{changes.length} changes in {playlists} playlists: {kinds.join(', ')}.</span>
          : <span><span className="text-good">✓ No meaningful change</span> <span className="text-muted">in {loads.length} loads of {playlists} playlists (ladder, target duration, sequence, keys, init, tags, discontinuities, PDT, segment lengths, ad markers).</span></span>}
      </p>
      {changes.map((x, i) => (
        <details key={`${x.no} ${i}`} className="border-b border-line px-3 py-1">
          <summary className="cursor-default">
            <span className="text-muted">{time(x.at)} · {x.rung} · #{x.previousNo} → #{x.no} · </span><span className="font-semibold">{x.kind}</span>: {x.what}
          </summary>
          <p className="text-muted">{x.why}</p>
          <pre className="mt-1 max-h-80 overflow-auto font-mono text-[11px]">{x.diff.split('\n').map((line, n) => <div key={n} className={DIFF_TONE(line)}>{line || ' '}</div>)}</pre>
        </details>
      ))}
      <section aria-label="Audio/video timestamps" className="border-b border-line px-3 py-2">
        <h3 className="font-semibold">Audio/video timestamps</h3>
        <p className="text-muted">{AV_LABEL}: the first audio timestamp minus the first video timestamp of each segment that holds both.</p>
        {!av.points.length ? <p className="text-muted">No decoded segment held both audio and video (audio in its own playlist is not paired).</p> : (
          <ul className="pl-3">
            {[...Map.groupBy(av.points, (p) => p.rung)].map(([rung, list]) => (
              <li key={rung}>{rung || 'segments'}: {list.length} segments, from {Math.round(list[0]!.offset * 1000)} ms at sequence {list[0]!.sequence} to {Math.round(list.at(-1)!.offset * 1000)} ms at sequence {list.at(-1)!.sequence}</li>
            ))}
            {av.flags.map((f) => <li key={`${f.no} ${f.kind}`} className="text-warn">{time(f.at)} · {f.rung} · #{f.no}: {f.text}</li>)}
            {!av.flags.length && <li className="text-good">✓ No jump or steady drift between segments.</li>}
          </ul>
        )}
      </section>
      <section aria-label="Edge and POP switches" className="border-b border-line px-3 py-2">
        <h3 className="font-semibold">Edge, POP and CDN switches</h3>
        {!switches.length ? <p className="text-muted">No host changed CDN, location or server address over {requests.length.toLocaleString()} requests.</p> : (
          <ul className="pl-3">
            {switches.map((x) => (
              <li key={x.no} className={x.stall || x.missesAfter ? 'text-warn' : ''}>
                {time(x.at)} · {x.host} · #{x.previousNo} → #{x.no}: {x.kind} {x.from} → {x.to}
                {x.stall && `; a rebuffer began at ${time(x.stall.start)}`}{x.missesAfter > 0 && `; the next ${x.missesAfter} segments were cache MISS`}
              </li>
            ))}
          </ul>
        )}
        {unsettled.length > 0 && <p className="text-muted">The server address of {unsettled.join(', ')} alternated without settling (DNS round-robin, or IPv4 and IPv6 in turn): not counted as edge switches.</p>}
        <p className="text-muted">One machine sees one route: other viewers may be served by other edges.</p>
      </section>
    </div>
  );
}
