import type { ColDef, ColGroupDef } from 'ag-grid-community';
import { AgGridReact } from 'ag-grid-react';
import { useMemo } from 'react';
import type { ServerStats } from '../../shared/capture.ts';
import type { PacketCapture } from '../../shared/session.ts';
import { bytes } from '../format.ts';
import { GRID_THEME } from '../grid.ts';
import type { Row } from '../rows.ts';

type Server = Partial<ServerStats> & { server: string; cdn: string; requests: number; bytes: number; failed: number; protocol: string; firstByte?: number };

const ms = ({ value }: { value?: number | null }) => (value === undefined || value === null ? '' : `${value} ms`);
const right = { type: 'rightAligned' } as const;
const COLUMNS: (ColDef<Server> | ColGroupDef<Server>)[] = [
  { field: 'server', headerName: 'Server', width: 190 },
  { field: 'cdn', headerName: 'CDN and location', width: 150 },
  { field: 'protocol', headerName: 'Protocol', width: 90 },
  { field: 'requests', headerName: 'Requests', width: 90, ...right },
  { field: 'failed', headerName: 'Failed', width: 74, ...right, cellClass: ({ value }) => (value ? 'text-error' : '') },
  { field: 'bytes', headerName: 'Received', width: 96, valueFormatter: ({ value }) => bytes(value), ...right },
  { field: 'firstByte', headerName: 'First byte, median', width: 130, valueFormatter: ms, ...right, headerTooltip: 'Measured by Chrome' },
  { headerName: 'Measured from packets', children: [
    { field: 'handshakeRtt', headerName: 'Handshake RTT', width: 116, valueFormatter: ms, ...right },
    { field: 'rttMin', headerName: 'RTT min', width: 84, valueFormatter: ms, ...right },
    { field: 'rttMedian', headerName: 'RTT median', width: 96, valueFormatter: ms, ...right },
    { field: 'rttMax', headerName: 'RTT max', width: 84, valueFormatter: ms, ...right },
    { field: 'rttSamples', headerName: 'Samples', width: 80, ...right },
    { field: 'retransmits', headerName: 'Retransmits', width: 100, ...right, cellClass: ({ value }) => (value ? 'text-warn' : '') },
    { field: 'lost', headerName: 'Lost', width: 70, ...right, cellClass: ({ value }) => (value ? 'text-warn' : '') },
  ] },
];

/** Every server the stream came from: what Chrome saw, and what the packets add. */
export function Servers({ rows, servers, packets }: { rows: Row[]; servers: ServerStats[]; packets: PacketCapture }) {
  const list = useMemo(() => {
    const measured = new Map(servers.map((s) => [s.server, s]));
    return [...Map.groupBy(rows.filter((r) => r.server), (r) => r.server)].map(([server, list]): Server => {
      const waits = list.flatMap((r) => r.ttfb ?? []).toSorted((a, b) => a - b);
      return {
        ...measured.get(server), server, cdn: list.find((r) => r.cdn)?.cdn ?? '', protocol: [...new Set(list.map((r) => r.protocol))].join(', '), requests: list.length,
        failed: list.filter((r) => typeof r.status !== 'number' || r.status >= 400).length, bytes: list.reduce((sum, r) => sum + (r.size ?? 0), 0),
        firstByte: waits.length ? Math.round(waits[Math.floor(waits.length / 2)]!) : undefined,
      };
    });
  }, [rows, servers]);
  return (
    <div className="flex h-full flex-col">
      {!packets.available && <p className="border-b border-line bg-bar px-3 py-1 text-warn">Round-trip time and retransmits need a packet capture: {packets.reason}</p>}
      {list.some((s) => s.quic) && <p className="border-b border-line px-3 py-1 text-muted">HTTP/3 servers send encrypted packets, so a capture cannot measure their round trips or retransmits.</p>}
      <div className="min-h-0 flex-1">
        {list.length ? <AgGridReact<Server> theme={GRID_THEME} rowData={list} columnDefs={COLUMNS} getRowId={({ data }) => data.server} /> : <p className="p-3 text-muted">No server has answered yet. Servers appear here as the player loads from them.</p>}
      </div>
    </div>
  );
}
