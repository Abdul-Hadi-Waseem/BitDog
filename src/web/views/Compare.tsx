import { useEffect, useState } from 'react';
import type { StreamRequest } from '../../shared/capture.ts';
import { COMPARE_API, type CompareResult, type Difference } from '../../shared/diff.ts';
import type { SavedSession, Session } from '../../shared/session.ts';
import { listSaved, useFetched } from '../useSession.ts';

const HEADINGS = ['Area', 'What', 'A (this capture)', 'B', 'Why it matters', 'Evidence'];
const when = (iso: string) => new Date(iso).toLocaleString([], { hour12: false });
const ms = (value: number | undefined) => (value === undefined ? '' : `${Math.round(value)} ms`);

type Ref = { id: string; no: number };

/** This capture against another saved one: where they first part, then every difference, each with its requests. */
export function Compare({ current }: { current: Session }) {
  const [saved, setSaved] = useState<SavedSession[]>([]);
  const [other, setOther] = useState('');
  const [ref, setRef] = useState<Ref | null>(null);
  useEffect(() => { void listSaved().then(setSaved); }, [current.id]);
  const result = useFetched<CompareResult>(other ? `${COMPARE_API}/${encodeURIComponent(current.id)}/${encodeURIComponent(other)}` : null);
  const diff = result?.diff;
  const open = (side: 'a' | 'b') => (no: number) => setRef({ id: side === 'a' ? current.id : other, no });
  return (
    <section aria-label="Compare" className="h-full overflow-auto select-text">
      <div className="flex flex-wrap items-center gap-3 border-b border-line bg-bar px-3 py-1.5">
        <h2 className="font-semibold">Compare</h2>
        {current.imported && <span className="text-muted">this capture: imported · redacted</span>}
        <label className="flex items-center gap-2">
          <span className="text-muted">with</span>
          <select value={other} onChange={(e) => { setOther(e.target.value); setRef(null); }} className="rounded border border-line bg-transparent px-1">
            <option value="">choose a saved session…</option>
            {saved.filter((s) => s.id !== current.id).map((s) => <option key={s.id} value={s.id}>{when(s.startedAt)} · {s.url}{s.imported ? ' · imported · redacted' : ''}</option>)}
          </select>
        </label>
        {diff && <span className="text-muted">{diff.alignedSegments} segments aligned by {diff.alignedBy}</span>}
      </div>
      {!other ? <p className="p-3 text-muted">Pick a saved session, for example one that played well, to see where this capture differs from it.</p>
        : !diff ? <p className="p-3 text-muted">Comparing…</p> : (
          <>
            <p className="border-b border-line px-3 py-1.5 text-muted">{diff.note}</p>
            <First result={result} onOpenA={open('a')} onOpenB={open('b')} />
            {ref && <RequestDetail target={ref} side={ref.id === current.id ? 'A' : 'B'} onClose={() => setRef(null)} />}
            {diff.differences.length ? (
              <table className="w-full border-collapse text-left align-top">
                <thead className="sticky top-0 bg-bar text-muted"><tr>{HEADINGS.map((h) => <th key={h} className="border-b border-line px-3 py-1 font-medium">{h}</th>)}</tr></thead>
                <tbody>{diff.differences.map((d, i) => <Row key={i} d={d} onOpenA={open('a')} onOpenB={open('b')} />)}</tbody>
              </table>
            ) : <p className="p-3 text-good">✓ No difference found between these two captures in what BitDog compares.</p>}
          </>
        )}
    </section>
  );
}

type Opens = { onOpenA: (no: number) => void; onOpenB: (no: number) => void };

function First({ result, ...opens }: { result: CompareResult } & Opens) {
  const { first, differences } = result.diff;
  if (!first) {
    return <p className="border-b border-line px-3 py-2">{result.diff.alignedSegments ? 'No aligned segment differs in status, edge, cache, size or picture.' : 'No segment was fetched in both captures, so they cannot be compared segment by segment.'}{differences[0] && <> Top difference: <span className="font-semibold">{differences[0].what}</span>.</>}</p>;
  }
  const where = [first.rung || 'stream', first.sequenceA === undefined ? '' : `sequence ${first.sequenceA}${first.sequenceB !== first.sequenceA ? ` (B: ${first.sequenceB})` : ''}`, first.pdt ? new Date(first.pdt).toISOString() : ''].filter(Boolean).join(', ');
  return (
    <div className="border-b-2 border-line px-3 py-2">
      <h3 className="font-semibold text-warn">The captures first differ at {where}</h3>
      <ul className="mt-1">
        {first.differences.map((d) => (
          <li key={d.what}><span className="font-semibold">{d.what}</span>: A {d.a}, B {d.b} <Refs d={d} {...opens} /><p className="text-[12px] text-muted">{d.why}</p></li>
        ))}
      </ul>
    </div>
  );
}

function Row({ d, ...opens }: { d: Difference } & Opens) {
  return (
    <tr className="border-b border-line align-top [&>td]:px-3 [&>td]:py-1.5">
      <td className="whitespace-nowrap text-muted">{d.area}</td><td className="font-semibold">{d.what}</td><td className="font-mono text-[12px]">{d.a}</td><td className="font-mono text-[12px]">{d.b}</td>
      <td className="text-muted">{d.why}</td><td className="whitespace-nowrap"><Refs d={d} {...opens} /></td>
    </tr>
  );
}

function Refs({ d, onOpenA, onOpenB }: { d: Difference } & Opens) {
  const links = (side: string, nos: number[], open: (no: number) => void) => nos.map((no) => (
    <button key={`${side}${no}`} type="button" onClick={() => open(no)} className="mr-1.5 text-[12px] hover:text-accent hover:underline">{side} #{no}</button>
  ));
  return <span>{links('A', d.evidence.a, onOpenA)}{links('B', d.evidence.b, onOpenB)}</span>;
}

function RequestDetail({ target, side, onClose }: { target: Ref; side: string; onClose: () => void }) {
  const r = useFetched<StreamRequest>(`${COMPARE_API}/${encodeURIComponent(target.id)}/requests/${target.no}`);
  return (
    <div className="border-b border-line bg-bar px-3 py-2 text-[12px]">
      <div className="flex items-baseline gap-2">
        <h3 className="font-semibold">{side} request #{target.no}</h3>
        <button type="button" onClick={onClose} className="ml-auto text-muted hover:text-accent">Close</button>
      </div>
      {r ? (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4">
          {([
            ['Type', `${r.role}${r.sequence === undefined ? '' : `, sequence ${r.sequence}`}`], ['Status', r.status ?? r.error ?? 'no answer'], ['Server', r.server ?? ''],
            ['CDN', [r.cdn.name, r.cdn.location, r.cdn.cache].filter(Boolean).join(' · ')], ['First byte', ms(r.timing.firstByte)], ['Download', ms(r.timing.download)],
            ['Size', r.bytes?.toLocaleString() ?? ''], ['Address', r.url],
          ] as const).map(([name, value]) => <div key={name} className="contents"><dt className="text-muted">{name}</dt><dd className="font-mono break-all">{value}</dd></div>)}
        </dl>
      ) : <p className="text-muted">Loading…</p>}
    </div>
  );
}
