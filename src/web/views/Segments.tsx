import { useVirtualizer } from '@tanstack/react-virtual';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ToggleButton, ToggleButtonGroup } from 'react-aria-components';
import { Group, Panel, Separator } from 'react-resizable-panels';
import { RequestRole } from '../../shared/constants.ts';
import { Severity } from '../../shared/issues.ts';
import { scoresOf } from '../../shared/picture.ts';
import { TimingCheck, type Finding } from '../../shared/timing.ts';
import { TrackKind } from '../../shared/tracks.ts';
import { ms } from '../format.ts';
import type { Row } from '../rows.ts';
import { Selected } from './Requests.tsx';
import { byNo } from '../../shared/capture.ts';

const CELL_W = 14;
const CELL_H = 18;
const Tone = { Good: 'bg-good', Warn: 'bg-warn', Bad: 'bg-error', None: 'bg-line' } as const;
type Tone = (typeof Tone)[keyof typeof Tone];

const failed = (r: Row) => typeof r.status !== 'number' || r.status >= 400;
const band = (value: number | undefined, warn: number, bad: number): Tone => (value === undefined ? Tone.None : value >= bad ? Tone.Bad : value >= warn ? Tone.Warn : Tone.Good);

/** What a cell's colour says. Every metric shows a failed request as red. */
const METRICS = {
  issues: { label: 'Issues', legend: 'green clean · amber warning · red error', tone: (r: Row) => (r.issues.some((i) => i.severity === Severity.Error) ? Tone.Bad : r.issues.length ? Tone.Warn : Tone.Good) },
  download: { label: 'Download', legend: 'share of segment length: green < 50% · amber < 100% · red slower than real time', tone: (r: Row) => band(r.speed ? 100 / r.speed : undefined, 50, 100) },
  ttfb: { label: 'First byte', legend: 'green < 300 ms · amber < 1 s · red ≥ 1 s', tone: (r: Row) => band(r.ttfb, 300, 1000) },
  cache: { label: 'Cache', legend: 'green hit · amber miss · grey not stated', tone: (r: Row) => (/hit/i.test(r.cache) ? Tone.Good : /miss/i.test(r.cache) ? Tone.Warn : Tone.None) },
  keyframe: { label: 'Keyframe', legend: 'green starts with a keyframe · red does not · grey audio or not decoded', tone: (r: Row) => {
    const video = r.request.tracks?.find((t) => t.kind === TrackKind.Video);
    return video ? (video.startsWithKeyframe ? Tone.Good : Tone.Bad) : Tone.None;
  } },
  picture: { label: 'Picture', legend: 'FFmpeg: red black or frozen · amber silent · green clean · grey not checked', tone: (r: Row) => {
    const p = scoresOf(r.request);
    return !p ? Tone.None : p.black.length || p.frozen.length ? Tone.Bad : p.silent.length ? Tone.Warn : Tone.Good;
  } },
} as const satisfies Record<string, { label: string; legend: string; tone: (r: Row) => Tone }>;
type Metric = keyof typeof METRICS;

const pictureText = (r: Row) => {
  const p = scoresOf(r.request);
  return p?.blur === undefined ? '' : ` · blur ${p.blur} · blocking ${p.block}${p.quality === undefined ? '' : ` · quality ${p.quality}`}`;
};

/**
 * Every segment of every rung on one grid: a row per rung, a column per media sequence number. Columns where the
 * rungs' keyframes do not line up, and where the playlist marks a discontinuity, are flagged above the grid.
 */
export function Segments({ rows, findings }: { rows: Row[]; findings: Finding[] }) {
  const [metric, setMetric] = useState<Metric>('issues');
  const [selectedNo, setSelectedNo] = useState<number | null>(null);
  const [follow, setFollow] = useState(true);
  const scroller = useRef<HTMLDivElement>(null);
  const { rungs, counts, sequences, cells, misaligned, discontinuous } = useMemo(() => {
    const segments = rows.filter((r) => r.type === RequestRole.Segment && r.seq !== undefined);
    const cells = new Map(segments.map((r) => [`${r.rung}|${r.seq}`, r]));
    const audio = new Map(segments.map((r) => [r.rung, r.audio]));
    const rungs = [...audio.keys()].toSorted((a, b) => Number(audio.get(a)) - Number(audio.get(b)) || parseInt(b) - parseInt(a));
    const counts = Map.groupBy(cells.values(), (r) => r.rung);
    const misaligned = new Set(findings.filter((f) => f.check === TimingCheck.Misaligned && f.requestNo).map((f) => byNo(rows, f.requestNo!)?.seq));
    return { rungs, counts, cells, misaligned, sequences: [...new Set(segments.map((r) => r.seq!))].toSorted((a, b) => a - b), discontinuous: new Set(segments.filter((r) => r.request.discontinuity).map((r) => r.seq)) };
  }, [rows, findings]);
  const columns = useVirtualizer({ horizontal: true, count: sequences.length, getScrollElement: () => scroller.current, estimateSize: () => CELL_W, overscan: 30 });
  useEffect(() => {
    if (follow && sequences.length) columns.scrollToIndex(sequences.length - 1, { align: 'end' });
  }, [follow, sequences.length, columns]);
  const selected = selectedNo === null ? undefined : byNo(rows, selectedNo);
  if (!sequences.length) return <p className="p-3 text-muted">No segment has been fetched yet.</p>;
  const { tone, legend } = METRICS[metric];
  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-line px-2 py-1.5">
        <ToggleButtonGroup aria-label="Colour by" disallowEmptySelection selectedKeys={[metric]} onSelectionChange={([key]) => setMetric(key as Metric)} className="flex gap-1">
          {Object.entries(METRICS).map(([key, m]) => <ToggleButton key={key} id={key} className="rounded border border-line px-2 py-0.5 selected:bg-select">{m.label}</ToggleButton>)}
        </ToggleButtonGroup>
        <span className="text-muted">{legend}</span>
        <span className="ml-auto text-muted">sequence {sequences[0]}–{sequences.at(-1)} · <span className="text-error">▲</span> keyframes misaligned · <span className="text-accent">│</span> discontinuity</span>
        <ToggleButton isSelected={follow} onChange={setFollow} className="rounded border border-line px-2 py-0.5 selected:bg-select">Follow newest</ToggleButton>
      </div>
      <Group orientation="vertical" className="min-h-0 flex-1">
        <Panel defaultSize="40%" minSize="15%" className="flex">
          <div className="shrink-0 border-r border-line" style={{ paddingTop: CELL_H }}>
            {rungs.map((rung) => <div key={rung} className="flex items-center justify-between gap-3 px-2" style={{ height: CELL_H }}><span>{rung || 'unknown'}</span><span className="text-[11px] text-muted">{counts.get(rung)?.length}</span></div>)}
          </div>
          <div ref={scroller} className="min-w-0 flex-1 overflow-x-auto overflow-y-hidden" onWheel={() => setFollow(false)}>
            <div className="relative h-full" style={{ width: columns.getTotalSize() }}>
              {columns.getVirtualItems().map((column) => {
                const seq = sequences[column.index]!;
                return (
                  <div key={seq} className={`absolute top-0 ${discontinuous.has(seq) ? 'border-l-2 border-accent' : ''}`} style={{ left: column.start, width: CELL_W }}>
                    <div className="text-center text-[9px] leading-[18px] text-error" title={misaligned.has(seq) ? `Keyframes misaligned at sequence ${seq}` : `Sequence ${seq}`} style={{ height: CELL_H }}>{misaligned.has(seq) ? '▲' : ''}</div>
                    {rungs.map((rung) => {
                      const row = cells.get(`${rung}|${seq}`);
                      const colour = row ? (failed(row) ? Tone.Bad : tone(row)) : '';
                      return (
                        <button
                          key={rung} type="button" disabled={!row} aria-label={row ? `${rung} sequence ${seq}` : undefined}
                          title={row && `${rung} #${seq} · ${row.status} · ${ms(row.ttfb)} first byte · ${row.speed ? `${(100 / row.speed).toFixed(0)}% of real time` : ''}${row.issues.length ? ` · ${row.issue}` : ''}${pictureText(row)}`}
                          onClick={() => { setSelectedNo(row!.no); setFollow(false); }}
                          className={`block p-px ${row?.no === selectedNo ? 'outline-2 outline-text' : ''}`} style={{ width: CELL_W, height: CELL_H }}
                        ><span className={`block size-full rounded-[2px] ${colour}`} /></button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
        </Panel>
        <Separator className="split" />
        <Panel defaultSize="60%" minSize="15%">{selected ? <Selected key={selected.no} row={selected} /> : <p className="p-3 text-muted">Select a segment to see its timing, headers, tracks and keyframes. Hover for a summary.</p>}</Panel>
      </Group>
    </div>
  );
}
