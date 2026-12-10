import { EmeEventKind, emeSummary, type EmeEvent } from '../../shared/eme.ts';
import { InputKind } from '../../shared/constants.ts';
import type { Session } from '../../shared/session.ts';
import type { Row } from '../rows.ts';
import { ms } from '../format.ts';

const STEP: Readonly<Record<EmeEventKind, string>> = {
  [EmeEventKind.Access]: 'Key system granted', [EmeEventKind.AccessDenied]: 'Key system refused', [EmeEventKind.CreateKeys]: 'MediaKeys created',
  [EmeEventKind.SetKeys]: 'Keys attached to the video', [EmeEventKind.SetKeysFailed]: 'Attaching keys failed', [EmeEventKind.Encrypted]: 'Encrypted media found',
  [EmeEventKind.CreateSession]: 'Session created', [EmeEventKind.GenerateRequest]: 'Licence request generated', [EmeEventKind.GenerateFailed]: 'Generating the request failed',
  [EmeEventKind.Message]: 'CDM message', [EmeEventKind.Update]: 'Licence accepted', [EmeEventKind.UpdateFailed]: 'Licence rejected by the CDM',
  [EmeEventKind.KeyStatuses]: 'Key statuses', [EmeEventKind.Expiration]: 'Expiry set', [EmeEventKind.Close]: 'Session closed',
};
const FAILED: ReadonlySet<string> = new Set([EmeEventKind.AccessDenied, EmeEventKind.SetKeysFailed, EmeEventKind.GenerateFailed, EmeEventKind.UpdateFailed]);
const at = (value: number) => `${(value / 1000).toFixed(2)} s`;

function details(e: EmeEvent): string {
  return [
    e.session !== undefined ? `session ${e.session}` : '', e.keySystem ?? '', e.robustness?.length ? `robustness ${e.robustness.join(', ')}` : '', e.sessionType ?? '',
    e.initDataType ? `init data ${e.initDataType}` : '', e.systemIds?.length ? `PSSH ${e.systemIds.join(', ')}` : '', e.messageType ?? '',
    e.bytes !== undefined ? `${e.bytes.toLocaleString()} bytes` : '', e.keys?.map((k) => `${k.id}: ${k.status}`).join(', ') ?? '',
    e.expiration !== undefined ? `expires ${new Date(e.expiration).toLocaleString()}` : '', e.error ?? '',
  ].filter(Boolean).join(' · ');
}

/** The page's DRM as it happened: an answer first, then the facts behind it, then every EME step. Never a payload. */
export function Drm({ session, rows }: { session: Session | null; rows: Row[] }) {
  const events = session?.eme ?? [];
  if (!events.length) return <p className="p-3 text-muted">{session?.input.kind === InputKind.Manifest ? 'BitDog only sees DRM when it opens a page. This session read a manifest address directly.' : 'No Encrypted Media Extensions activity was seen.'}</p>;
  const summary = emeSummary(events, rows.map((r) => r.request));
  const facts: [string, string][] = [
    ['Key system', summary.keySystem ?? 'unknown'], ['Robustness', summary.robustness.join(', ') || 'not stated'], ['Session type', summary.sessionTypes.join(', ') || 'none created'],
    ['Licence round trips', summary.rounds.map((r) => (r.answeredAt === undefined ? 'no answer yet' : `${ms(r.answeredAt - r.requestedAt)}${r.ok ? '' : ' (rejected)'}`)).join(', ') || 'none'],
    ['Licence requests', summary.rounds.flatMap((r) => (r.request ? [`#${r.request.no} ${r.request.status ?? r.request.error ?? 'no answer'}, first byte ${ms(r.request.timing.firstByte) || '?'}`] : [])).join('; ') || 'none matched in the request list'],
    ['Key statuses', summary.keys.map((k) => `${k.id}: ${k.status}`).join(', ') || 'none reported'],
    ['Expiry', summary.expiration === undefined ? 'none stated' : new Date(summary.expiration).toLocaleString()],
  ];
  return (
    <div className="h-full space-y-3 overflow-auto p-3">
      <p className="text-base font-semibold">{summary.headline}</p>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-0.5 select-text">
        {facts.map(([name, value]) => [<dt key={`${name}-t`} className="text-muted">{name}</dt>, <dd key={name} className="font-mono text-[11px] break-all">{value}</dd>])}
      </dl>
      <table className="w-full border-collapse text-left align-top">
        <thead className="sticky top-0 bg-bar text-muted"><tr>{['Time', 'Step', 'Details'].map((h) => <th key={h} className="border-b border-line px-3 py-1 font-medium">{h}</th>)}</tr></thead>
        <tbody className="select-text">
          {events.map((e, i) => (
            <tr key={i} className="border-b border-line align-top [&>td]:px-3 [&>td]:py-1">
              <td className="whitespace-nowrap">{at(e.at)}</td>
              <td className={`whitespace-nowrap ${FAILED.has(e.kind) ? 'font-semibold text-error' : ''}`}>{STEP[e.kind] ?? e.kind}</td>
              <td className="font-mono text-[11px] break-all">{details(e)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
