import { useMemo } from 'react';
import { SpecStatus, specChecks, type SpecCheck } from '../../shared/spec.ts';
import { specInputs } from '../../shared/specRungs.ts';
import type { Stream } from '../../shared/streams.ts';
import type { Row } from '../rows.ts';

const SPEC_URL = 'https://developer.apple.com/documentation/http-live-streaming/hls-authoring-specification-for-apple-devices';
const MARK: Readonly<Record<SpecStatus, string>> = { [SpecStatus.Pass]: '✓', [SpecStatus.Fail]: '✗', [SpecStatus.Unknown]: '…' };
const COLOUR: Readonly<Record<SpecStatus, string>> = { [SpecStatus.Pass]: 'text-good', [SpecStatus.Fail]: 'text-error', [SpecStatus.Unknown]: 'text-muted' };

/** The main stream against Apple's HLS authoring rules, as far as the capture so far can tell. */
export function Spec({ stream, rows }: { stream: Stream | undefined; rows: Row[] }) {
  const checks = useMemo(() => (stream ? checksOf(stream, rows) : []), [stream, rows]);
  if (!stream) return <p className="p-3 text-muted">No manifest has been read yet.</p>;
  const failing = checks.filter((c) => c.status === SpecStatus.Fail);
  return (
    <div className="h-full overflow-auto">
      <p className="border-b border-line px-3 py-1 text-muted">
        {failing.length ? <span className="text-error">{failing.length} of {checks.length} rules broken. </span> : `${checks.length} rules checked. `}
        Item numbers refer to Apple’s HLS Authoring Specification for Apple Devices ({SPEC_URL}). Bitrate rules are measured from captured segments, so they firm up as the capture runs.
      </p>
      <table className="w-full border-collapse">
        <thead className="sticky top-0 bg-bar text-left text-muted">
          <tr>{['', 'Level', 'Item', 'Rule', 'What was found'].map((h) => <th key={h} className="border-b border-line px-2 py-1 font-medium">{h}</th>)}</tr>
        </thead>
        <tbody>
          {checks.map((c) => (
            <tr key={c.source + c.rule} className={c.status === SpecStatus.Fail ? 'row-error' : ''}>
              <td className={`w-6 px-2 py-1 text-center ${COLOUR[c.status]}`} title={c.status}>{MARK[c.status]}</td>
              <td className="w-16 px-2 py-1">{c.level}</td>
              <td className="w-12 px-2 py-1 text-muted">{c.source}</td>
              <td className="px-2 py-1">{c.rule}</td>
              <td className="px-2 py-1 select-text">{c.status === SpecStatus.Unknown ? 'Not measured yet' : c.detail || 'All rungs pass'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function checksOf(stream: Stream, rows: Row[]): SpecCheck[] {
  const { master, rungs } = specInputs(stream, rows.map((r) => r.request));
  return specChecks(master, rungs);
}
