import { useState } from 'react';
import { Button, Dialog, DialogTrigger, Input, Label, ListBox, ListBoxItem, NumberField, Popover } from 'react-aria-components';
import { InputKind, SessionStatus, THROTTLE_NEEDS_PAGE, THROTTLE_PRESETS, ThrottlePreset } from '../shared/constants.ts';
import type { Session } from '../shared/session.ts';
import { BUTTON } from './OpenStream.tsx';
import { setThrottle } from './useSession.ts';

const FIELD = 'w-20 rounded border border-line bg-app px-1.5 py-0.5';

/** Limits the network of the page being captured, as Chrome DevTools does, to see how the player adapts. */
export function Throttle({ session }: { session: Session | null }) {
  const [custom, setCustom] = useState({ mbps: 2, latencyMs: 100 });
  const [error, setError] = useState<string | null>(null);
  const page = session?.input.kind === InputKind.Page;
  const live = session?.status === SessionStatus.Recording;
  const current = session?.throttle?.at(-1)?.name ?? THROTTLE_PRESETS[ThrottlePreset.Off].name;
  const apply = async (body: Parameters<typeof setThrottle>[0]) => setError(await setThrottle(body));
  return (
    <DialogTrigger>
      {/* A disabled button gets no hover, so the reason sits on its wrapper. */}
      <span title={page ? (live ? undefined : 'Only while a page is being captured.') : THROTTLE_NEEDS_PAGE}>
        <Button isDisabled={!page || !live} className={BUTTON}>Network: {current}</Button>
      </span>
      <Popover placement="bottom end" className="w-72 rounded border border-line bg-app p-2 shadow-xl">
        <Dialog aria-label="Network limit" className="outline-none">
          <ListBox aria-label="Presets" selectionMode="single" onAction={(key) => void apply({ preset: key as ThrottlePreset })} className="py-1">
            {Object.entries(THROTTLE_PRESETS).map(([key, { name }]) => <ListBoxItem key={key} id={key} className="rounded px-2 py-0.5 focus:bg-select">{name}</ListBoxItem>)}
          </ListBox>
          <div className="mt-2 flex items-end gap-1.5 border-t border-line pt-2">
            <NumberField value={custom.mbps} minValue={0.05} step={0.1} onChange={(mbps) => setCustom({ ...custom, mbps })}>
              <Label className="block text-muted">Mbps</Label>
              <Input className={FIELD} />
            </NumberField>
            <NumberField value={custom.latencyMs} minValue={0} step={10} onChange={(latencyMs) => setCustom({ ...custom, latencyMs })}>
              <Label className="block text-muted">Latency ms</Label>
              <Input className={FIELD} />
            </NumberField>
            <Button isDisabled={!(custom.mbps > 0)} onPress={() => void apply(custom)} className={BUTTON}>Apply</Button>
          </div>
          {error && <p className="mt-2 text-error">{error}</p>}
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}
