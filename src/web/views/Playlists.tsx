import type { ColDef } from 'ag-grid-community';
import { AgGridReact } from 'ag-grid-react';
import CachePolicy from 'http-cache-semantics';
import { useMemo, useState } from 'react';
import { Group, Panel, Separator } from 'react-resizable-panels';
import { RequestRole } from '../../shared/constants.ts';
import { ms } from '../format.ts';
import { GRID_THEME } from '../grid.ts';
import type { Row } from '../rows.ts';
import { Selected } from './Requests.tsx';
import { byNo } from '../../shared/capture.ts';

/** A live playlist unchanged for longer than this many target durations is stale (Eyevinn's hls-monitor uses the same idea). */
const STALE_TARGETS = 1.5;
/** CDN guidance for live HLS: cache a playlist for at most half a segment, so a reload sees each new one. */
const TTL_TARGETS = 0.5;

/** One load of a playlist, beside the load before it. */
type Load = {
  no: number; time: number; rung: string; by: string; status: string | number; changed: string; first?: number; last?: number; segments?: number; window?: number; target?: number;
  /** Seconds since the previous load of this playlist, and since its text last changed. */
  interval?: number; unchangedFor?: number; ttfb?: number; cacheControl: string; age: string; cache: string;
  /** Seconds a shared cache may serve this answer without asking again. */
  ttl?: number; flags: string; row: Row;
};

const s = (digits: number) => ({ value }: { value?: number | null }) => (value === undefined || value === null ? '' : `${value.toFixed(digits)} s`);
const right = { type: 'rightAligned' } as const;
const COLUMNS: ColDef<Load>[] = [
  { field: 'no', headerName: 'No.', width: 60, ...right },
  { field: 'time', headerName: 'Time', width: 76, valueFormatter: ({ value }) => value.toFixed(3), ...right },
  { field: 'rung', headerName: 'Rung', width: 100 },
  { field: 'by', headerName: 'By', width: 64 },
  { field: 'status', headerName: 'Status', width: 64 },
  { field: 'flags', headerName: 'Flags', width: 160, tooltipField: 'flags', cellClass: 'text-warn' },
  { field: 'changed', headerName: 'Text', width: 72, headerTooltip: 'new: the playlist changed since its previous load; same: it did not.' },
  { field: 'first', headerName: 'First seq', width: 82, ...right },
  { field: 'last', headerName: 'Last seq', width: 82, ...right },
  { field: 'segments', headerName: 'Segments', width: 80, ...right },
  { field: 'window', headerName: 'Window', width: 72, valueFormatter: s(1), ...right },
  { field: 'target', headerName: 'Target', width: 64, valueFormatter: s(0), ...right },
  { field: 'interval', headerName: 'Since last load', width: 110, valueFormatter: s(2), ...right },
  { field: 'unchangedFor', headerName: 'Unchanged for', width: 110, valueFormatter: s(2), ...right },
  { field: 'ttfb', headerName: 'First byte', width: 82, valueFormatter: ({ value }) => ms(value), ...right },
  { field: 'ttl', headerName: 'CDN TTL', width: 76, valueFormatter: s(1), headerTooltip: 'How long a shared cache may serve this answer, from Cache-Control, Expires and Age.', ...right },
  { field: 'age', headerName: 'Age', width: 56, ...right },
  { field: 'cache', headerName: 'Cache', width: 64 },
  { field: 'cacheControl', headerName: 'Cache-Control', minWidth: 180, flex: 1 },
];

/**
 * Every load of every playlist: how often it was reloaded, whether it moved on, and how long the CDN may keep it.
 * A live playlist that stops changing, or that a CDN caches for longer than half a segment, starves the player.
 */
/** `startedAt`: when the session began, in ms since 1970; request times count from it. */
export function Playlists({ rows, startedAt }: { rows: Row[]; startedAt: number }) {
  const [selectedNo, setSelectedNo] = useState<number | null>(null);
  const loads = useMemo(() => toLoads(rows, startedAt), [rows, startedAt]);
  const flagged = loads.filter((l) => l.flags).length;
  const selected = selectedNo === null ? undefined : byNo(rows, selectedNo);
  return (
    <div className="flex h-full flex-col">
      <p className="border-b border-line px-3 py-1 text-muted">
        {loads.length.toLocaleString()} loads{flagged > 0 && <span className="text-warn">, {flagged} flagged</span>}. A live playlist is flagged when unchanged for over {STALE_TARGETS}× its target duration, or when a CDN may cache it for over {TTL_TARGETS}× the target.
      </p>
      <Group orientation="vertical" className="min-h-0 flex-1">
        <Panel defaultSize="55%" minSize="15%">
          <AgGridReact<Load>
            theme={GRID_THEME} rowData={loads} columnDefs={COLUMNS} getRowId={({ data }) => String(data.no)} getRowClass={({ data }) => (data?.flags ? 'row-warning' : data?.changed === 'same' ? 'row-aborted' : '')}
            defaultColDef={{ sortable: true, resizable: true, suppressHeaderMenuButton: true }} rowSelection={{ mode: 'singleRow', checkboxes: false, enableClickSelection: true }}
            pagination paginationPageSize={1000} paginationPageSizeSelector={false} onRowClicked={({ data }) => data && setSelectedNo(data.no)}
          />
        </Panel>
        <Separator className="split" />
        <Panel defaultSize="45%" minSize="15%">{selected ? <Selected key={selected.no} row={selected} /> : <p className="p-3 text-muted">Select a load to see the playlist text it returned and its headers.</p>}</Panel>
      </Group>
    </div>
  );
}

function toLoads(rows: Row[], startedAt: number): Load[] {
  const before = new Map<string, { at: number; changedAt: number }>();
  return rows.filter((r) => r.type === RequestRole.Playlist && r.request.documentId).map((row): Load => {
    const { request } = row;
    const facts = request.facts;
    const previous = before.get(request.documentId!);
    const changed = request.sameTextAs === undefined;
    // When the server answered: a slow answer is not a stale playlist.
    const answeredAt = row.time + (row.ttfb ?? 0) / 1000;
    const changedAt = changed || !previous ? answeredAt : previous.changedAt;
    before.set(request.documentId!, { at: row.time, changedAt });
    const target = facts?.targetDuration;
    const live = facts?.playback === 'Live';
    const ttl = typeof row.status === 'number' && row.status < 400 ? ttlOf(row, startedAt + row.time * 1000 + (row.ttfb ?? 0)) : undefined;
    const unchangedFor = previous ? answeredAt - changedAt : undefined;
    const flags = live && target ? [
      unchangedFor !== undefined && unchangedFor > target * STALE_TARGETS && `Stale: no change for ${unchangedFor.toFixed(1)} s`,
      ttl !== undefined && ttl > target * TTL_TARGETS && `CDN may cache it ${ttl.toFixed(0)} s`,
    ].filter(Boolean).join('; ') : '';
    const header = (name: string) => request.responseHeaders[name] ?? '';
    return {
      no: row.no, time: row.time, rung: row.rung || 'playlist', by: row.by, status: row.status, changed: changed ? 'new' : 'same', first: facts?.firstSequence, last: facts?.lastSequence,
      segments: facts?.segments, window: facts?.windowSeconds, target, interval: previous && row.time - previous.at, unchangedFor, ttfb: row.ttfb,
      cacheControl: header('cache-control'), age: header('age'), cache: row.cache, ttl, flags, row,
    };
  });
}

/** Seconds a shared cache such as a CDN may serve this answer, by HTTP caching rules (RFC 9111). */
function ttlOf(row: Row, answeredAt: number): number | undefined {
  const { request } = row;
  if (!request.responseHeaders['cache-control'] && !request.responseHeaders.expires) return undefined;
  // The policy's clock is held at the moment the answer came, so a saved session reads the same later.
  const AtAnswer = class extends CachePolicy { now() { return answeredAt; } };
  const policy = new AtAnswer({ url: request.url, method: request.method, headers: request.requestHeaders }, { status: row.status as number, headers: request.responseHeaders }, { shared: true });
  return policy.storable() ? policy.timeToLive() / 1000 : 0;
}
