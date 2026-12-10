import type { ColDef, ColGroupDef } from 'ag-grid-community';
import { AgGridReact } from 'ag-grid-react';
import { useMemo, useState } from 'react';
import { Button, ListBox, ListBoxItem, Popover, Select, SelectValue } from 'react-aria-components';
import { Group, Panel, Separator } from 'react-resizable-panels';
import { byNo, type CaptureInterface, type Connection } from '../../shared/capture.ts';
import { linkRequests, PacketsApi, PCAP_EXTENSION, type LinkedRequest } from '../../shared/packets.ts';
import type { Session } from '../../shared/session.ts';
import { BUTTON } from '../OpenStream.tsx';
import { bytes, ms } from '../format.ts';
import { GRID_THEME } from '../grid.ts';
import type { Row } from '../rows.ts';
import { useFetched } from '../useSession.ts';
import { Selected } from './Requests.tsx';

type Line = Connection & { protocol: string; requests: LinkedRequest[]; time: number; duration: number };

const right = { type: 'rightAligned' } as const;
const msCell = ({ value }: { value?: number }) => ms(value);
const warn = ({ value }: { value?: number }) => (value ? 'text-warn' : '');
const COLUMNS: (ColDef<Line> | ColGroupDef<Line>)[] = [
  { field: 'time', headerName: 'Opened', width: 76, valueFormatter: ({ value }) => (value as number).toFixed(3), ...right, headerTooltip: 'Seconds since the session started' },
  { field: 'duration', headerName: 'Open for', width: 80, valueFormatter: ({ value }) => `${(value as number).toFixed(1)} s`, ...right },
  { field: 'local', headerName: 'Local', width: 150 },
  { field: 'remote', headerName: 'Server', width: 160 },
  { field: 'protocol', headerName: 'Protocol', width: 80 },
  { field: 'alpn', headerName: 'ALPN', width: 70, headerTooltip: 'The protocol the server chose when visible; TLS 1.3 encrypts it, so this is often the first one offered.' },
  { field: 'sni', headerName: 'Server name', width: 170 },
  { valueGetter: ({ data }) => data?.requests.length, headerName: 'Requests', width: 84, ...right, headerTooltip: 'Matched by server address and time' },
  { field: 'received', headerName: 'Received', width: 88, valueFormatter: ({ value }) => bytes(value), ...right },
  { field: 'sent', headerName: 'Sent', width: 80, valueFormatter: ({ value }) => bytes(value), ...right },
  { field: 'packets', headerName: 'Packets', width: 80, ...right },
  { headerName: 'Measured from packets', children: [
    { field: 'handshakeRtt', headerName: 'Handshake RTT', width: 116, valueFormatter: msCell, ...right },
    { field: 'rttMin', headerName: 'RTT min', width: 80, valueFormatter: msCell, ...right },
    { field: 'rttMedian', headerName: 'RTT median', width: 92, valueFormatter: msCell, ...right },
    { field: 'rttMax', headerName: 'RTT max', width: 80, valueFormatter: msCell, ...right },
    { field: 'retransmits', headerName: 'Retransmits', width: 96, ...right, cellClass: warn },
    { field: 'lost', headerName: 'Lost', width: 64, ...right, cellClass: warn },
    { field: 'duplicateAcks', headerName: 'Dup ACKs', width: 84, ...right, cellClass: warn },
    { field: 'zeroWindows', headerName: 'Zero window', width: 96, ...right, cellClass: warn },
    { field: 'resets', headerName: 'Resets', width: 70, ...right, cellClass: warn },
  ] },
];
const EVIDENCE: [keyof Connection, string][] = [
  ['packets', 'Packets'], ['rttSamples', 'Round-trip samples'], ['retransmits', 'Retransmissions'], ['lost', 'Lost segments'],
  ['duplicateAcks', 'Duplicate ACKs'], ['zeroWindows', 'Zero-window events'], ['resets', 'Resets'],
];

/** Every connection to the stream's servers, from the packet capture, with the requests each one carried. */
export function Connections({ session, rows }: { session: Session; rows: Row[] }) {
  const startedAt = Date.parse(session.startedAt);
  const lines = useMemo(() => {
    const connections = session.connections ?? [];
    const links = linkRequests(connections, rows.map((r) => r.request), startedAt);
    return connections.map((c): Line => ({ ...c, protocol: c.quic ? 'QUIC' : (c.tls ?? 'TCP'), requests: links.get(c.id) ?? [], time: (c.start - startedAt) / 1000, duration: (c.end - c.start) / 1000 }));
  }, [session.connections, rows, startedAt]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = lines.find((l) => l.id === selectedId);
  const { packetCapture: packets } = session;
  return (
    <div className="flex h-full flex-col">
      {!packets.available && <p className="border-b border-line bg-bar px-3 py-1 text-warn">Connections need a packet capture: {packets.reason}</p>}
      <div className="flex items-center gap-3 border-b border-line px-2 py-1.5">
        <InterfacePicker />
        <p className="min-w-0 flex-1 text-muted">Requests are linked by server address and time: Chrome does not say which local port a request used. A link is marked ambiguous when several connections to that server were open. Connections already open when the capture began are left out: they may belong to another app.</p>
        <span className="flex flex-col items-end">
          {/* A disabled button gets no hover, so the reason sits on its wrapper. */}
          <span title={packets.available ? undefined : packets.reason}>
            {packets.available
              ? <a href={`${PacketsApi.exportFile}/${encodeURIComponent(session.id)}${PCAP_EXTENSION}`} download className={BUTTON}>Export packets for Wireshark</a>
              : <Button isDisabled className={BUTTON}>Export packets for Wireshark</Button>}
          </span>
          <span className="text-[11px] text-muted">Headers only (first 128 bytes of each packet); HTTPS contents stay encrypted. Plain-HTTP traffic is not exported because its headers may carry tokens.</span>
        </span>
      </div>
      <Group orientation="vertical" className="min-h-0 flex-1">
        <Panel defaultSize="60%" minSize="15%">
          {lines.length
            ? <AgGridReact<Line> theme={GRID_THEME} rowData={lines} columnDefs={COLUMNS} getRowId={({ data }) => data.id} rowSelection={{ mode: 'singleRow', checkboxes: false, enableClickSelection: true }} onRowSelected={({ node, data }) => { if (node.isSelected() && data) setSelectedId(data.id); }} />
            : <p className="p-3 text-muted">No connection to the stream’s servers has been seen yet.</p>}
        </Panel>
        <Separator className="split" />
        <Panel defaultSize="40%" minSize="15%">{selected ? <Detail key={selected.id} line={selected} rows={rows} /> : <p className="p-3 text-muted">Select a connection to see its requests and what its packets show.</p>}</Panel>
      </Group>
    </div>
  );
}

/** One connection: its packet evidence and the requests it carried, each of which opens. */
function Detail({ line, rows }: { line: Line; rows: Row[] }) {
  const [openNo, setOpenNo] = useState<number | null>(null);
  const open = openNo === null ? undefined : byNo(rows, openNo);
  return (
    <Group orientation="horizontal" className="h-full">
      <Panel defaultSize="35%" minSize="20%" className="overflow-auto p-2">
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 font-mono">
          {EVIDENCE.map(([key, label]) => <div key={key} className="contents"><dt className="text-muted">{label}</dt><dd>{String(line[key])}</dd></div>)}
        </dl>
        <h3 className="mt-2 font-semibold">Requests ({line.requests.length})</h3>
        <ul>
          {line.requests.map(({ no, ambiguous }) => (
            <li key={no}>
              <Button onPress={() => setOpenNo(no)} className={`w-full truncate rounded px-1 text-left hover:bg-raised ${openNo === no ? 'bg-select' : ''}`}>
                #{no} {byNo(rows, no)?.file}{ambiguous && <span className="ml-1 text-warn">ambiguous</span>}
              </Button>
            </li>
          ))}
        </ul>
      </Panel>
      <Separator className="split" />
      <Panel minSize="25%">{open ? <Selected key={open.no} row={open} /> : <p className="p-3 text-muted">Select a request to open it.</p>}</Panel>
    </Group>
  );
}

/** The interface packets are captured on. Changing it restarts a running capture, and holds for the next one. */
export function InterfacePicker() {
  const [version, setVersion] = useState(0);
  const found = useFetched<{ interfaces: CaptureInterface[]; selected?: string }>(`${PacketsApi.interfaces}?v=${version}`);
  const [error, setError] = useState<string | null>(null);
  const choose = async (name: string) => {
    const response = await fetch(PacketsApi.interfaces, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
    setError(response.ok ? null : ((await response.json()) as { message: string }).message);
    setVersion((v) => v + 1);
  };
  if (!found?.interfaces.length) return null;
  return (
    <Select aria-label="Capture interface" selectedKey={found.selected ?? null} onSelectionChange={(key) => void choose(String(key))} className="flex items-center gap-1.5">
      <span className="text-muted">Interface</span>
      <Button className={BUTTON}><SelectValue /></Button>
      {error && <span className="text-error">{error}</span>}
      <Popover className="max-h-80 overflow-auto rounded border border-line bg-raised p-1 shadow-lg">
        <ListBox className="outline-none">
          {found.interfaces.map(({ name, description }) => (
            <ListBoxItem key={name} id={name} textValue={name} className="rounded px-2 py-0.5 outline-none focus:bg-select selected:text-accent">{name}{description && <span className="ml-2 text-muted">{description}</span>}</ListBoxItem>
          ))}
        </ListBox>
      </Popover>
    </Select>
  );
}
