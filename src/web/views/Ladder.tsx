import type { ColDef, ColGroupDef } from 'ag-grid-community';
import { AgGridReact } from 'ag-grid-react';
import { useMemo, useState } from 'react';
import { ToggleButton, ToggleButtonGroup } from 'react-aria-components';
import { Group, Panel, Separator } from 'react-resizable-panels';
import { Api, DocumentKind } from '../../shared/constants.ts';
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
  & Partial<Record<'declaredFps' | 'realFps' | 'peak' | 'average' | 'realPeak' | 'realAverage' | 'gop' | 'segments' | 'captured', number>> & { id: string };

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
    { field: 'gop', headerName: 'GOP', width: 64, valueFormatter: ({ value }) => (value ? `${value.toFixed(2)} s` : ''), ...right },
  ] },
  { headerName: 'Playlist', children: [
    { field: 'type', headerName: 'Type', width: 88 }, { field: 'tracks', headerName: 'Tracks', width: 100 }, { field: 'format', headerName: 'Format', width: 84 }, { field: 'target', headerName: 'Target', width: 64 },
    { field: 'segments', headerName: 'Segments', width: 80, ...right }, { field: 'window', headerName: 'Window', width: 90 }, { field: 'pdt', headerName: 'Program date time', width: 120 }, { field: 'loadedBy', headerName: 'Loaded by', minWidth: 120, flex: 1 },
  ] },
];

/** What each rung promises beside what its segments really are. */
export function Ladder({ streams, rows }: { streams: Stream[]; rows: Row[] }) {
  const [streamId, setStreamId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [line, setLine] = useState<number | null>(null);
  const stream = streams.find((s) => s.root.id === streamId) ?? streams[0];
  const rungs = useMemo(() => (stream ? toRungs(stream, rows) : []), [stream, rows]);
  if (!stream) return <p className="p-3 text-muted">No manifest has been read yet.</p>;
  const documents = [stream.root, ...stream.playlists.flatMap((p) => p.document ?? [])];
  const selected = documents.find((d) => d.id === selectedId) ?? stream.root;
  const select = (id: string) => {
    setSelectedId(id);
    setLine(null);
  };
  return (
    <div className="flex h-full flex-col">
      {streams.length > 1 && (
        <ToggleButtonGroup aria-label="Streams on this page" disallowEmptySelection selectedKeys={[stream.root.id]} onSelectionChange={([id]) => { setStreamId(String(id)); select(String(id)); }} className="flex gap-1 overflow-x-auto border-b border-line px-2 py-1">
          {streams.map((s, i) => <ToggleButton key={s.root.id} id={s.root.id} className="shrink-0 rounded px-2 py-0.5 selected:bg-select">{i === 0 ? 'Main video' : `Also loaded: ${new URL(s.root.url).host}`}</ToggleButton>)}
        </ToggleButtonGroup>
      )}
      <Group orientation="vertical" className="min-h-0 flex-1">
        <Panel defaultSize="45%" minSize="15%">
          <AgGridReact<Rung>
            theme={GRID_THEME} rowData={rungs} columnDefs={COLUMNS} getRowId={({ data }) => data.id} rowSelection={{ mode: 'singleRow', checkboxes: false, enableClickSelection: true }}
            onRowClicked={({ data }) => data && select(data.id)}
          />
        </Panel>
        <Separator className="h-1 bg-line hover:bg-accent" />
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

function Decoded({ document, line, onSelectLine }: { document: CapturedDocument; line: number | null; onSelectLine: (line: number | null) => void }) {
  // Media playlist texts stay with the engine until one is opened; the newest is fetched again when it changes.
  const fetched = useFetched<{ text: string }>(document.text ? null : `${Api.documents}/${document.id}?at=${document.textAt}`);
  const text = document.text || fetched?.text;
  if (text === undefined) return <p className="p-3 text-muted">Loading the playlist…</p>;
  return (
    <Group orientation="horizontal" className="min-h-0 flex-1">
      <Panel minSize="25%"><DetailTree nodes={playlistNodes(text, document.url)} onSelectLine={onSelectLine} /></Panel>
      <Separator className="w-1 bg-line hover:bg-accent" />
      <Panel minSize="25%"><RawText text={text} line={line} /></Panel>
    </Group>
  );
}

function toRungs(stream: Stream, rows: Row[]): Rung[] {
  const playlists: StreamPlaylist[] = stream.root.kind === DocumentKind.HlsMedia ? [{ url: stream.root.url, document: stream.root }] : stream.playlists;
  const byDocument = Map.groupBy(rows.filter((r) => r.request.tracks?.length), (r) => r.request.documentId);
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
      gop: gops.length ? Math.max(...gops) : undefined, type: media?.playback ?? (failure ? 'failed' : 'loading'), tracks: document?.tracks?.join(' + ') ?? '', format: media?.format ?? '',
      target: media?.targetDuration ? `${media.targetDuration} s` : '', segments: media?.segments, window: media ? seconds(media.windowSeconds) : '',
      pdt: media ? (media.programDateTime ? 'yes' : 'no') : '', loadedBy: failure ?? (document?.playerLoads ? `player, ${document.playerLoads}×` : 'BitDog only'),
    };
  });
}
