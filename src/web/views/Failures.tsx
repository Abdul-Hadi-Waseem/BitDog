import { useMemo, type ReactNode } from 'react';
import type { PlayerSample } from '../../shared/capture.ts';
import { IncidentSource } from '../../shared/constants.ts';
import { diagnose, EVIDENCE_SECTION, EvidenceKind, EvidenceOrigin, LAYER_NAMES, Strength, type Evidence } from '../../shared/diagnosis.ts';
import { explain } from '../../shared/explain.ts';
import { Severity } from '../../shared/issues.ts';
import type { Incident, Session } from '../../shared/session.ts';
import type { Row } from '../rows.ts';

const SEEN_IN: Readonly<Record<IncidentSource, string>> = {
  [IncidentSource.Network]: 'Network', [IncidentSource.Video]: 'Video element', [IncidentSource.Chrome]: 'Chrome media log', [IncidentSource.Drm]: 'DRM module', [IncidentSource.Console]: 'Page console',
};
const STRENGTH_LABEL: Readonly<Record<Strength, string>> = { [Strength.Strong]: 'strong evidence', [Strength.Moderate]: 'moderate evidence', [Strength.Weak]: 'weak evidence' };
const SEVERITY_LABEL: Readonly<Record<Severity, string>> = { [Severity.Error]: 'Error', [Severity.Warning]: 'Warning', [Severity.Info]: 'Notice' };
const SEVERITY_TONE: Readonly<Record<Severity, string>> = { [Severity.Error]: 'border-error text-error', [Severity.Warning]: 'border-warn text-warn', [Severity.Info]: 'border-info text-info' };
const SEVERITY_EDGE: Readonly<Record<Severity, string>> = { [Severity.Error]: 'border-l-error', [Severity.Warning]: 'border-l-warn', [Severity.Info]: 'border-l-info' };
/** Requests shown as evidence for one failure; the rest are counted. */
const MAX_REQUESTS = 3;
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

type Open = { onOpenRequest: (no: number) => void; onOpen: (section: string) => void };
/** One alert: human-readable first, the raw detail behind a disclosure. `at`: ms since the session started. */
type Card = { id: string; severity: Severity; at: number; when: string; title: string; happened: string; viewers: string; causes: ReactNode; evidence: Evidence[]; detail: [string, string][] };

/** Every failure and every suspected fault, as alerts sorted by severity then time, newest first. */
export function Failures({ session, rows, samples, pageOpened, ...open }: { session: Session; rows: Row[]; samples: PlayerSample[]; pageOpened: boolean } & Open) {
  const cards = useMemo(() => toCards(session, rows, samples), [session, rows, samples]);
  if (!cards.length) return <p className="p-3 text-muted">{pageOpened ? 'Nothing has failed while BitDog was watching.' : 'BitDog only sees player failures when it opens a page. This session read a manifest address directly.'}</p>;
  const errors = cards.filter((c) => c.severity === Severity.Error).length;
  return (
    <div className="h-full overflow-auto select-text">
      <p className="border-b border-line bg-bar px-3 py-1.5 font-semibold">
        <span className={errors ? 'text-error' : 'text-warn'}>{errors} {errors === 1 ? 'error' : 'errors'}, {cards.length - errors} {cards.length - errors === 1 ? 'warning' : 'warnings'}</span>
        <span className="font-normal text-muted"> · most serious first, then newest</span>
      </p>
      <div className="flex flex-col gap-2 p-3">{cards.map((c) => <Alert key={c.id} card={c} {...open} />)}</div>
    </div>
  );
}

function Alert({ card: c, ...open }: { card: Card } & Open) {
  return (
    <article aria-label={c.title} className={`rounded border border-l-4 border-line bg-raised px-3 py-2 ${SEVERITY_EDGE[c.severity]}`}>
      <header className="flex items-baseline gap-2">
        <span className={`shrink-0 rounded border px-1.5 text-[11px] font-semibold uppercase ${SEVERITY_TONE[c.severity]}`}>{SEVERITY_LABEL[c.severity]}</span>
        <h3 className="min-w-0 flex-1 font-semibold">{c.title}</h3>
        <span className="num shrink-0 text-muted">{c.when}</span>
      </header>
      <div className="mt-1.5 grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1">
        <span className="text-muted">What happened</span><p>{c.happened}</p>
        <span className="text-muted">What viewers experience</span><p>{c.viewers}</p>
        <span className="text-muted">Likely causes</span><div>{c.causes}</div>
        <span className="text-muted">Evidence</span>
        {c.evidence.length ? (
          <ul>{c.evidence.map((e, n) => <li key={n} className="text-[12px]"><EvidenceLink evidence={e} {...open} /></li>)}</ul>
        ) : <p className="text-muted">No request is tied to it; see the technical detail.</p>}
      </div>
      <details className="mt-1.5">
        <summary className="cursor-default text-muted">Technical detail</summary>
        <dl className="mt-1 grid grid-cols-[9rem_1fr] gap-x-3 font-mono text-[11px]">
          {c.detail.map(([k, v], n) => <div key={n} className="contents"><dt className="text-muted">{k}</dt><dd className="break-all">{v}</dd></div>)}
        </dl>
      </details>
    </article>
  );
}

function EvidenceLink({ evidence: e, onOpenRequest, onOpen }: { evidence: Evidence } & Open) {
  const section = EVIDENCE_SECTION[e.kind];
  if (e.requestNo !== undefined) return <button type="button" onClick={() => onOpenRequest(e.requestNo!)} className="evidence text-left">{e.text}</button>;
  if (section && section !== 'failures') return <button type="button" onClick={() => onOpen(section)} className="evidence text-left">{e.text}</button>;
  return <span>{e.text}</span>;
}

function toCards(session: Session, rows: Row[], samples: PlayerSample[]): Card[] {
  const start = Date.parse(session.startedAt);
  const incidents = diagnose({ session, requests: rows.map((r) => r.request), samples }).incidents.filter((i) => i.severity !== Severity.Info);
  // The same failure on several addresses, or with several messages, is one alert; each message stays in the detail.
  const groups = Map.groupBy(session.incidents, (i) => `${i.source} ${explain(i).title}`);
  // A failure the diagnosis already quotes as evidence is told once, by the diagnosis, with the raw reports in its detail.
  const quotedBy = (list: Incident[]) => incidents.find((d) => d.supporting.some((e) => e.kind === EvidenceKind.Incident && list.some((i) => e.text.startsWith(i.message))));
  const folded = Map.groupBy([...groups.values()].filter(quotedBy), (list) => quotedBy(list)!.id);
  const failures = [...groups.values()].filter((list) => !quotedBy(list)).map((list): Card => {
    const { title, impact, causes } = explain(list[0]!);
    const urls = new Set(list.flatMap((i) => i.url ?? []));
    const matching = rows.filter((r) => urls.has(r.request.url));
    const count = list.reduce((sum, i) => sum + i.count, 0);
    const from = Math.min(...list.map((i) => Date.parse(i.firstAt))) - start;
    const to = Math.max(...list.map((i) => Date.parse(i.lastAt))) - start;
    const statuses = [...new Set(list.flatMap((i) => i.status ?? []))];
    return {
      id: list[0]!.id, severity: Severity.Error, at: to, when: `${seconds(from)}${to > from ? ` to ${seconds(to)}` : ''}${count > 1 ? `, ${count}×` : ''}`, title,
      happened: `${SEEN_IN[list[0]!.source]} reported it ${count === 1 ? 'once' : `${count} times`}${list.length > 1 ? ` with ${list.length} different messages` : ''}${statuses.length ? `, HTTP ${statuses.join(', ')}` : ''}${urls.size > 1 ? `, on ${urls.size} addresses` : ''}.`,
      viewers: impact, causes,
      evidence: [
        ...matching.slice(0, MAX_REQUESTS).map((r): Evidence => ({ kind: EvidenceKind.Request, origin: EvidenceOrigin.Browser, requestNo: r.no, text: `#${r.no} ${[r.rung, r.type, r.seq === undefined ? '' : `seq ${r.seq}`].filter(Boolean).join(' ')}: ${r.status}` })),
        ...(matching.length > MAX_REQUESTS ? [{ kind: EvidenceKind.Request, origin: EvidenceOrigin.Browser, text: `and ${matching.length - MAX_REQUESTS} more requests to the same addresses` } satisfies Evidence] : []),
      ],
      detail: list.flatMap(rawDetail),
    };
  });
  const faults = incidents.map((i): Card => ({
    id: i.id, severity: i.severity, at: i.to, when: Number.isFinite(i.from) ? `${seconds(i.from)}${i.to > i.from ? ` to ${seconds(i.to)}` : ''}` : '', title: i.headline,
    happened: `${LAYER_NAMES[i.layer]} is the most likely layer, on ${STRENGTH_LABEL[i.strength]}${i.supporting.length ? `; ${i.supporting.length} pieces of evidence below` : ''}.`, viewers: i.symptom,
    causes: (
      <ul>
        <li><span className="font-semibold">{LAYER_NAMES[i.layer]}</span> <span className="text-muted">({STRENGTH_LABEL[i.strength]})</span></li>
        {i.alternatives.map((a) => <li key={a.layer}>{LAYER_NAMES[a.layer]} <span className="text-muted">(less likely: {a.text})</span></li>)}
        {i.clearing.map((x) => <li key={x.text} className="text-good">✓ {x.text}</li>)}
        <li><span className="text-muted">Next: </span>{i.next}</li>
      </ul>
    ),
    evidence: i.supporting,
    detail: [
      ['Rule', i.rule], ['Layer', i.layer], ['Strength', i.strength], ...(Number.isFinite(i.from) ? [['Time', `${i.from} to ${i.to} ms`] as [string, string]] : []),
      ...(folded.get(i.id)?.flat() ?? []).flatMap((raw): [string, string][] => [['Seen in', SEEN_IN[raw.source]], ...rawDetail(raw)]),
    ],
  }));
  const rank = (s: Severity) => (s === Severity.Error ? 0 : s === Severity.Warning ? 1 : 2);
  return [...failures, ...faults].toSorted((a, b) => rank(a.severity) - rank(b.severity) || b.at - a.at);
}

/** What the browser reported, word for word. */
function rawDetail(i: Incident): [string, string][] {
  return [
    ['Message', i.message], ...(i.status ? [['Status', String(i.status)] as [string, string]] : []), ...(i.url ? [['URL', i.url] as [string, string]] : []),
    ...(i.range ? [['Range', i.range] as [string, string]] : []), ['Seen', `${i.count}×, ${i.firstAt} to ${i.lastAt}`],
  ];
}
