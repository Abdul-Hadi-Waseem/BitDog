import type { ColDef } from 'ag-grid-community';
import { AgGridReact } from 'ag-grid-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from 'react-aria-components';
import type uPlot from 'uplot';
import UplotReact from 'uplot-react';
import 'uplot/dist/uPlot.min.css';
import type { PlayerSample } from '../../shared/capture.ts';
import { RequestRole } from '../../shared/constants.ts';
import { Severity } from '../../shared/issues.ts';
import type { Finding, LivePoint } from '../../shared/timing.ts';
import { TrackKind } from '../../shared/tracks.ts';
import { GRID_THEME } from '../grid.ts';
import type { Row } from '../rows.ts';

const COLUMNS: ColDef<Finding>[] = [
  { field: 'at', headerName: 'Time', width: 76, valueFormatter: ({ value }) => (value / 1000).toFixed(1), type: 'rightAligned' },
  { field: 'requestNo', headerName: 'Request', width: 78, type: 'rightAligned' },
  { field: 'check', headerName: 'Check', width: 220, cellClass: ({ data }) => TONE[data?.severity ?? Severity.Warning] },
  { field: 'rung', headerName: 'Rung', width: 120 },
  { field: 'measured', headerName: 'Measured', width: 300, tooltipField: 'measured' },
  { field: 'expected', headerName: 'Expected', width: 200 },
  { field: 'meaning', headerName: 'What it means', minWidth: 300, flex: 1, tooltipField: 'meaning' },
];
const TONE: Readonly<Record<Severity, string>> = { [Severity.Error]: 'text-error', [Severity.Warning]: 'text-warn', [Severity.Info]: 'text-info' };
const TONE_VAR: Readonly<Record<Severity, string>> = { [Severity.Error]: '--error', [Severity.Warning]: '--warn', [Severity.Info]: '--info' };
const LANE_PX = 18;
const AXIS_PX = 22;
const LINES_PX = 130;
const LABEL_PX = 76;
const RIGHT_PX = 56;
/** Pixels either side of a box or marker that still count as clicking it. */
const HIT_PX = 4;
const BUFFER_COLOUR = '--info';
const LIVE_COLOUR = '#0891b2';
const DRIFT_COLOUR = '#9333ea';
const MarkKind = { Box: 'box', Tick: 'tick', Marker: 'marker' } as const;
type MarkKind = (typeof MarkKind)[keyof typeof MarkKind];
const LANE = { Reloads: 'Reloads', Findings: 'Findings' } as const;

/** Something drawn on a lane, in seconds since the session started. `no` opens its request. */
type Mark = { lane: number; from: number; to: number; tone: string; no?: number; label: string; kind: MarkKind };
type Scene = { lanes: string[]; marks: Mark[] };

const css = (name: string) => getComputedStyle(document.body).getPropertyValue(name);
const worst = (severities: Severity[]) => (severities.includes(Severity.Error) ? Severity.Error : severities.includes(Severity.Warning) ? Severity.Warning : undefined);
const at = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** One time axis for every rung's segments, playlist reloads and timing findings, with buffer, distance behind live and clock drift below. */
export function Timing({ findings, behindLive, rows, samples, onOpenRequest }: { findings: Finding[]; behindLive: LivePoint[]; rows: Row[]; samples: PlayerSample[]; onOpenRequest?: (no: number) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  const scene = useMemo(() => toScene(rows, findings), [rows, findings]);
  const lines = useMemo(() => toLines(rows, samples, behindLive), [rows, samples, behindLive]);
  const end = Math.max(10, ...scene.marks.map((m) => m.to), ...lines[0].map((t) => t ?? 0));
  const problems = findings.filter((f) => f.severity !== Severity.Info).toSorted((a, b) => Number(a.severity !== Severity.Error) - Number(b.severity !== Severity.Error) || a.at - b.at);
  const first = problems[0];
  return (
    <div className="flex h-full flex-col">
      <p className="border-b border-line bg-bar px-3 py-1.5 font-semibold">
        {first ? <span className={TONE[first.severity]}>⚠ {first.check}{first.rung ? ` in ${first.rung}` : ''}: {first.measured}, at {at(first.at)}{problems.length > 1 && <span className="font-normal text-muted"> · {problems.length - 1} more below</span>}</span>
          : rows.some((r) => r.type === RequestRole.Segment) ? <span className="text-good">✓ In order: no gap, overlap, stall or drift found</span> : <span className="font-normal text-muted">Waiting for segments.</span>}
      </p>
      <div ref={box} className="shrink-0 border-b border-line px-3 py-2">
        {width > 0 && <TimeAxis scene={scene} lines={lines} width={width} end={end} onOpenRequest={onOpenRequest} />}
      </div>
      <div className="min-h-40 flex-1">
        {findings.length ? (
          <AgGridReact<Finding> theme={GRID_THEME} rowData={findings} columnDefs={COLUMNS} tooltipShowDelay={300} onRowClicked={({ data }) => data?.requestNo !== undefined && onOpenRequest?.(data.requestNo)} />
        ) : <p className="p-3 text-muted">No timing problem found so far. BitDog compares segments in a row, reloads of each live playlist, the clocks in PROGRAM-DATE-TIME and keyframes across rungs.</p>}
      </div>
    </div>
  );
}

function TimeAxis({ scene, lines, width, end, onOpenRequest }: { scene: Scene; lines: uPlot.AlignedData; width: number; end: number; onOpenRequest?: (no: number) => void }) {
  // Read through refs: new data each second would otherwise rebuild the charts and reset the cursor and zoom.
  const sceneRef = useRef(scene);
  const endRef = useRef(end);
  const openRef = useRef(onOpenRequest);
  useEffect(() => {
    sceneRef.current = scene;
    endRef.current = end;
    openRef.current = onOpenRequest;
  });
  const charts = useRef(new Set<uPlot>());
  // No PROGRAM-DATE-TIME, no drift: its series and right axis are left out, the axis's room kept so both charts line up.
  const drift = lines[3]!.some((v) => v != null);
  const [zoomed, setZoomed] = useState(false);
  const [hover, setHover] = useState<Mark>();
  const pointerIn = useRef<uPlot>(undefined);
  const lanes = scene.lanes.length;
  const options = useMemo(() => {
    const axis = { stroke: css('--muted'), grid: { stroke: css('--line'), width: 1 }, ticks: { show: false }, font: '11px system-ui' };
    const x: uPlot.Scale = { time: false, range: (_u, min, max) => (zoomed ? [min, max] : [0, endRef.current]) };
    const timeAxis = { ...axis, size: AXIS_PX, values: (_u: uPlot, ticks: number[]) => ticks.map((t) => `${t} s`) };
    // Zooming one chart zooms the other.
    const follow = (u: uPlot, key: string) => {
      if (key !== 'x') return;
      const { min, max } = u.scales.x!;
      for (const other of charts.current) if (other !== u && (other.scales.x!.min !== min || other.scales.x!.max !== max)) other.setScale('x', { min: min!, max: max! });
    };
    const hooks: uPlot.Hooks.Arrays = { setScale: [follow], setSelect: [(u) => { if (u.select.width > 0) setZoomed(true); }] };
    const lane: uPlot.Options = {
      width, height: lanes * LANE_PX + AXIS_PX, legend: { show: false }, cursor: { sync: { key: 'timing' }, y: false, points: { show: false } },
      scales: { x, y: { range: [0, lanes] } },
      axes: [timeAxis, { ...axis, size: LABEL_PX, grid: { show: false }, splits: () => sceneRef.current.lanes.map((_, i) => lanes - i - 0.5), values: (_u, ticks) => ticks.map((t) => sceneRef.current.lanes[Math.round(lanes - t - 0.5)] ?? '') },
        // Room for the drift axis of the chart below, so both share one time axis to the pixel.
        { side: 1, size: RIGHT_PX, grid: { show: false }, ticks: { show: false }, values: () => [] }],
      series: [{}, { show: false }],
      hooks: {
        ...hooks,
        draw: [(u) => drawScene(u, sceneRef.current)],
        // A cursor synced from the chart below carries a made-up height here, so only the pointer over this chart picks a mark.
        setCursor: [(u) => setHover(pointerIn.current === u ? markAt(u, sceneRef.current) : undefined)],
        ready: [(u) => {
          let down = 0;
          u.over.addEventListener('mouseenter', () => { pointerIn.current = u; });
          u.over.addEventListener('mouseleave', () => { pointerIn.current = undefined; setHover(undefined); });
          u.over.addEventListener('mousedown', (e) => { down = e.clientX; });
          u.over.addEventListener('click', (e) => {
            const no = markAt(u, sceneRef.current)?.no;
            if (Math.abs(e.clientX - down) < HIT_PX && no !== undefined) openRef.current?.(no);
          });
        }],
      },
    };
    const series = (label: string, colour: string, scale = 's', dots = false): uPlot.Series => ({ label, stroke: colour, scale, width: dots ? 0 : 1.5, spanGaps: true, points: { show: dots, size: 4, fill: colour } });
    const chart: uPlot.Options = {
      width, height: LINES_PX, legend: { show: false }, cursor: { sync: { key: 'timing' }, y: false }, scales: { x, drift: {} },
      axes: [timeAxis, { ...axis, scale: 's', size: LABEL_PX, values: (_u, ticks) => ticks.map((t) => `${t} s`) },
        drift ? { ...axis, side: 1, scale: 'drift', size: RIGHT_PX, grid: { show: false }, values: (_u, ticks) => ticks.map((t) => `${t} s`) } : { side: 1, size: RIGHT_PX, grid: { show: false }, ticks: { show: false }, values: () => [] }],
      series: [{}, series('buffer', css(BUFFER_COLOUR)), series('behind live', LIVE_COLOUR, 's', true), ...(drift ? [series('PDT drift', DRIFT_COLOUR, 'drift', true)] : [])],
      hooks,
    };
    return { lane, chart };
  }, [width, lanes, zoomed, drift]);
  const reset = () => {
    setZoomed(false);
    for (const u of charts.current) u.setScale('x', { min: 0, max: endRef.current });
  };
  const track = { onCreate: (u: uPlot) => charts.current.add(u), onDelete: (u: uPlot) => charts.current.delete(u), resetScales: !zoomed };
  return (
    <>
      <div className="mb-1 flex items-center gap-4 text-[11px] text-muted">
        <span><Swatch colour="var(--info)" /> segment download</span><span><Swatch colour="var(--warn)" /> warning</span><span><Swatch colour="var(--error)" /> error</span>
        <span><Swatch colour="var(--info)" line /> buffer</span><span><Swatch colour={LIVE_COLOUR} line /> behind live</span>{drift && <span><Swatch colour={DRIFT_COLOUR} line /> PDT drift (right axis)</span>}
        <span className="min-w-0 flex-1 truncate text-right text-text">{hover ? `${hover.label}${hover.no === undefined ? '' : ' · click to open the request'}` : 'Drag to zoom; a box or marker opens its request.'}</span>
        {zoomed && <Button onPress={reset} className="rounded border border-line px-1.5 hover:bg-raised">Reset zoom</Button>}
      </div>
      <figure aria-label={`Timeline: ${scene.lanes.join(', ')}`}><UplotReact options={options.lane} data={[[0, end], [null, null]]} {...track} /></figure>
      <UplotReact options={options.chart} data={drift ? lines : lines.slice(0, 3) as uPlot.AlignedData} {...track} />
    </>
  );
}

function Swatch({ colour, line }: { colour: string; line?: boolean }) {
  return <span className={`mr-1 inline-block w-3 align-middle ${line ? 'h-0.5' : 'h-2 rounded-sm'}`} style={{ background: colour }} />;
}

function drawScene(u: uPlot, { lanes, marks }: Scene): void {
  const { ctx, bbox } = u;
  const height = bbox.height / lanes.length;
  const pad = Math.max(1, height * 0.18);
  ctx.save();
  ctx.beginPath();
  ctx.rect(bbox.left, bbox.top, bbox.width, bbox.height);
  ctx.clip();
  for (const m of marks) {
    const left = u.valToPos(m.from, 'x', true);
    const top = bbox.top + m.lane * height;
    ctx.fillStyle = m.tone.startsWith('--') ? css(m.tone) : m.tone;
    if (m.kind === MarkKind.Box) ctx.fillRect(left, top + pad, Math.max(devicePixelRatio * 2, u.valToPos(m.to, 'x', true) - left - devicePixelRatio), height - pad * 2);
    else if (m.kind === MarkKind.Tick) ctx.fillRect(left, top + pad, devicePixelRatio, height - pad * 2);
    else {
      const r = (height / 2 - 1);
      ctx.beginPath();
      ctx.moveTo(left, top + 1);
      ctx.lineTo(left + r, top + height / 2);
      ctx.lineTo(left, top + height - 1);
      ctx.lineTo(left - r, top + height / 2);
      ctx.fill();
    }
  }
  ctx.restore();
}

/** The mark under the cursor, if any. */
function markAt(u: uPlot, { lanes, marks }: Scene): Mark | undefined {
  const { left, top } = u.cursor;
  if (left === undefined || top === undefined || left < 0) return undefined;
  const lane = Math.floor(top / (u.over.clientHeight / lanes.length));
  return marks.findLast((m) => m.lane === lane && left >= u.valToPos(m.from, 'x') - HIT_PX && left <= u.valToPos(m.to, 'x') + HIT_PX);
}

/** A lane per rung with its segment downloads, one for playlist reloads and one for timing findings. */
function toScene(rows: Row[], findings: Finding[]): Scene {
  const segments = rows.filter((r) => r.type === RequestRole.Segment);
  const rungs = [...new Set(segments.map((r) => r.rung || 'other'))].toSorted((a, b) => (parseInt(b) || 0) - (parseInt(a) || 0));
  const lanes = [...rungs, LANE.Reloads, LANE.Findings];
  const marks: Mark[] = segments.map((r) => {
    const failed = typeof r.status !== 'number' || r.status >= 400;
    const severity = failed ? Severity.Error : worst(r.issues.map((i) => i.severity));
    const seconds = (r.request.timing.total ?? 0) / 1000;
    return {
      kind: MarkKind.Box, lane: rungs.indexOf(r.rung || 'other'), from: r.time, to: r.time + seconds, tone: severity ? TONE_VAR[severity] : '--info', no: r.no,
      label: `#${r.no} ${r.rung} sequence ${r.seq ?? '?'} · ${r.status} · ${seconds.toFixed(2)} s download${r.issue ? ` · ${r.issue}` : ''}`,
    };
  });
  for (const r of rows.filter((x) => x.type === RequestRole.Playlist)) {
    marks.push({ kind: MarkKind.Tick, lane: rungs.length, from: r.time, to: r.time, tone: typeof r.status === 'number' && r.status < 400 ? '--muted' : '--error', no: r.no, label: `#${r.no} ${r.rung || 'playlist'} reload · ${r.status}` });
  }
  for (const f of findings) {
    marks.push({ kind: MarkKind.Marker, lane: rungs.length + 1, from: f.at / 1000, to: f.at / 1000, tone: TONE_VAR[f.severity], no: f.requestNo, label: `${f.check}${f.rung ? ` (${f.rung})` : ''}: ${f.measured}` });
  }
  return { lanes, marks };
}

/** Buffer from the player's samples, distance behind live at each playlist load, and PROGRAM-DATE-TIME drift against the media clock per segment. */
function toLines(rows: Row[], samples: PlayerSample[], behindLive: LivePoint[]): uPlot.AlignedData {
  const points = new Map<number, [number | null, number | null, number | null]>();
  const put = (time: number, index: 0 | 1 | 2, value: number) => {
    const entry = points.get(time) ?? [null, null, null];
    entry[index] = value;
    points.set(time, entry);
  };
  for (const s of samples) put(s.at / 1000, 0, s.buffer);
  for (const p of behindLive) put(p.at / 1000, 1, p.seconds);
  // Drift: the stream's clock and the media's own clock should advance by the same amount since the rung's first segment.
  const timed = rows.filter((r) => r.type === RequestRole.Segment && r.request.pdt !== undefined && r.request.tracks?.length);
  for (const list of Map.groupBy(timed, (r) => r.request.documentId).values()) {
    let base: { pdt: number; media: number } | undefined;
    for (const r of list.toSorted((a, b) => (a.seq ?? 0) - (b.seq ?? 0))) {
      const track = r.request.tracks!.find((t) => t.kind === TrackKind.Video) ?? r.request.tracks![0]!;
      if (r.request.discontinuity) base = undefined;
      base ??= { pdt: r.request.pdt!, media: track.first };
      put(r.time, 2, Number(((r.request.pdt! - base.pdt) / 1000 - (track.first - base.media)).toFixed(3)));
    }
  }
  const times = [...points.keys()].toSorted((a, b) => a - b);
  return [times, ...([0, 1, 2] as const).map((i) => times.map((t) => points.get(t)![i]))];
}
