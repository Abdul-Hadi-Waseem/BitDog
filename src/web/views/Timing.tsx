import type { ColDef } from 'ag-grid-community';
import { AgGridReact } from 'ag-grid-react';
import { useEffect, useRef, useState } from 'react';
import type { Finding, LivePoint } from '../../shared/timing.ts';
import { GRID_THEME } from '../grid.ts';
import { Chart } from './Player.tsx';

const COLUMNS: ColDef<Finding>[] = [
  { field: 'at', headerName: 'Time', width: 76, valueFormatter: ({ value }) => (value / 1000).toFixed(1), type: 'rightAligned' },
  { field: 'requestNo', headerName: 'Request', width: 78, type: 'rightAligned' },
  { field: 'check', headerName: 'Check', width: 220, cellClass: ({ data }) => (data?.severity === 'error' ? 'text-error' : 'text-warn') },
  { field: 'rung', headerName: 'Rung', width: 120 },
  { field: 'measured', headerName: 'Measured', width: 300, tooltipField: 'measured' },
  { field: 'expected', headerName: 'Expected', width: 200 },
  { field: 'meaning', headerName: 'What it means', minWidth: 300, flex: 1, tooltipField: 'meaning' },
];

/** Checks that need several requests: clocks, gaps, stalls, alignment and the distance behind live. */
export function Timing({ findings, behindLive }: { findings: Finding[]; behindLive: LivePoint[] }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  const end = Math.max(10, ...behindLive.map((p) => p.at / 1000));
  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1">
        {findings.length ? <AgGridReact<Finding> theme={GRID_THEME} rowData={findings} columnDefs={COLUMNS} tooltipShowDelay={300} /> : (
          <p className="p-3 text-muted">No timing problem found so far. BitDog compares segments in a row, reloads of each live playlist, the clocks in PROGRAM-DATE-TIME and keyframes across rungs.</p>
        )}
      </div>
      <div ref={box} className="border-t border-line px-3 py-2">
        {behindLive.length > 0 && width > 0
          ? <Chart title="Newest segment behind the clock, at each playlist load" unit="s" stroke="#06b6d4" at={behindLive.map((p) => p.at / 1000)} values={behindLive.map((p) => p.seconds)} points width={width} end={end} />
          : <p className="text-muted">Distance behind live needs a live playlist with PROGRAM-DATE-TIME.</p>}
      </div>
    </div>
  );
}
