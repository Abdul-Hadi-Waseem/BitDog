import { useMemo } from 'react';
import type { PlayerSample } from '../../shared/capture.ts';
import { diagnose, EVIDENCE_SECTION, EvidenceOrigin, LAYER_NAMES, Layer, Strength, type DiagnosisIncident, type Evidence } from '../../shared/diagnosis.ts';
import { Severity } from '../../shared/issues.ts';
import type { Session } from '../../shared/session.ts';
import type { Row } from '../rows.ts';

const ORIGIN_LABEL: Readonly<Record<EvidenceOrigin, string>> = {
  [EvidenceOrigin.Browser]: 'browser', [EvidenceOrigin.Packets]: 'packets', [EvidenceOrigin.BitDog]: 'BitDog', [EvidenceOrigin.Adapter]: 'adapter',
};
const STRENGTH_LABEL: Readonly<Record<Strength, string>> = { [Strength.Strong]: 'Strong evidence', [Strength.Moderate]: 'Moderate evidence', [Strength.Weak]: 'Weak evidence' };
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

type Open = { onOpenRequest: (no: number) => void; onOpen: (section: string) => void };

/** Root cause, evidence first: each fault as a hypothesis per layer, what supports it, what clears the other layers. */
export function Diagnosis({ session, rows, samples, onOpenRequest, onOpen }: { session: Session; rows: Row[]; samples: PlayerSample[] } & Open) {
  const { incidents, answers, checked } = useMemo(() => diagnose({ session, requests: rows.map((r) => r.request), samples }), [session, rows, samples]);
  const open = { onOpenRequest, onOpen };
  // Notices, such as faults BitDog injected on purpose, never make a layer suspect.
  const faults = incidents.filter((i) => i.severity !== Severity.Info);
  const suspected = new Map(faults.toReversed().map((i) => [i.layer, i.severity]));
  const cleared = new Set(incidents.flatMap((i) => i.clearing.map((x) => x.layer)));
  return (
    <section aria-label="Diagnosis" className="select-text">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line bg-bar px-3 py-1.5">
        <h2 className="font-semibold">Diagnosis</h2>
        {Object.values(Layer).map((layer) => {
          const severity = suspected.get(layer);
          const tone = severity === Severity.Error ? 'text-error' : severity ? 'text-warn' : cleared.has(layer) ? 'text-good' : 'text-muted';
          return <span key={layer} className={tone}>{severity ? '● suspected' : cleared.has(layer) ? '✓ cleared' : '○ no evidence'} · {LAYER_NAMES[layer]}</span>;
        })}
      </div>
      {incidents.map((i) => <Incident key={i.id} incident={i} {...open} />)}
      {!faults.length && (
        <p className="px-3 py-2"><span className="text-good">✓ No fault found on this route so far.</span> <span className="text-muted">One machine sees one route; other viewers may differ.</span></p>
      )}
      {answers.length > 0 && (
        <div className="border-b border-line px-3 py-2">
          {answers.map((a) => (
            <div key={a.question} className="mb-1.5">
              <h3 className="font-semibold">{a.question}</h3>
              <p>{a.answer}</p>
              <EvidenceList items={a.evidence} {...open} />
            </div>
          ))}
        </div>
      )}
      <details className="border-b border-line px-3 py-1.5" open={!incidents.length}>
        <summary className="cursor-default text-muted">What was checked</summary>
        <ul className="list-disc pl-5 text-muted">{checked.map((line) => <li key={line}>{line}</li>)}</ul>
      </details>
    </section>
  );
}

function Incident({ incident: i, ...open }: { incident: DiagnosisIncident } & Open) {
  return (
    <article className="border-b border-line px-3 py-2">
      <div className="flex items-baseline gap-2">
        <h3 className={`font-semibold ${i.severity === Severity.Error ? 'text-error' : i.severity === Severity.Info ? 'text-info' : 'text-warn'}`}>{i.headline}</h3>
        <span className={`shrink-0 rounded border border-line px-1.5 text-[11px] ${i.strength === Strength.Strong ? 'font-semibold' : 'text-muted'}`}>{STRENGTH_LABEL[i.strength]}</span>
      </div>
      <p className="text-muted">{i.symptom}{Number.isFinite(i.from) && ` · ${seconds(i.from)}${i.to > i.from ? ` to ${seconds(i.to)}` : ''}`}</p>
      <p className="mt-1">
        Most likely: <span className="font-semibold">{LAYER_NAMES[i.layer]}</span>
        {i.alternatives.length > 0 && <span className="text-muted">. Also possible: {i.alternatives.map((a) => `${LAYER_NAMES[a.layer]} (${a.text})`).join('; ')}</span>}
      </p>
      <EvidenceList items={i.supporting} {...open} />
      {i.clearing.map((x) => (
        <div key={x.text} className="mt-0.5">
          <p className="text-good">✓ {x.text}</p>
          <EvidenceList items={x.evidence} {...open} />
        </div>
      ))}
      <p className="mt-1"><span className="text-muted">Next: </span>{i.next}</p>
    </article>
  );
}

function EvidenceList({ items, onOpenRequest, onOpen }: { items: Evidence[] } & Open) {
  if (!items.length) return null;
  return (
    <ul className="mt-0.5 pl-3">
      {items.map((e, n) => {
        const section = EVIDENCE_SECTION[e.kind];
        const label = <><span className="mr-1.5 text-[11px] text-muted">[{ORIGIN_LABEL[e.origin]}]</span>{e.text}</>;
        return (
          <li key={n} className="text-[12px]">
            {e.requestNo !== undefined ? <button type="button" onClick={() => onOpenRequest(e.requestNo!)} className="text-left hover:text-accent hover:underline">{label}</button>
              : section ? <button type="button" onClick={() => onOpen(section)} className="text-left hover:text-accent hover:underline">{label}</button> : label}
          </li>
        );
      })}
    </ul>
  );
}
