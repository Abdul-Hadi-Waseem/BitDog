import { useState } from 'react';
import { Checkbox, ToggleButton } from 'react-aria-components';
import { SessionStatus } from '../shared/constants.ts';
import { ALERT_KINDS, ALERT_NAMES, MONITOR_PATH, type AlertKind } from '../shared/monitor.ts';
import type { Session } from '../shared/session.ts';
import { seconds } from './format.ts';
import { BUTTON } from './OpenStream.tsx';

const KINDS_KEY = 'bitdog.alertKinds';

function storedKinds(): AlertKind[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(KINDS_KEY) ?? 'null');
    return Array.isArray(stored) ? ALERT_KINDS.filter((k) => stored.includes(k)) : [...ALERT_KINDS];
  } catch {
    return [...ALERT_KINDS];
  }
}

const isMonitoring = (session: Session | null) => session?.status === SessionStatus.Recording && session.monitor !== undefined && session.monitor.until === undefined;

/** Turns monitoring on with these alert kinds, or off. Returns what went wrong, or null. */
async function sendMonitor(method: 'POST' | 'DELETE', kinds: AlertKind[]): Promise<string | null> {
  try {
    const response = await fetch(MONITOR_PATH, method === 'POST' ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kinds }) } : { method });
    return response.ok ? null : ((await response.json()) as { message: string }).message;
  } catch {
    return 'BitDog’s engine is not answering.';
  }
}

/** The header's switch for monitoring the live capture, with the alert kinds chosen in Alerts. */
export function MonitorToggle({ session }: { session: Session }) {
  const [error, setError] = useState<string | null>(null);
  const monitoring = isMonitoring(session);
  return (
    <span className="flex items-center gap-1.5" title="For a long unattended run: alerts while it is on, and per-minute summaries of every request">
      <ToggleButton isSelected={monitoring} isDisabled={session.status !== SessionStatus.Recording} onChange={(on) => void sendMonitor(on ? 'POST' : 'DELETE', storedKinds()).then(setError)}
        className={`${BUTTON} flex items-center gap-1.5 selected:text-accent`}>
        {monitoring && <span className="live-dot" />}Monitor
      </ToggleButton>
      {error && <span role="alert" className="text-error">{error}</span>}
    </span>
  );
}

/**
 * Monitor this stream: alerts for a long unattended run, each with when it started and cleared and the requests behind
 * it. `onOpen` opens a request by number. `now`: the newest time seen, in ms since the session started, for how long an
 * open alert has lasted. Alerts describe this route only, never other viewers.
 */
export function AlertsPanel({ session, now, onOpen }: { session: Session | null; now: number; onOpen: (no: number) => void }) {
  const [kinds, setKinds] = useState(storedKinds);
  const [error, setError] = useState<string | null>(null);
  const live = session?.status === SessionStatus.Recording;
  const monitoring = isMonitoring(session);
  const alerts = (session?.alerts ?? []).filter((a) => kinds.includes(a.kind)).toReversed();
  const toggle = (kind: AlertKind, on: boolean) => {
    const next = ALERT_KINDS.filter((k) => (k === kind ? on : kinds.includes(k)));
    setKinds(next);
    localStorage.setItem(KINDS_KEY, JSON.stringify(next));
    if (monitoring) void sendMonitor('POST', next).then(setError);
  };

  return (
    <section className="px-3 py-2">
      <div className="mb-2 flex items-center gap-3">
        <h2 className="font-semibold">Alerts</h2>
        <span className="text-muted">{monitoring ? 'Checked every few seconds; macOS notifies you when one opens, silently.' : `For long unattended runs: turn on Monitor at the top${live ? '' : ' while capturing'}.`}</span>
        {error && <span className="text-error">{error}</span>}
      </div>
      <div className="mb-2 flex flex-wrap gap-3">
        {ALERT_KINDS.map((kind) => (
          <Checkbox key={kind} isSelected={kinds.includes(kind)} onChange={(on) => toggle(kind, on)} className="group flex items-center gap-1 text-muted selected:text-text">
            <span className="inline-block size-3 rounded-sm border border-line group-selected:bg-accent" aria-hidden />
            {ALERT_NAMES[kind]}
          </Checkbox>
        ))}
      </div>
      {alerts.length === 0 ? <p className="text-muted">{session?.monitor ? 'No alerts.' : 'Not monitored.'}</p> : (
        <table className="w-full border-collapse">
          <thead className="text-left text-muted"><tr>{['Alert', 'Started', 'Ended', 'Lasted', 'Evidence'].map((h) => <th key={h} className="border-b border-line px-2 py-1 font-medium">{h}</th>)}</tr></thead>
          <tbody>
            {alerts.map((alert) => (
              <tr key={alert.id} className="align-top">
                <td className="px-2 py-1"><span className={alert.end === undefined ? 'text-error' : ''}>{alert.title}</span><span className="block text-muted">{alert.detail}</span></td>
                <td className="px-2 py-1">{seconds(alert.start / 1000)}</td>
                <td className="px-2 py-1">{alert.end === undefined ? (live ? 'ongoing' : 'open when the capture ended') : seconds(alert.end / 1000)}</td>
                <td className="px-2 py-1">{seconds(Math.max(0, (alert.end ?? now) - alert.start) / 1000)}</td>
                <td className="px-2 py-1">{alert.evidence.map((no) => <button key={no} type="button" onClick={() => onOpen(no)} className="mr-1 hover:underline">#{no}</button>)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
