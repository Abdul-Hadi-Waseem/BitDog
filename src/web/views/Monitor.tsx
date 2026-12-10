import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from 'react-aria-components';
import type uPlot from 'uplot';
import UplotReact from 'uplot-react';
import 'uplot/dist/uPlot.min.css';
import { byNo, type PlayerSample } from '../../shared/capture.ts';
import { RequestRole } from '../../shared/constants.ts';
import { Severity } from '../../shared/issues.ts';
import { sessionQoe } from '../../shared/playback.ts';
import type { Session } from '../../shared/session.ts';
import type { Row } from '../rows.ts';
import { Diagnosis } from './Diagnosis.tsx';
import { Selected } from './Requests.tsx';

/** One colour per rung, the same in every chart. */
const RUNG_COLOURS = ['#2563eb', '#16a34a', '#d97706', '#9333ea', '#dc2626', '#0891b2', '#65a30d', '#db2777'];
/** Seconds per point: segments are usually 2 to 6 s long. */
const BUCKET_S = 2;
const CHART_HEIGHT = 150;

type Line = { label: string; colour: string; points: Map<number, number>; dash?: boolean };
type Tone = 'good' | 'warn' | 'bad';
const TONE: Readonly<Record<Tone, string>> = { good: 'border-accent', warn: 'border-warn', bad: 'border-error' };

/** What is wrong and why, first; then is it healthy, and since when not? Every chart shares one time axis; each line is a rung. */
export function Monitor({ session, rows, samples, onOpen }: { session: Session; rows: Row[]; samples: PlayerSample[]; onOpen: (section: string) => void }) {
  const segments = useMemo(() => rows.filter((r) => r.type === RequestRole.Segment && !r.audio && typeof r.status === 'number'), [rows]);
  const rungs = useMemo(() => [...new Set(segments.map((r) => r.rung))].filter(Boolean).toSorted((a, b) => parseInt(b) - parseInt(a)), [segments]);
  const colour = (rung: string) => RUNG_COLOURS[rungs.indexOf(rung) % RUNG_COLOURS.length]!;
  const perRung = (value: (r: Row) => number | undefined): Line[] => rungs.map((rung) => ({ label: rung, colour: colour(rung), points: bucket(segments.filter((r) => r.rung === rung), (r) => r.time, value) }));

  const failed = rows.filter((r) => typeof r.status !== 'number' || r.status >= 400).length;
  const slow = rows.filter((r) => r.issues.some((i) => i.name === 'Slower than real time')).length;
  const ladder = rows.filter((r) => r.issues.some((i) => /declared|differs|keyframe/i.test(i.name))).length;
  const qoe = useMemo(() => sessionQoe(session, samples.at(-1)?.at), [session, samples]);
  const [openNo, setOpenNo] = useState<number | null>(null);
  const open = openNo === null ? undefined : byNo(rows, openNo);
  const stalled = qoe.rebufferCount;
  const dropped = samples.at(-1)?.dropped ?? 0;
  const tiles: { title: string; tone: Tone; value: string; detail: string; section: string }[] = [
    { title: 'Delivery', section: 'requests', tone: failed ? 'bad' : slow ? 'warn' : 'good', value: failed ? `${failed} failed` : slow ? `${slow} slow` : 'Healthy', detail: `${rows.length.toLocaleString()} requests, ${slow} slower than real time` },
    { title: 'Ladder', section: 'ladder', tone: ladder ? 'warn' : 'good', value: ladder ? `${ladder} flagged` : 'As declared', detail: `${rungs.length} rungs measured against the manifest` },
    { title: 'Timing', section: 'timing', tone: session.timing.findings.some((f) => f.severity === Severity.Error) ? 'bad' : session.timing.findings.length ? 'warn' : 'good', value: session.timing.findings.length ? `${session.timing.findings.length} ${session.timing.findings.length === 1 ? 'finding' : 'findings'}` : 'In order', detail: 'Clocks, gaps, stalls, keyframes, audio joins' },
    { title: 'Playback', section: 'player', tone: stalled ? 'bad' : dropped ? 'warn' : 'good', value: samples.length ? (stalled ? `${stalled} ${stalled === 1 ? 'rebuffer' : 'rebuffers'}, ${qoe.rebufferPercent.toFixed(1)}%` : 'Smooth') : 'No player', detail: samples.length ? `startup ${qoe.startupMs === undefined ? '…' : `${Math.round(qoe.startupMs)} ms`}, ${dropped.toLocaleString()} frames dropped` : 'A manifest address has no player to watch' },
    { title: 'Failures', section: 'failures', tone: session.incidents.length ? 'bad' : 'good', value: session.incidents.length ? `${session.incidents.length} kinds` : 'None', detail: 'Network, video element, Chrome media log, DRM' },
  ];

  const charts: { title: string; unit: string; lines: Line[]; limit?: number; note?: string }[] = [
    { title: 'Download time, as a share of segment length', unit: '%', limit: 100, note: 'Above 100% the segment took longer to fetch than to play.', lines: perRung((r) => (r.speed ? 100 / r.speed : undefined)) },
    { title: 'Time to first byte', unit: 'ms', lines: perRung((r) => r.ttfb) },
    { title: 'Measured bitrate of each segment', unit: 'kbps', lines: perRung((r) => r.kbps) },
    { title: 'Distance behind live', unit: 's', note: 'From PROGRAM-DATE-TIME, at each playlist load.', lines: [{ label: 'behind live', colour: '#0891b2', points: bucket(session.timing.behindLive, (p) => p.at / 1000, (p) => p.seconds) }] },
    { title: 'Buffer ahead', unit: 's', lines: samples.length ? [{ label: 'buffer', colour: '#2563eb', points: bucket(samples, (s) => s.at / 1000, (s) => s.buffer) }] : [] },
    { title: 'Problems', unit: '', note: 'Flagged requests per interval.', lines: [{ label: 'flagged', colour: '#dc2626', points: bucket(rows.filter((r) => r.issues.length), (r) => r.time, () => 1, sum) }] },
  ];
  const feed = [
    ...rows.filter((r) => r.issues.length).map((r) => ({ at: r.time, tone: r.issues.some((i) => i.severity === Severity.Error) ? 'text-error' : 'text-warn', text: `${r.issues.map((i) => i.name).join(', ')}`, where: `${r.rung || r.type} #${r.seq ?? r.no}` })),
    ...session.incidents.map((i) => ({ at: (Date.parse(i.lastAt) - Date.parse(session.startedAt)) / 1000, tone: 'text-error', text: i.message, where: i.source })),
  ].toSorted((a, b) => b.at - a.at).slice(0, 60);

  return (
    <div className="grid h-full grid-cols-[1fr_20rem] overflow-hidden">
      <div className="overflow-auto">
        <Diagnosis session={session} rows={rows} samples={samples} onOpenRequest={setOpenNo} onOpen={onOpen} />
        {open && (
          <div className="h-80 border-b border-line">
            <div className="flex justify-end border-b border-line bg-bar px-2"><Button onPress={() => setOpenNo(null)} className="text-muted hover:text-text">Close request #{open.no}</Button></div>
            <div className="h-[calc(100%-1.5rem)]"><Selected key={open.no} row={open} /></div>
          </div>
        )}
        <div className="p-3">
          <div className="grid grid-cols-5 gap-2">
            {tiles.map((t) => (
              <Button key={t.title} onPress={() => onOpen(t.section)} className={`rounded-lg border-l-4 bg-bar p-2.5 text-left hover:bg-select ${TONE[t.tone]}`}>
                <p className="text-muted">{t.title}</p>
                <p className={`text-base font-semibold ${t.tone === 'bad' ? 'text-error' : t.tone === 'warn' ? 'text-warn' : ''}`}>{t.value}</p>
                <p className="truncate text-[11px] text-muted">{t.detail}</p>
              </Button>
            ))}
          </div>
          {rungs.length > 0 && <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1">{rungs.map((rung) => <li key={rung} className="flex items-center gap-1.5"><span className="h-0.5 w-4" style={{ background: colour(rung) }} />{rung}</li>)}</ul>}
          <div className="mt-2 grid grid-cols-2 gap-x-4">{charts.map((c) => <Chart key={c.title} {...c} />)}</div>
        </div>
      </div>
      <aside className="flex flex-col border-l border-line">
        <h2 className="border-b border-line bg-bar px-3 py-1.5 font-semibold">Latest problems</h2>
        <ul className="flex-1 overflow-auto">
          {feed.length ? feed.map((f, i) => (
            <li key={i} className="border-b border-line px-3 py-1.5"><p className={f.tone}>{f.text}</p><p className="text-[11px] text-muted">{f.at.toFixed(1)} s · {f.where}</p></li>
          )) : <li className="p-3 text-muted">Nothing has gone wrong so far.</li>}
        </ul>
      </aside>
    </div>
  );
}

const average = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

/** Values grouped into `BUCKET_S`-second steps on the shared time axis. */
function bucket<T>(items: T[], at: (item: T) => number, value: (item: T) => number | undefined, combine = average): Map<number, number> {
  const groups = Map.groupBy(items.flatMap((item) => { const v = value(item); return v === undefined || !Number.isFinite(v) ? [] : [{ step: Math.floor(at(item) / BUCKET_S) * BUCKET_S, v }]; }), (x) => x.step);
  return new Map([...groups].map(([step, list]) => [step, combine(list.map((x) => x.v))]));
}

function Chart({ title, unit, lines, limit, note }: { title: string; unit: string; lines: Line[]; limit?: number; note?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  const steps = [...new Set(lines.flatMap((l) => [...l.points.keys()]))].toSorted((a, b) => a - b);
  const data = [steps, ...lines.map((l) => steps.map((s) => l.points.get(s) ?? null)), ...(limit ? [steps.map(() => limit)] : [])] as uPlot.AlignedData;
  // The chart is rebuilt only when its size or its set of lines changes, so new points do not reset the cursor.
  const legend = JSON.stringify(lines.map(({ label, colour }) => ({ label, colour })));
  const options = useMemo((): uPlot.Options => {
    const style = getComputedStyle(document.body);
    const axis = { stroke: style.getPropertyValue('--muted'), grid: { stroke: style.getPropertyValue('--line'), width: 1 }, ticks: { show: false }, font: '11px system-ui' };
    return {
      width, height: CHART_HEIGHT, legend: { show: false }, cursor: { sync: { key: 'monitor' } }, scales: { x: { time: false } },
      axes: [{ ...axis, size: 24, values: (_u, ticks) => ticks.map((t) => `${t} s`) }, { ...axis, size: 72, values: (_u, ticks) => ticks.map((t) => `${t.toLocaleString()}${unit && ` ${unit}`}`) }],
      series: [{}, ...(JSON.parse(legend) as Line[]).map((l) => ({ label: l.label, stroke: l.colour, width: 1.5, spanGaps: true, points: { size: 4 } })), ...(limit ? [{ stroke: style.getPropertyValue('--error'), width: 1, dash: [4, 4], points: { show: false } }] : [])],
    };
  }, [width, unit, limit, legend]);
  return (
    <section ref={box} className="mb-3">
      <h3 className="font-semibold">{title}</h3>
      {note && <p className="text-[11px] text-muted">{note}</p>}
      {width > 0 && steps.length > 0 ? <UplotReact options={options} data={data} /> : <p className="flex h-[150px] items-center text-muted">{lines.length ? 'Waiting for data…' : 'Not measured in this session.'}</p>}
    </section>
  );
}
