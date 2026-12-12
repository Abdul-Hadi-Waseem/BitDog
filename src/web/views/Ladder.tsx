import type { ColDef, ColGroupDef, GridApi } from 'ag-grid-community';
import { AgGridReact } from 'ag-grid-react';
import { useMemo, useRef, useState } from 'react';
import { Button, ToggleButton, ToggleButtonGroup } from 'react-aria-components';
import { Group, Panel, Separator } from 'react-resizable-panels';
import { bitrateFindings, rungBits, type BitrateFinding } from '../../shared/bitrate.ts';
import { Api, DocumentKind } from '../../shared/constants.ts';
import { Severity } from '../../shared/issues.ts';
import { useFetched } from '../useSession.ts';
import type { CapturedDocument } from '../../shared/session.ts';
import { rungName, type Stream, type StreamPlaylist } from '../../shared/streams.ts';
import { bitrate, seconds } from '../format.ts';
import { GRID_THEME } from '../grid.ts';
import { playlistNodes } from '../nodes.ts';
import type { Row } from '../rows.ts';
import { DetailTree } from './DetailTree.tsx';
import { RawText } from './RawText.tsx';

type Rung = Record<'name' | 'declaredSize' | 'realSize' | 'codecs' | 'type' | 'format' | 'target' | 'window' | 'pdt' | 'tracks' | 'loadedBy', string>
  & Partial<Record<'declaredFps' | 'realFps' | 'peak' | 'average' | 'realPeak' | 'realAverage' | 'gop' | 'bpp' | 'segments' | 'captured', number>> & { id: string };

const FINDING_TONE: Readonly<Record<Severity, string>> = { [Severity.Error]: 'text-error', [Severity.Warning]: 'text-warn', [Severity.Info]: 'text-info' };

/** A measured bitrate further than this share over the declared one is a discrepancy, as in the request checks. */
const TOLERANCE = 0.1;
/** Frames per second closer than this count as the same rate. */
const FPS_TOLERANCE = 0.5;

const rate = ({ value }: { value?: number | null }) => bitrate(value ?? undefined);
const right = { type: 'rightAligned' } as const;
const COLUMNS: (ColDef<Rung> | ColGroupDef<Rung>)[] = [
  { field: 'name', headerName: 'Rung', width: 130, pinned: 'left' },
  { headerName: 'Declared in the manifest', children: [
    { field: 'declaredSize', headerName: 'Picture', width: 90 }, { field: 'declaredFps', headerName: 'fps', width: 60, ...right },
    { field: 'peak', headerName: 'Peak', width: 92, valueFormatter: rate, ...right }, { field: 'average', headerName: 'Average', width: 92, valueFormatter: rate, ...right }, { field: 'codecs', headerName: 'Codecs', width: 170 },
  ] },
  { headerName: 'Measured in captured segments', children: [
    { field: 'captured', headerName: 'Captured', width: 80, ...right }, { field: 'realSize', headerName: 'Picture', width: 90 }, { field: 'realFps', headerName: 'fps', width: 60, ...right },
    { field: 'realPeak', headerName: 'Peak', width: 92, valueFormatter: rate, ...right }, { field: 'realAverage', headerName: 'Average', width: 92, valueFormatter: rate, ...right },
    { field: 'bpp', headerName: 'Bits/px', headerTooltip: 'Video bits per pixel per frame: measured video kbps ÷ (width × height × fps)', width: 72, valueFormatter: ({ value }) => (value ? value.toFixed(3) : ''), ...right },
    { field: 'gop', headerName: 'GOP', width: 64, valueFormatter: ({ value }) => (value ? `${value.toFixed(2)} s` : ''), ...right },
  ] },
  { headerName: 'Playlist', children: [
    { field: 'type', headerName: 'Type', width: 88 }, { field: 'tracks', headerName: 'Tracks', width: 100 }, { field: 'format', headerName: 'Format', width: 84 }, { field: 'target', headerName: 'Target', width: 64 },
    { field: 'segments', headerName: 'Segments', width: 80, ...right }, { field: 'window', headerName: 'Window', width: 90 }, { field: 'pdt', headerName: 'Program date time', width: 120 }, { field: 'loadedBy', headerName: 'Loaded by', minWidth: 120, flex: 1 },
  ] },
];

/** What each rung promises beside what its segments really are. */
/** `onOpenRequest` opens the request a bitrate finding points at. */
export function Ladder({ streams, rows, onOpenRequest }: { streams: Stream[]; rows: Row[]; onOpenRequest?: (no: number) => void }) {
  const [streamId, setStreamId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [line, setLine] = useState<number | null>(null);
  const stream = streams.find((s) => s.root.id === streamId) ?? streams[0];
  const rungs = useMemo(() => (stream ? toRungs(stream, rows) : []), [stream, rows]);
  const findings = useMemo(() => (stream ? bitrateFindings(rows.map((r) => r.request), stream) : []), [stream, rows]);
  const grid = useRef<GridApi<Rung>>(null);
  if (!stream) return <p className="p-3 text-muted">No manifest has been read yet.</p>;
  const documents = [stream.root, ...stream.playlists.flatMap((p) => p.document ?? [])];
  const selected = documents.find((d) => d.id === selectedId) ?? stream.root;
  const select = (id: string) => {
    setSelectedId(id);
    setLine(null);
  };
  const pick = (id: string) => {
    select(id);
    const node = grid.current?.getRowNode(id);
    node?.setSelected(true, true);
    if (node) grid.current?.ensureNodeVisible(node);
  };
  return (
    <div className="flex h-full flex-col">
      {streams.length > 1 && (
        <ToggleButtonGroup aria-label="Streams on this page" disallowEmptySelection selectedKeys={[stream.root.id]} onSelectionChange={([id]) => { setStreamId(String(id)); select(String(id)); }} className="flex gap-1 overflow-x-auto border-b border-line px-2 py-1">
          {streams.map((s, i) => <ToggleButton key={s.root.id} id={s.root.id} className="shrink-0 rounded px-2 py-0.5 selected:bg-select">{i === 0 ? 'Main video' : `Also loaded: ${new URL(s.root.url).host}`}</ToggleButton>)}
        </ToggleButtonGroup>
      )}
      <Comparison rungs={rungs} selectedId={selected.id} onSelect={pick} findings={findings} onOpenRequest={onOpenRequest} />
      <Group orientation="vertical" className="min-h-0 flex-1">
        <Panel defaultSize="45%" minSize="15%">
          <AgGridReact<Rung>
            theme={GRID_THEME} rowData={rungs} columnDefs={COLUMNS} getRowId={({ data }) => data.id} rowSelection={{ mode: 'singleRow', checkboxes: false, enableClickSelection: true }}
            onGridReady={({ api }) => { grid.current = api; }} onRowClicked={({ data }) => data && select(data.id)}
          />
        </Panel>
        <Separator className="split" />
        <Panel defaultSize="55%" minSize="15%" className="flex flex-col">
          <div className="flex items-baseline gap-3 border-b border-line bg-bar px-3 py-1">
            <ToggleButton isSelected={selected === stream.root} onChange={() => select(stream.root.id)} className="rounded px-2 selected:bg-select">Manifest</ToggleButton>
            <span className="truncate text-muted select-text">{selected.url}</span>
          </div>
          <Decoded key={selected.id} document={selected} line={line} onSelectLine={setLine} />
        </Panel>
      </Group>
    </div>
  );
}

/** How a measured rung differs from its manifest entry; empty when it is as declared. */
function differences(r: Rung): string[] {
  const over = (real: number | undefined, declared: number | undefined, what: string) =>
    real && declared && real > declared * (1 + TOLERANCE) ? [`+${Math.round((real / declared - 1) * 100)}% ${what} over declared`] : [];
  return [
    ...over(r.realPeak, r.peak, 'peak'), ...over(r.realAverage, r.average, 'average'),
    ...(r.declaredSize && r.realSize && r.declaredSize !== r.realSize ? [`picture ${r.realSize}, not ${r.declaredSize}`] : []),
    ...(r.declaredFps && r.realFps && Math.abs(r.declaredFps - r.realFps) > FPS_TOLERANCE ? [`${r.realFps} fps, not ${r.declaredFps}`] : []),
  ];
}

/** Each rung's declared bitrate (outlined) against its measured peak (light) and average (solid), with picture, fps, GOP and codecs. */
function Comparison({ rungs, selectedId, onSelect, findings, onOpenRequest }: { rungs: Rung[]; selectedId: string; onSelect: (id: string) => void; findings: BitrateFinding[]; onOpenRequest?: (no: number) => void }) {
  const shown = rungs.filter((r) => r.peak);
  if (!shown.length) return null;
  const scale = Math.max(...shown.flatMap((r) => [r.peak ?? 0, r.realPeak ?? 0]));
  const width = (value = 0) => `${(value / scale) * 100}%`;
  const measured = shown.filter((r) => r.captured);
  const differing = measured.map((r) => ({ r, list: differences(r) })).filter((x) => x.list.length);
  return (
    <section aria-label="Declared against measured" className="max-h-[45%] shrink-0 overflow-auto border-b border-line">
      <p className="border-b border-line bg-bar px-3 py-1.5 font-semibold">
        {!measured.length ? <span className="font-normal text-muted">No segment has been measured yet: each rung is compared once one of its segments is read.</span>
          : differing.length ? <span className="text-warn">⚠ {differing.length} of {shown.length} rungs differ from the manifest: {differing.map(({ r, list }) => `${r.name} (${list.join(', ')})`).join('; ')}</span>
            : <span className="text-good">✓ All {measured.length} measured rungs as declared</span>}
      </p>
      {findings.length > 0 && (
        <ul aria-label="Bitrate checks" className="border-b border-line px-3 py-1 text-[12px]">
          {findings.map((f, i) => (
            <li key={i} title={`${f.meaning} Expected: ${f.expected}.`} className={FINDING_TONE[f.severity]}>
              {f.severity === Severity.Info ? 'ℹ' : '⚠'} {f.check} ({f.rung}): {f.measured}
              {f.requestNo !== undefined && <> · <Button onPress={() => onOpenRequest?.(f.requestNo!)} isDisabled={!onOpenRequest} className="num underline disabled:no-underline">#{f.requestNo}</Button></>}
            </li>
          ))}
        </ul>
      )}
      <div className="grid grid-cols-[6rem_minmax(12rem,1fr)_auto_auto_auto_auto_minmax(14rem,auto)] items-center gap-x-4 px-3 py-1 text-[12px]">
        <span className="text-muted">Rung</span><span className="text-muted">Bitrate: declared ▭ · measured peak ░ · average █</span>
        <span className="text-muted">Picture</span><span className="text-muted">fps</span><span className="text-muted">GOP</span><span className="text-muted">Codecs</span><span className="text-muted">Verdict</span>
        {shown.map((r) => {
          const list = differences(r);
          const tone = list.length ? 'bg-warn' : 'bg-info';
          return (
            <Button key={r.id} onPress={() => onSelect(r.id)} aria-label={`${r.name}: ${list.length ? list.join(', ') : r.captured ? 'as declared' : 'not measured'}`}
              className={`col-span-full grid grid-cols-subgrid items-center rounded py-0.5 text-left hover:bg-raised ${r.id === selectedId ? 'bg-select' : ''}`}>
              <span className="font-semibold">{r.name}</span>
              <span className="flex flex-col gap-0.5" title={`declared ${bitrate(r.peak)}, measured peak ${bitrate(r.realPeak) || '–'}, average ${bitrate(r.realAverage) || '–'}`}>
                <span className="relative h-2.5">
                  <span className={`absolute inset-y-0 left-0 rounded-sm opacity-35 ${tone}`} style={{ width: width(r.realPeak) }} />
                  <span className="absolute inset-y-0 left-0 rounded-sm border border-line-strong" style={{ width: width(r.peak) }} />
                </span>
                <span className="relative h-1.5"><span className={`absolute inset-y-0 left-0 rounded-sm ${tone}`} style={{ width: width(r.realAverage) }} /></span>
                <span className="num text-muted">{bitrate(r.peak)} → {r.realPeak ? `${bitrate(r.realPeak)} peak, ${bitrate(r.realAverage)} avg` : 'not measured'}</span>
              </span>
              <span className="num">{r.declaredSize || r.realSize || '–'}{r.declaredSize && r.realSize && r.realSize !== r.declaredSize ? <span className="text-warn"> → {r.realSize}</span> : ''}</span>
              <span className="num">{r.declaredFps ?? (r.realFps ? <span title="Not declared; measured">{r.realFps}</span> : '–')}{r.declaredFps && r.realFps && r.realFps !== r.declaredFps ? <span className={list.some((d) => d.includes('fps')) ? 'text-warn' : ''}> → {r.realFps}</span> : ''}</span>
              <span className="num">{r.gop ? `${r.gop.toFixed(2)} s` : '–'}</span>
              <span className="num truncate text-muted">{r.codecs || '–'}</span>
              <span>{list.length ? <span className="text-warn">⚠ {list.join(', ')}</span> : r.captured ? <span className="text-good">✓ as declared</span> : <span className="text-muted">not measured yet</span>}
                {[...new Set(findings.filter((f) => f.rung === r.name).map((f) => f.check))].map((check) => <span key={check} className="text-warn"> · ⚠ {check.toLowerCase()}</span>)}</span>
            </Button>
          );
        })}
      </div>
    </section>
  );
}

function Decoded({ document, line, onSelectLine }: { document: CapturedDocument; line: number | null; onSelectLine: (line: number | null) => void }) {
  // Media playlist texts stay with the engine until one is opened; the newest is fetched again when it changes.
  const fetched = useFetched<{ text: string }>(document.text ? null : `${Api.documents}/${document.id}?at=${document.textAt}`);
  const text = document.text || fetched?.text;
  if (text === undefined) return <p className="p-3 text-muted">Loading the playlist…</p>;
  return (
    <Group orientation="horizontal" className="min-h-0 flex-1">
      <Panel minSize="25%"><DetailTree nodes={playlistNodes(text, document.url)} onSelectLine={onSelectLine} /></Panel>
      <Separator className="split" />
      <Panel minSize="25%"><RawText text={text} line={line} /></Panel>
    </Group>
  );
}

function toRungs(stream: Stream, rows: Row[]): Rung[] {
  const playlists: StreamPlaylist[] = stream.root.kind === DocumentKind.HlsMedia ? [{ url: stream.root.url, document: stream.root }] : stream.playlists;
  const byDocument = Map.groupBy(rows.filter((r) => r.request.tracks?.length), (r) => r.request.documentId);
  const bpp = new Map(rungBits(rows.map((r) => r.request), stream).map((b) => [b.id, b.bpp]));
  return playlists.map((playlist): Rung => {
    const { document, variant, failure, url } = playlist;
    const media = document?.facts;
    const segments = document ? (byDocument.get(document.id) ?? []) : [];
    const rates = segments.map((s) => (s.kbps ?? 0) * 1000);
    const gops = segments.flatMap((s) => s.gop ?? []);
    const latest = segments.at(-1);
    return {
      id: document?.id ?? url, name: rungName(playlist), declaredSize: variant?.height ? `${variant.width}×${variant.height}` : '', declaredFps: variant?.fps, peak: variant?.bandwidth, average: variant?.averageBandwidth, codecs: variant?.codecs ?? '',
      captured: segments.length, realSize: latest?.res ?? '', realFps: latest?.fps, realPeak: rates.length ? Math.max(...rates) : undefined, realAverage: rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : undefined,
      gop: gops.length ? Math.max(...gops) : undefined, bpp: document && bpp.get(document.id), type: media?.playback ?? (failure ? 'failed' : 'loading'), tracks: document?.tracks?.join(' + ') ?? '', format: media?.format ?? '',
      target: media?.targetDuration ? `${media.targetDuration} s` : '', segments: media?.segments, window: media ? seconds(media.windowSeconds) : '',
      pdt: media ? (media.programDateTime ? 'yes' : 'no') : '', loadedBy: failure ?? (document?.playerLoads ? `player, ${document.playerLoads}×` : 'BitDog only'),
    };
  });
}
