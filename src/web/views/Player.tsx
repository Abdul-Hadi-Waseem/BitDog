import { useEffect, useMemo, useRef, useState } from 'react';
import uPlot from 'uplot';
import UplotReact from 'uplot-react';
import 'uplot/dist/uPlot.min.css';
import { byNo, type PlayerSample } from '../../shared/capture.ts';
import { RequestRole, SessionStatus } from '../../shared/constants.ts';
import { PictureSkip, scoresOf } from '../../shared/picture.ts';
import { sessionQoe, stallCauses, type Qoe } from '../../shared/playback.ts';
import type { Session } from '../../shared/session.ts';
import { LATEST_STILL, PROTECTED_STILL, STILL_AT_HEADER, STILLS_PATH, StillReason } from '../../shared/stills.ts';
import { ms } from '../format.ts';
import type { Row } from '../rows.ts';
import { Selected } from './Requests.tsx';

const CHART_HEIGHT = 120;
/** Startup slower than this, or rebuffering above this share of watch time, is marked red. */
const SLOW_STARTUP_MS = 2000;
const BAD_REBUFFER_PERCENT = 1;
const steppedPath = uPlot.paths.stepped?.({ align: 1 });
const color = (name: string) => getComputedStyle(document.body).getPropertyValue(name).trim();

export type Series = { title: string; unit: string; stroke: string; at: number[]; values: number[]; points?: boolean; stepped?: boolean };

/** Player and network on one time axis: the cursor moves in all graphs together. */
export function Player({ samples, rows, session }: { samples: PlayerSample[]; rows: Row[]; session: Session }) {
  const qoe = useMemo(() => sessionQoe(session, samples.at(-1)?.at), [session, samples]);
  // The player's first manifest request: with autoplay, the play instruction only comes once data is ready.
  const manifestAt = rows.find((r) => !r.request.fetchedBy && r.type === RequestRole.Manifest)?.request.at;
  const [openNo, setOpenNo] = useState<number | null>(null);
  const open = openNo === null ? undefined : byNo(rows, openNo);
  const charts = useMemo((): Series[] => {
    const at = samples.map((s) => s.at / 1000);
    // By playlist, not by what was decoded: encrypted segments still have timing.
    const segments = rows.filter((r) => r.type === RequestRole.Segment && !r.audio && r.mbps);
    // The player's own segments only: BitDog's samples of other rungs would mix rungs on one line.
    const scored = rows.flatMap((r) => {
      const p = r.request.fetchedBy ? undefined : scoresOf(r.request);
      return p?.blur === undefined ? [] : [{ time: r.time, blur: p.blur, block: p.block ?? 0, quality: p.quality }];
    });
    const rated = scored.flatMap((s) => (s.quality === undefined ? [] : [{ time: s.time, quality: s.quality }]));
    return [
      { title: 'Buffer ahead', unit: 's', stroke: '#3b82f6', at, values: samples.map((s) => s.buffer) },
      { title: 'Picture height playing', unit: 'p', stroke: '#8b5cf6', at, values: samples.map((s) => s.height), stepped: true },
      { title: 'Download speed of each video segment', unit: 'Mbps', stroke: '#10b981', at: segments.map((r) => r.time), values: segments.map((r) => r.mbps!), points: true },
      { title: 'Wait for first byte, video segments', unit: 'ms', stroke: '#f59e0b', at: segments.map((r) => r.time), values: segments.map((r) => r.ttfb ?? 0), points: true },
      { title: 'Frames dropped per second', unit: '', stroke: '#ef4444', at, values: samples.map((s, i) => Math.max(0, s.dropped - (samples[i - 1]?.dropped ?? s.dropped))) },
      ...(scored.length ? [
        { title: 'Blur of each video segment, FFmpeg (higher is blurrier; compare over time, not with other streams)', unit: '', stroke: '#06b6d4', at: scored.map((s) => s.time), values: scored.map((s) => s.blur), points: true },
        { title: 'Blocking of each video segment, FFmpeg (higher is blockier; compare over time, not with other streams)', unit: '', stroke: '#ec4899', at: scored.map((s) => s.time), values: scored.map((s) => s.block), points: true },
      ] : []),
      ...(rated.length ? [
        { title: 'Quality score of each video segment, UVQ 1.5 (higher is better; a trend, not a rating)', unit: '', stroke: '#84cc16', at: rated.map((s) => s.time), values: rated.map((s) => s.quality), points: true },
      ] : []),
    ];
  }, [samples, rows]);
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  const end = Math.max(10, (samples.at(-1)?.at ?? 0) / 1000);
  const noFfmpeg = rows.some((r) => r.request.picture && 'skipped' in r.request.picture && r.request.picture.skipped === PictureSkip.NoFfmpeg);
  return (
    <div className="h-full overflow-auto px-3 py-2">
      <div ref={box}>
        {samples.length === 0 && <p className="text-muted">No video has played yet. A manifest address has no player; open the page that plays it to see startup, stalls and switches.</p>}
        {samples.length > 0 && <Stills session={session} qoe={qoe} rows={rows} hidden={Boolean(samples.at(-1)!.hidden)} onOpen={setOpenNo} />}
        {session.playback?.length ? <Experience qoe={qoe} manifestAt={manifestAt} /> : null}
        {qoe.stalls.length > 0 && <Stalls qoe={qoe} rows={rows} openNo={openNo} onOpen={setOpenNo} />}
        {open && <div className="mb-3 h-80 border border-line"><Selected key={open.no} row={open} /></div>}
        {noFfmpeg && <p className="mb-2 text-warn">Picture and sound were not checked: FFmpeg is not installed. Setup on the home screen can install it.</p>}
        {width > 0 && samples.length > 0 && charts.map((chart) => <Chart key={chart.title} {...chart} width={width} end={end} />)}
      </div>
    </div>
  );
}

export function Chart({ title, unit, stroke, at, values, points, stepped, width, end }: Series & { width: number; end: number }) {
  // Read through a ref: a new value each second would otherwise rebuild the chart and reset its cursor.
  const endRef = useRef(end);
  useEffect(() => {
    endRef.current = end;
  }, [end]);
  const options = useMemo((): uPlot.Options => {
    const axis = { stroke: color('--muted'), grid: { stroke: color('--line'), width: 1 }, ticks: { show: false }, font: '11px system-ui' };
    return {
      width, height: CHART_HEIGHT, title: undefined, legend: { show: false }, cursor: { sync: { key: 'player' }, y: false }, scales: { x: { time: false, range: (_u, _min, max) => [0, Math.max(max, endRef.current)] }, y: { range: (_u, _min, max) => [0, Math.max(max * 1.1, 1)] } },
      axes: [{ ...axis, size: 24, values: (_u, ticks) => ticks.map((t) => `${t} s`) }, { ...axis, size: 64, values: (_u, ticks) => ticks.map((t) => `${t} ${unit}`) }],
      series: [{}, { stroke, width: points ? 0 : 1.5, fill: points || stepped ? undefined : `${stroke}22`, points: { show: Boolean(points), size: 5, fill: stroke }, paths: stepped ? steppedPath : undefined }],
    };
  }, [width, stroke, unit, points, stepped, endRef]);
  return <section className="mb-2"><h2 className="font-semibold">{title}<span className="ml-2 font-normal text-muted">now {values.length ? Number(values.at(-1)!.toFixed(1)) : 'none'} {unit}</span></h2><UplotReact options={options} data={[at, values]} /></section>;
}

const n = (value: number, digits = 0) => value.toLocaleString(undefined, { maximumFractionDigits: digits });

/** The numbers analytics products report, worked out the same way, so they can be compared. */
function Experience({ qoe, manifestAt }: { qoe: Qoe; manifestAt?: number }) {
  const tiles: [label: string, value: string, help: string, bad?: boolean][] = [
    ['Startup', qoe.startupMs === undefined ? 'not yet' : ms(qoe.startupMs), 'From the play instruction to the first frame. With autoplay the browser gives that instruction only once data is ready, so it can be near zero.', (qoe.startupMs ?? 0) > SLOW_STARTUP_MS],
    ['Manifest to first frame', qoe.firstFrameAt === undefined || manifestAt === undefined ? 'not yet' : ms(qoe.firstFrameAt - manifestAt), 'From the player asking for the manifest to the first frame: what a viewer waits for, whatever the page does.', (qoe.firstFrameAt ?? 0) - (manifestAt ?? 0) > SLOW_STARTUP_MS],
    ['Watch time', `${n(qoe.watchS)} s`, 'Starting, playing, rebuffering and seeking; pauses excluded.'],
    ['Rebuffers', n(qoe.rebufferCount), 'Waits after the first frame that no seek caused.', qoe.rebufferCount > 0],
    ['Rebuffering', `${n(qoe.rebufferS, 1)} s`, 'Total time spent waiting.', qoe.rebufferS > 0],
    ['Rebuffer %', `${n(qoe.rebufferPercent, 2)}%`, 'Rebuffering time divided by watch time.', qoe.rebufferPercent > BAD_REBUFFER_PERCENT],
    ['Per minute', n(qoe.rebuffersPerMinute, 2), 'Rebuffers per minute of watch time.', qoe.rebuffersPerMinute > 0],
    ['Quality switches', `${qoe.upshifts} up · ${qoe.downshifts} down`, 'Changes of picture height while playing.', qoe.downshifts > qoe.upshifts],
    ['Seeks', qoe.seekCount ? `${qoe.seekCount}, ${ms(qoe.seekLatencyMs)} avg` : '0', 'Seek latency: from the seek to the new position being ready.'],
  ];
  return (
    <section className="mb-3">
      <h2 className="mb-1 font-semibold">Viewer experience<span className="ml-2 font-normal text-muted">as Mux Data defines these numbers</span></h2>
      <div className="grid grid-cols-9 gap-2">
        {tiles.map(([label, value, help, bad]) => (
          <div key={label} title={help} className={`rounded border-l-4 bg-bar p-2 ${bad ? 'border-error' : 'border-accent'}`}>
            <div className="text-muted">{label}</div><div className="text-[15px] font-semibold">{value}</div>
          </div>
        ))}
      </div>
    </section>
  );
}

/** Each stall beside the player's own requests that were late or failing when it began. */
function Stalls({ qoe, rows, openNo, onOpen }: { qoe: Qoe; rows: Row[]; openNo: number | null; onOpen: (no: number) => void }) {
  const requests = useMemo(() => rows.map((r) => r.request), [rows]);
  const causes = useMemo(() => new Map(qoe.stalls.map((stall) => [stall.start, stallCauses(stall, requests).slice(0, 3)])), [qoe.stalls, requests]);
  return (
    <section className="mb-3">
      <h2 className="mb-1 font-semibold">Stalls<span className="ml-2 font-normal text-muted">newest first; select a cause to open that request</span></h2>
      <table className="w-full border-collapse">
        <thead className="text-left text-muted"><tr>{['At', 'Lasted', 'Playhead', 'Likely cause'].map((h) => <th key={h} className="border-b border-line px-2 py-1 font-medium">{h}</th>)}</tr></thead>
        <tbody>
          {qoe.stalls.toReversed().map((stall) => {
            const found = causes.get(stall.start) ?? [];
            return (
              <tr key={stall.start} className="align-top">
                <td className="px-2 py-1">{(stall.start / 1000).toFixed(1)} s</td>
                <td className="px-2 py-1 text-error">{((stall.end - stall.start) / 1000).toFixed(1)} s{stall.ongoing ? ', still waiting' : ''}</td>
                <td className="px-2 py-1">{stall.position.toFixed(1)} s</td>
                <td className="px-2 py-1">
                  {found.length ? found.map((c) => (
                    <button key={c.no} type="button" onClick={() => onOpen(c.no)} className={`block text-left hover:underline ${openNo === c.no ? 'text-accent' : ''}`}>
                      #{c.no} {byNo(rows, c.no)?.rung} {c.reason}
                    </button>
                  )) : <span className="text-muted">{stall.ongoing ? 'Nothing found yet: a request still in flight is listed once it ends.' : 'No request was late or failing. Look at Failures for decode or DRM errors, and at dropped frames below.'}</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

/** Reads the newest still as a data address: the dashboard's content policy allows images from itself and data: only. */
const asDataUrl = (blob: Blob) => new Promise<string>((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.readAsDataURL(blob);
});
const clock = (session: Session, at: number) => new Date(Date.parse(session.startedAt) + at).toLocaleTimeString();

/**
 * The page's own video as Chrome drew it: the newest still, once a second while capturing, and the stills kept at
 * stall starts and quality switches. Stills only, never the stream; none while the window is hidden.
 */
function Stills({ session, qoe, rows, hidden, onOpen }: { session: Session; qoe: Qoe; rows: Row[]; hidden: boolean; onOpen: (no: number) => void }) {
  const [latest, setLatest] = useState<{ src: string; at: number } | null>(null);
  const live = session.status === SessionStatus.Recording && !hidden;
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => {
      void fetch(`${STILLS_PATH}/${LATEST_STILL}`).then(async (response) => {
        if (response.ok) setLatest({ at: Number(response.headers.get(STILL_AT_HEADER)), src: await asDataUrl(await response.blob()) });
      }).catch(() => {});
    }, 1000);
    return () => clearInterval(timer);
  }, [live]);
  const requests = useMemo(() => rows.map((r) => r.request), [rows]);
  const kept = session.stills ?? [];
  const shown = live ? latest : null;
  if (!shown && !kept.length) return null;
  // A kept still opens the likeliest cause of the stall it shows.
  const stallAt = (at: number) => qoe.stalls.find((st) => Math.abs(st.start - at) < 2000);
  return (
    <section className="mb-3 flex items-start gap-3">
      {shown && (
        <figure className="shrink-0">
          <img src={shown.src} alt="Still of the page's video" className="w-80 border border-line" />
          <figcaption className="text-muted">Still frame from the page's own video · {clock(session, shown.at)} · not the stream{session.drmKeysAttached ? ` · ${PROTECTED_STILL}` : ''}</figcaption>
        </figure>
      )}
      {kept.length > 0 && (
        <div className="min-w-0">
          <h2 className="font-semibold">At stalls and switches<span className="ml-2 font-normal text-muted">{kept.length} kept</span></h2>
          <div className="flex flex-wrap gap-1">
            {kept.map((still) => {
              const stall = still.reason === StillReason.Waiting ? stallAt(still.at) : undefined;
              const cause = stall && stallCauses(stall, requests)[0];
              const label = still.reason === StillReason.Switch ? `switch to ${still.height}p` : stall ? `stall, ${((stall.end - stall.start) / 1000).toFixed(1)} s` : 'waiting';
              return (
                <button key={still.file} type="button" disabled={!cause} onClick={() => cause && onOpen(cause.no)} title={cause ? `Open #${cause.no}: ${cause.reason}` : label} className="text-left text-muted enabled:hover:text-accent">
                  <img src={`${STILLS_PATH}/${still.file}`} alt={label} className="w-24 border border-line" />
                  <span className="block">{clock(session, still.at)} {label}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
