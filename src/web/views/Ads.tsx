import { useMemo } from 'react';
import { AdFlag, adBreaks, adSegments, addLoad, type AdSegment, type Scte35 } from '../../shared/ads.ts';
import { DocumentKind, RequestRole } from '../../shared/constants.ts';
import { rungName, type Stream } from '../../shared/streams.ts';
import { seconds } from '../format.ts';
import { useLoadTexts, type TextCache } from '../playlistTexts.ts';
import type { Row } from '../rows.ts';

const CONTEXT_URL = 'https://docs.aws.amazon.com/mediatailor/latest/ug/troubleshooting-ad-skipping-overview.html';
const HEADINGS = ['Rung', 'Starts', 'Planned', 'Actual', 'Return', 'Markers', 'SCTE-35', 'Flags (BitDog heuristics)'];

/**
 * Parsed here from the texts the engine already serves, which needs no new endpoint. Each playlist keeps one timeline
 * with every segment once. It lives outside the view so a tab switch reads nothing again; only one session is kept.
 */
const cache: TextCache & { timelines: Map<string, Map<number, AdSegment>> } = { session: '', read: new Set(), timelines: new Map() };

/** Adds a load's segments to its playlist's timeline. */
function addText(row: Row, text: string | undefined): void {
  const id = row.request.documentId ?? '';
  const timeline = cache.timelines.get(id) ?? new Map<number, AdSegment>();
  cache.timelines.set(id, timeline);
  addLoad(timeline, text ? adSegments(text) : []);
}
const resetTimelines = () => { cache.timelines = new Map(); };
// A new outer map tells React the timelines grew; the timelines themselves are not copied.
const timelinesNow = () => new Map(cache.timelines);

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
  const { value: timelines, pending } = useLoadTexts(cache, session, loads, addText, resetTimelines, timelinesNow);
  const breaks = useMemo(() => adBreaks(playlists.flatMap((p) => (p.document ? [{
    name: rungName(p), segments: [...(timelines.get(p.document.id)?.values() ?? [])].sort((a, b) => a.sequence - b.sequence),
  }] : []))), [playlists, timelines]);
  if (!stream) return <p className="p-3 text-muted">No manifest has been read yet.</p>;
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
