import { useEffect, useMemo, useRef, useState } from 'react';
import { AdFlag, adBreaks, adSegments, addLoad, type AdSegment, type Scte35 } from '../../shared/ads.ts';
import type { StreamRequest } from '../../shared/capture.ts';
import { Api, DocumentKind, RequestRole } from '../../shared/constants.ts';
import { rungName, type Stream } from '../../shared/streams.ts';
import { seconds } from '../format.ts';
import type { Row } from '../rows.ts';

const CONTEXT_URL = 'https://docs.aws.amazon.com/mediatailor/latest/ug/troubleshooting-ad-skipping-overview.html';
const HEADINGS = ['Rung', 'Starts', 'Planned', 'Actual', 'Return', 'Markers', 'SCTE-35', 'Flags (BitDog heuristics)'];
/** The table is drawn again after this many loads are read, not after each one. */
const READ_BATCH = 50;

/**
 * Parsed here from the texts the engine already serves, which needs no new endpoint. Each playlist keeps one timeline
 * with every segment once. It lives outside the view so a tab switch reads nothing again; only one session is kept.
 */
const cache = { session: '', read: new Set<number>(), timelines: new Map<string, Map<number, AdSegment>>() };

const scte35Text = (s: Scte35 | undefined) => (!s ? '' : s.error ? `unreadable: ${s.error}` : [
  s.command, s.eventId !== undefined && `event ${s.eventId}`, s.outOfNetwork !== undefined && (s.outOfNetwork ? 'out of network' : 'back to network'),
  s.breakDuration !== undefined && `break ${seconds(s.breakDuration)}`, s.segmentationTypeId !== undefined && `segmentation 0x${s.segmentationTypeId.toString(16)}${s.segmentation ? ` ${s.segmentation}` : ''}`,
].filter(Boolean).join(', '));

/** Ad breaks in every rung of the main stream, read from each distinct playlist text the capture holds. */
export function Ads({ session, stream, rows }: { session: string; stream: Stream | undefined; rows: Row[] }) {
  const playlists = useMemo(() => (!stream ? [] : stream.root.kind === DocumentKind.HlsMedia ? [{ url: stream.root.url, document: stream.root }] : stream.playlists), [stream]);
  // A playlist load with the same text as the one before adds nothing, so only changed texts are read.
  const loads = useMemo(() => {
    const ids = new Set(playlists.flatMap((p) => p.document?.id ?? []));
    return rows.filter((r) => (r.type === RequestRole.Playlist || r.type === RequestRole.Manifest) && ids.has(r.request.documentId ?? '') && r.request.sameTextAs === undefined && typeof r.status === 'number' && r.status < 400);
  }, [playlists, rows]);
  const timelines = useReadLoads(session, loads);
  const breaks = useMemo(() => adBreaks(playlists.flatMap((p) => (p.document ? [{
    name: rungName(p), segments: [...(timelines.get(p.document.id)?.values() ?? [])].sort((a, b) => a.sequence - b.sequence),
  }] : []))), [playlists, timelines]);
  if (!stream) return <p className="p-3 text-muted">No manifest has been read yet.</p>;
  const pending = loads.filter((r) => !cache.read.has(r.no)).length;
  const status = pending ? `Reading ${pending} of ${loads.length} playlist loads… ` : '';
  if (!breaks.length) return <p className="p-3 text-muted">{status}No ad markers (CUE-OUT, CUE-IN, DATERANGE with SCTE35, SCTE-35 tags) in the {loads.length} playlist texts read.</p>;
  return (
    <div className="h-full overflow-auto">
      <p className="border-b border-line px-3 py-1 text-muted">
        {status}{breaks.length} breaks. Actual is the sum of EXTINF from the OUT to the IN. Flags are BitDog’s own heuristics, not rules of a standard; for what they tend to cause, see AWS MediaTailor’s ad-skipping troubleshooting ({CONTEXT_URL}).
      </p>
      <table className="w-full border-collapse">
        <thead className="sticky top-0 bg-bar text-left text-muted">
          <tr>{HEADINGS.map((h) => <th key={h} className="border-b border-line px-2 py-1 font-medium">{h}</th>)}</tr>
        </thead>
        <tbody>
          {breaks.map((b) => (
            <tr key={`${b.rung} ${b.startSequence}`} className={b.flags.length ? 'row-warning' : ''}>
              <td className="px-2 py-1">{b.rung}</td>
              <td className="px-2 py-1 select-text">{b.startPdt === undefined ? '' : `${new Date(b.startPdt).toISOString()}, `}seq {b.startSequence}{b.startSeen ? '' : ' (joined mid-break)'}</td>
              <td className="px-2 py-1">{b.planned === undefined ? '' : seconds(b.planned)}</td>
              <td className="px-2 py-1">{seconds(b.actual)}</td>
              <td className="px-2 py-1">{b.closed ? 'CUE-IN' : 'not seen'}</td>
              <td className="px-2 py-1 select-text">{b.cues.map((c) => c.tag).join(', ')}</td>
              <td className="px-2 py-1 select-text">{scte35Text(b.scte35)}</td>
              <td className="px-2 py-1 text-warn">{b.flags.map((f) => (f === AdFlag.CrossRung ? `${f}: missing in ${b.missingIn.join(', ')}` : f)).join('; ')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Reads each load's text from the engine once, one at a time, into its playlist's timeline. Timelines by document id. */
function useReadLoads(session: string, loads: Row[]): Map<string, Map<number, AdSegment>> {
  const latest = useRef(loads);
  const loop = useRef<AbortController | null>(null);
  // Request numbers restart with each session.
  if (cache.session !== session) Object.assign(cache, { session, read: new Set(), timelines: new Map() });
  // A new outer map tells React the timelines grew; the timelines themselves are not copied.
  const [timelines, setTimelines] = useState(() => new Map(cache.timelines));
  const show = () => setTimelines(new Map(cache.timelines));
  useEffect(() => () => loop.current?.abort(), []);
  useEffect(() => {
    latest.current = loads;
    // One loop at a time: it picks up loads that arrive while it runs.
    if (loop.current && !loop.current.signal.aborted) return;
    const controller = (loop.current = new AbortController());
    void (async () => {
      let count = 0;
      const missing = () => latest.current.filter((r) => !cache.read.has(r.no));
      for (let batch = missing(); batch.length; batch = missing()) {
        for (const row of batch) {
          const response = await fetch(`${Api.requests}/${row.no}`, { signal: controller.signal }).catch(() => null);
          const text = response?.ok ? ((await response.json().catch(() => null)) as StreamRequest | null)?.text : undefined;
          if (controller.signal.aborted) return;
          const id = row.request.documentId ?? '';
          const timeline = cache.timelines.get(id) ?? new Map<number, AdSegment>();
          cache.timelines.set(id, timeline);
          addLoad(timeline, text ? adSegments(text) : []);
          cache.read.add(row.no);
          if (++count % READ_BATCH === 0) show();
        }
      }
      loop.current = null;
      show();
    })();
  }, [loads]);
  return timelines;
}
