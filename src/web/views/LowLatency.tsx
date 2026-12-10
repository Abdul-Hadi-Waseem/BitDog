import { useMemo, type ReactNode } from 'react';
import { LL_SPEC_URL, lowLatencyReport } from '../../shared/lowLatency.ts';
import { SpecStatus } from '../../shared/spec.ts';
import { ms } from '../format.ts';
import type { Row } from '../rows.ts';

/** Lists keep the newest entries only: a low-latency player reloads several times a second. */
const SHOWN = 500;
const MARK: Readonly<Record<SpecStatus, string>> = { [SpecStatus.Pass]: '✓', [SpecStatus.Fail]: '✗', [SpecStatus.Unknown]: '…' };

/** Low-latency HLS: blocking reloads, parts and preload hints as the server answered them, and the playlist rules of RFC 8216bis. */
export function LowLatency({ rows }: { rows: Row[] }) {
  const report = useMemo(() => lowLatencyReport(rows.map((r) => r.request)), [rows]);
  const byNo = useMemo(() => new Map(rows.map((r) => [r.no, r])), [rows]);
  if (!report.loads.length) return <p className="p-3 text-muted">This stream is not low-latency: no playlist load had EXT-X-PART-INF or EXT-X-SERVER-CONTROL.</p>;
  const rung = (no: number) => byNo.get(no)?.rung || 'playlist';
  const time = (no: number) => byNo.get(no)?.time.toFixed(3) ?? '';
  const blocking = report.loads.filter((l) => l.asked);
  const missed = blocking.filter((l) => l.contained === false).length;
  return (
    <div className="h-full overflow-auto">
      <p className="border-b border-line px-3 py-1 text-muted">
        {report.loads.length.toLocaleString()} low-latency playlist loads, {blocking.length.toLocaleString()} of them blocking reloads
        {missed > 0 && <span className="text-error">, {missed} answered without the segment or part asked for</span>}. Sections refer to RFC 8216bis ({LL_SPEC_URL}).
      </p>
      <Table head={['', 'Level', 'Section', 'Rule', 'What was found']} rows={report.checks.map((c) => [
        <span key="mark" className={c.status === SpecStatus.Fail ? 'text-error' : c.status === SpecStatus.Pass ? 'text-good' : 'text-muted'}>{MARK[c.status]}</span>,
        c.level, c.source, c.rule, c.status === SpecStatus.Fail ? c.detail : c.status === SpecStatus.Pass ? 'All playlists pass' : 'Not measured yet',
      ])} />
      <Title>Blocking reloads (_HLS_msn, _HLS_part). Held: time to first byte. Section 6.2.5.2: the server must hold the answer until it lists what was asked.</Title>
      <Table head={['No.', 'Time', 'Rung', 'Asked', 'Held', 'Newest part', 'Has it', 'Status']} rows={blocking.slice(-SHOWN).map(({ request: r, asked, heldMs, contained }) => [
        r.no, time(r.no), rung(r.no), `${asked!.msn}${asked!.part === undefined ? '' : `.${asked!.part}`}`, ms(heldMs),
        r.facts?.lowLatency?.lastPart ? `${r.facts.lowLatency.lastPart.msn}.${r.facts.lowLatency.lastPart.part}` : '',
        contained === undefined ? '' : <span className={contained ? 'text-good' : 'text-error'}>{contained ? 'yes' : 'no'}</span>, r.status ?? r.error ?? '',
      ])} />
      <Title>Preload hints (EXT-X-PRELOAD-HINT): was the hinted part requested, and how long after the playlist did it arrive.</Title>
      <Table head={['Announced by', 'Rung', 'Hinted part', 'Fetched by', 'Arrived after']} rows={report.hints.slice(-SHOWN).map((h) => [
        h.announcedBy.no, rung(h.announcedBy.no), h.url.split('/').at(-1), h.fetchedBy?.no ?? <span className="text-warn">not requested</span>, ms(h.arrivedAfterMs),
      ])} />
      <Title>Parts. Download beyond PART-TARGET is a BitDog heuristic, not a spec rule: such a part arrives slower than it plays.</Title>
      <Table head={['No.', 'Time', 'Rung', 'Part', 'First byte', 'Download', 'PART-TARGET']} rows={report.parts.slice(-SHOWN).map(({ request: r, partTarget }) => [
        r.no, time(r.no), rung(r.no), r.url.split('/').at(-1), ms(r.timing.firstByte),
        <span key="download" className={partTarget && (r.timing.download ?? 0) > partTarget * 1000 ? 'text-warn' : ''}>{ms(r.timing.download)}</span>, partTarget === undefined ? '' : `${partTarget} s`,
      ])} />
    </div>
  );
}

function Title({ children }: { children: ReactNode }) {
  return <p className="border-y border-line bg-bar px-3 py-1 text-muted">{children}</p>;
}

function Table({ head, rows }: { head: string[]; rows: ReactNode[][] }) {
  return (
    <table className="w-full border-collapse">
      <thead className="text-left text-muted">
        <tr>{head.map((h) => <th key={h} className="border-b border-line px-2 py-1 font-medium">{h}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((cells, i) => <tr key={i}>{cells.map((cell, j) => <td key={j} className="px-2 py-1 select-text">{cell}</td>)}</tr>)}
      </tbody>
    </table>
  );
}
