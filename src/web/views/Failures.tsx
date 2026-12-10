import { IncidentSource } from '../../shared/constants.ts';
import { explain } from '../../shared/explain.ts';
import type { Incident } from '../../shared/session.ts';

const SEEN_IN: Readonly<Record<IncidentSource, string>> = {
  [IncidentSource.Network]: 'Network', [IncidentSource.Video]: 'Video element', [IncidentSource.Chrome]: 'Chrome media log', [IncidentSource.Drm]: 'DRM module', [IncidentSource.Console]: 'Page console',
};
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour12: false });
const HEADINGS = ['Last seen', 'Count', 'Seen in', 'What happened', 'What the viewer notices', 'Usual causes'];

export function Failures({ incidents, pageOpened }: { incidents: Incident[]; pageOpened: boolean }) {
  if (!incidents.length) return <p className="p-3 text-muted">{pageOpened ? 'Nothing has failed while BitDog was watching.' : 'BitDog only sees player failures when it opens a page. This session read a manifest address directly.'}</p>;
  return (
    <div className="h-full overflow-auto">
      <table className="w-full border-collapse text-left align-top">
        <thead className="sticky top-0 bg-bar text-muted"><tr>{HEADINGS.map((h) => <th key={h} className="border-b border-line px-3 py-1 font-medium">{h}</th>)}</tr></thead>
        <tbody className="select-text">
          {incidents.toSorted((a, b) => b.lastAt.localeCompare(a.lastAt)).map((incident) => {
            const { title, impact, causes } = explain(incident);
            return (
              <tr key={incident.id} className="border-b border-line align-top [&>td]:px-3 [&>td]:py-1.5">
                <td className="whitespace-nowrap">{time(incident.lastAt)}</td><td>{incident.count}</td><td className="whitespace-nowrap">{SEEN_IN[incident.source]}</td>
                <td className="w-2/5"><p className="font-semibold text-error">{title}</p><p className="font-mono text-[11px] break-words">{incident.message}</p>{incident.url && <p className="font-mono text-[11px] break-all text-muted">{incident.url}</p>}</td>
                <td>{impact}</td><td className="text-muted">{causes}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
