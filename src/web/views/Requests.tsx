import type { ColDef, GridApi } from 'ag-grid-community';
import { AgGridReact } from 'ag-grid-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Input, SearchField, ToggleButton } from 'react-aria-components';
import { Group, Panel, Separator } from 'react-resizable-panels';
import type { StreamRequest } from '../../shared/capture.ts';
import { cmcdNote } from '../../shared/cmcd.ts';
import { Api } from '../../shared/constants.ts';
import type { PacketCapture } from '../../shared/session.ts';
import { useFetched } from '../useSession.ts';
import { bytes, ms } from '../format.ts';
import { GRID_THEME } from '../grid.ts';
import { requestNodes } from '../nodes.ts';
import { FILTER_HINT, filterRows, rowClass, type Row } from '../rows.ts';
import { DetailTree } from './DetailTree.tsx';
import { RawText } from './RawText.tsx';

const number = (digits: number, unit = '') => ({ value }: { value?: number | null }) => (value === undefined || value === null ? '' : value.toFixed(digits) + unit);
const right = { type: 'rightAligned' } as const;
const COLUMNS: ColDef<Row>[] = [
  { field: 'no', headerName: 'No.', width: 60, ...right },
  { field: 'time', headerName: 'Time', width: 76, valueFormatter: number(3), ...right },
  { field: 'by', headerName: 'By', width: 64, headerTooltip: 'BitDog fetches one segment of each rung the player skips, to compare the rungs.' },
  { field: 'type', headerName: 'Type', width: 78 },
  { field: 'rung', headerName: 'Rung', width: 92 },
  { field: 'seq', headerName: 'Sequence', width: 88, ...right },
  { field: 'status', headerName: 'Status', width: 72 },
  { field: 'issue', headerName: 'Issues', width: 150, tooltipField: 'issue' },
  { field: 'size', headerName: 'Size', width: 78, valueFormatter: ({ value }) => bytes(value), ...right },
  { field: 'ttfb', headerName: 'First byte', width: 82, valueFormatter: ({ value }) => ms(value), ...right },
  { field: 'download', headerName: 'Download', width: 84, valueFormatter: ({ value }) => ms(value), ...right },
  { field: 'speed', headerName: '× real time', width: 86, valueFormatter: number(1, '×'), ...right },
  { field: 'kbps', headerName: 'Bitrate', width: 86, valueFormatter: number(0, ' kbps'), ...right },
  { field: 'res', headerName: 'Picture', width: 88 },
  { field: 'fps', headerName: 'fps', width: 56, ...right },
  { field: 'gop', headerName: 'GOP', width: 60, valueFormatter: number(2, ' s'), ...right },
  { field: 'cache', headerName: 'Cache', width: 64 },
  { field: 'cdn', headerName: 'CDN', width: 110 },
  { field: 'protocol', headerName: 'Protocol', width: 78 },
  { field: 'server', headerName: 'Server', width: 140 },
  { field: 'cmcd', headerName: 'CMCD', width: 90, headerTooltip: 'Common Media Client Data the player sent: its session id, or yes.' },
  { field: 'file', headerName: 'File', minWidth: 180, flex: 1 },
];
/** Rows per page: a long session holds tens of thousands. */
const PAGE_SIZE = 1000;
const DEFAULT_COLUMN: ColDef<Row> = { sortable: true, resizable: true, suppressHeaderMenuButton: true };

/** `packets` says whether packet-level numbers exist, and why not. */
export function Requests({ rows, pageOpened, packets }: { rows: Row[]; pageOpened: boolean; packets: PacketCapture }) {
  const [query, setQuery] = useState('');
  const [follow, setFollow] = useState(true);
  const [selectedNo, setSelectedNo] = useState<number | null>(null);
  const grid = useRef<GridApi<Row>>(null);
  const { shown, error } = useMemo(() => {
    try {
      return { shown: filterRows(rows, query), error: false };
    } catch {
      return { shown: rows, error: true };
    }
  }, [rows, query]);
  const selected = selectedNo === null ? undefined : rows[selectedNo - 1];
  useEffect(() => {
    if (!follow || !shown.length) return;
    grid.current?.paginationGoToLastPage();
    grid.current?.ensureIndexVisible(shown.length - 1, 'bottom');
  }, [follow, shown]);
  return (
    <div className="flex h-full flex-col">
      <CaptureNote rows={rows} packets={packets} />
      <CmcdNote rows={rows} />
      {!pageOpened && <p className="border-b border-line px-3 py-1 text-muted">No page was opened, so BitDog plays the player’s part: it reloads every playlist and fetches each new segment of every rung itself.</p>}
      <div className="flex items-center gap-2 border-b border-line px-2 py-1.5">
        <SearchField aria-label="Filter" value={query} onChange={setQuery} className="min-w-0 flex-1">
          <Input spellCheck="false" placeholder={FILTER_HINT} className={`w-full rounded border px-2 py-0.5 font-mono select-text placeholder:text-muted ${error ? 'border-error' : query ? 'border-accent' : 'border-line'}`} />
        </SearchField>
        <span className="text-muted">{error ? 'Not a complete filter yet' : query ? `${shown.length.toLocaleString()} of ${rows.length.toLocaleString()}` : ''}</span>
        <ToggleButton isSelected={follow} onChange={setFollow} className="rounded border border-line px-2 py-0.5 selected:bg-select">Follow newest</ToggleButton>
      </div>
      <Group orientation="vertical" className="min-h-0 flex-1">
        <Panel defaultSize="55%" minSize="15%">
          <AgGridReact<Row>
            theme={GRID_THEME} rowData={shown} columnDefs={COLUMNS} defaultColDef={DEFAULT_COLUMN} getRowId={({ data }) => String(data.no)} getRowClass={({ data }) => data && rowClass(data)}
            rowSelection={{ mode: 'singleRow', checkboxes: false, enableClickSelection: true }} animateRows={false} suppressCellFocus={false}
            pagination paginationPageSize={PAGE_SIZE} paginationPageSizeSelector={[PAGE_SIZE, PAGE_SIZE * 5]}
            onGridReady={({ api }) => { grid.current = api; }}
            onRowSelected={({ node, data }) => { if (node.isSelected() && data) setSelectedNo(data.no); }}
            onRowClicked={() => setFollow(false)}
            onCellFocused={({ rowIndex, api }) => {
              if (rowIndex === null) return;
              setFollow(false);
              api.getDisplayedRowAtIndex(rowIndex)?.setSelected(true, true);
            }}
          />
        </Panel>
        <Separator className="h-1 bg-line hover:bg-accent" />
        <Panel defaultSize="45%" minSize="15%">{selected ? <Selected key={selected.no} row={selected} /> : <p className="p-3 text-muted">Select a request to see its timing, connection, headers and what is inside it.</p>}</Panel>
      </Group>
    </div>
  );
}

/** Whether the player sends CMCD, which ties its requests to CDN logs. */
function CmcdNote({ rows }: { rows: Row[] }) {
  const note = useMemo(() => cmcdNote(rows.map((r) => r.request)), [rows]);
  return note && <p className="border-b border-line px-3 py-1 text-muted">{note}</p>;
}

/** Every time in this list comes from Chrome. Says what packet capture would add, and why it is missing. */
function CaptureNote({ rows, packets }: { rows: Row[]; packets: PacketCapture }) {
  const quic = rows.some((r) => /^h3|quic/i.test(r.protocol));
  if (packets.available && !quic) return null;
  const http3 = quic ? ' Some responses came over HTTP/3, where a capture only sees round-trip time during the connection handshake.' : '';
  return <p className="border-b border-line bg-bar px-3 py-1 text-warn">Times are measured by Chrome. Round-trip time and retransmits per server need a packet capture: {packets.reason}{http3}</p>;
}

/** One request opened: its decoded tree beside its raw body. */
export function Selected({ row }: { row: Row }) {
  const [line, setLine] = useState<number | null>(null);
  // Bodies stay with the engine until a row is opened.
  const full = useFetched<StreamRequest>(`${Api.requests}/${row.no}`);
  const nodes = useMemo(() => requestNodes(full ? { ...row, request: full } : row), [row, full]);
  const { text, head } = full ?? {};
  return (
    <Group orientation="horizontal" className="h-full">
      <Panel minSize="25%"><DetailTree nodes={nodes} onSelectLine={setLine} /></Panel>
      <Separator className="w-1 bg-line hover:bg-accent" />
      <Panel minSize="25%">{text || head ? <RawText text={text} head={head} line={line} /> : <p className="p-3 text-muted">{full ? 'The body of this response was not kept.' : 'Loading…'}</p>}</Panel>
    </Group>
  );
}
