import { useState } from 'react';
import { Button, Dialog, DialogTrigger, Input, Label, ListBox, ListBoxItem, NumberField, Popover, Select, SelectValue, TextField } from 'react-aria-components';
import { InputKind, RequestRole, SessionStatus } from '../shared/constants.ts';
import { AbortCode, ANY_RUNG, describeFault, FAULT_PRESETS, FAULT_ROLES, FaultAction, faultOutcomes, FAULTS_NEED_PAGE, FAULTS_PATH, type FaultRule } from '../shared/faults.ts';
import type { Session } from '../shared/session.ts';
import { BUTTON } from './OpenStream.tsx';
import type { Row } from './rows.ts';

const FIELD = 'w-24 rounded border border-line bg-app px-1.5 py-0.5';
/** Used when the playing rung's playlist states none. */
const DEFAULT_TARGET_S = 6;
/** The one number each action needs, and its label. */
const SETTING: Readonly<Record<FaultAction, { key: 'status' | 'delayMs' | 'stallS' | 'bytes' | null; label: string; value: number }>> = {
  [FaultAction.Status]: { key: 'status', label: 'HTTP status', value: 404 }, [FaultAction.Delay]: { key: 'delayMs', label: 'Delay ms', value: 3000 },
  [FaultAction.Abort]: { key: null, label: '', value: 0 }, [FaultAction.StallPlaylist]: { key: 'stallS', label: 'Stall s', value: 12 },
  [FaultAction.Truncate]: { key: 'bytes', label: 'Keep bytes', value: 1000 },
};
const s = (ms: number | undefined) => (ms === undefined ? '' : `${(ms / 1000).toFixed(1)} s`);

function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly T[]; onChange: (value: T) => void }) {
  return (
    <Select selectedKey={value} onSelectionChange={(key) => onChange(key as T)}>
      <Label className="block text-muted">{label}</Label>
      <Button className={`${BUTTON} min-w-24 px-1.5 py-0.5 text-left`}><SelectValue /></Button>
      <Popover className="rounded border border-line bg-app p-1 shadow-xl">
        <ListBox>{options.map((o) => <ListBoxItem key={o} id={o} className="rounded px-2 py-0.5 focus:bg-select">{o}</ListBoxItem>)}</ListBox>
      </Popover>
    </Select>
  );
}

const optional = (value: number) => (Number.isFinite(value) ? value : undefined);

/** Injects faults into the page's own requests and shows how the player reacted to each. Always shows when faults are on. */
export function FaultPanel({ session, rows }: { session: Session | null; rows: Row[] }) {
  const [rule, setRule] = useState<FaultRule>({ target: ANY_RUNG, role: RequestRole.Segment, action: FaultAction.Status, status: 404, count: 1 });
  const [error, setError] = useState<string | null>(null);
  const page = session?.input.kind === InputKind.Page;
  const live = session?.status === SessionStatus.Recording;
  const rules = session?.faults?.rules ?? [];
  // The engine notes when a rule runs out, by count or by time.
  const active = live ? rules.filter((r) => r.endedAt === undefined) : [];
  const playing = rows.findLast((r) => r.by === 'player' && r.type === RequestRole.Segment && r.rung && !r.audio);
  const targetS = session?.documents.find((d) => d.id === playing?.request.documentId)?.facts?.targetDuration ?? DEFAULT_TARGET_S;
  const rungs = [ANY_RUNG, ...new Set(rows.flatMap((r) => (r.rung ? [r.rung] : [])))];
  const outcomes = session ? faultOutcomes(session, rows, rows.at(-1)?.request.at) : [];
  const setting = SETTING[rule.action];

  const send = async (init: RequestInit, path = FAULTS_PATH) => {
    try {
      const response = await fetch(path, init);
      setError(response.ok ? null : ((await response.json()) as { message: string }).message);
    } catch {
      setError('BitDog’s engine is not answering.');
    }
  };
  const add = (body: FaultRule) => send({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined && v !== ''))) });
  const remove = (id: string) => send({ method: 'DELETE' }, `${FAULTS_PATH}/${encodeURIComponent(id)}`);
  const setAction = (action: FaultAction) => {
    const next = SETTING[action];
    setRule({ ...rule, action, status: undefined, delayMs: undefined, stallS: undefined, bytes: undefined, abort: action === FaultAction.Abort ? AbortCode.Reset : undefined, ...(next.key ? { [next.key]: next.value } : {}), role: action === FaultAction.StallPlaylist ? RequestRole.Playlist : rule.role });
  };

  return (
    <DialogTrigger>
      <Button isDisabled={!session} className={`${BUTTON} ${active.length ? 'border-error text-error' : ''}`}>{active.length ? `Faults: ${active.length} active` : 'Faults'}</Button>
      <Popover placement="bottom end" className="max-h-[80vh] w-[46rem] overflow-auto rounded border border-line bg-app p-2 shadow-xl">
        <Dialog aria-label="Fault injection" className="space-y-2 outline-none">
          {!page ? <p className="text-muted">{FAULTS_NEED_PAGE}</p> : <>
            <div className="flex flex-wrap gap-1.5">
              {FAULT_PRESETS.map((preset) => <Button key={preset.name} isDisabled={!live} onPress={() => void add(preset.rule(playing?.rung || ANY_RUNG, targetS))} className={BUTTON}>{preset.name}</Button>)}
            </div>
            <div className="flex flex-wrap items-end gap-1.5 border-t border-line pt-2">
              <Choice label="Rung" value={rule.target} options={rungs} onChange={(target) => setRule({ ...rule, target })} />
              <Choice label="Request" value={rule.role} options={FAULT_ROLES} onChange={(role) => setRule({ ...rule, role })} />
              <Choice label="Action" value={rule.action} options={Object.values(FaultAction)} onChange={setAction} />
              {setting.key && <NumberField value={rule[setting.key] ?? NaN} minValue={0} onChange={(value) => setRule({ ...rule, [setting.key!]: optional(value) })}><Label className="block text-muted">{setting.label}</Label><Input className={FIELD} /></NumberField>}
              {rule.action === FaultAction.Abort && <Choice label="Error" value={rule.abort ?? AbortCode.Reset} options={Object.values(AbortCode)} onChange={(abort) => setRule({ ...rule, abort })} />}
              <NumberField value={rule.from ?? NaN} minValue={0} onChange={(from) => setRule({ ...rule, from: optional(from) })}><Label className="block text-muted">Seq from</Label><Input className={FIELD} /></NumberField>
              <NumberField value={rule.to ?? NaN} minValue={0} onChange={(to) => setRule({ ...rule, to: optional(to) })}><Label className="block text-muted">Seq to</Label><Input className={FIELD} /></NumberField>
              <TextField value={rule.urlIncludes ?? ''} onChange={(urlIncludes) => setRule({ ...rule, urlIncludes: urlIncludes || undefined })}><Label className="block text-muted">Address contains</Label><Input className={FIELD} /></TextField>
              <NumberField value={rule.count ?? NaN} minValue={1} onChange={(count) => setRule({ ...rule, count: optional(count) })}><Label className="block text-muted">Next N</Label><Input className={FIELD} /></NumberField>
              <NumberField value={rule.durationS ?? NaN} minValue={1} onChange={(durationS) => setRule({ ...rule, durationS: optional(durationS) })}><Label className="block text-muted">For s</Label><Input className={FIELD} /></NumberField>
              <Button isDisabled={!live} onPress={() => void add(rule)} className={BUTTON}>Add</Button>
            </div>
          </>}
          {error && <p className="text-error">{error}</p>}
          {active.length > 0 && (
            <ul className="border-t border-line pt-2">
              {active.map((r) => <li key={r.id} className="flex items-center justify-between gap-2 py-0.5"><span className="text-error">{describeFault(r)}, used {r.used}×</span><Button onPress={() => void remove(r.id)} className={BUTTON}>Remove</Button></li>)}
            </ul>
          )}
          {outcomes.length > 0 && (
            <table className="w-full border-collapse border-t border-line text-left">
              <thead className="text-muted"><tr>{['Time', 'BitDog injected', 'Request', 'Retries', 'Next good', 'Switched to', 'Stall'].map((h) => <th key={h} className="px-1.5 py-1 font-medium">{h}</th>)}</tr></thead>
              <tbody className="select-text">
                {outcomes.map(({ fault, retries, recoveredAfter, switchedTo, stallMs, stallOngoing }, i) => (
                  <tr key={i} className="border-t border-line [&>td]:px-1.5 [&>td]:py-1">
                    <td>{s(fault.at)}</td><td>{fault.what}</td>
                    <td className="font-mono text-[11px]">{[fault.rung, fault.role, fault.sequence === undefined ? '' : `seq ${fault.sequence}`].filter(Boolean).join(' ')}</td>
                    <td>{retries}</td><td>{recoveredAfter === undefined ? 'not yet' : `after ${s(recoveredAfter)}`}</td><td>{switchedTo ?? ''}</td>
                    <td className={stallMs ? 'text-error' : ''}>{stallMs === undefined ? 'none' : `${s(stallMs)}${stallOngoing ? ', still waiting' : ''}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}
