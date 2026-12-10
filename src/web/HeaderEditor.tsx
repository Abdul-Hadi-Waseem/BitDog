import { useState } from 'react';
import { Button, ComboBox, Dialog, DialogTrigger, Input, ListBox, ListBoxItem, Popover, TextField } from 'react-aria-components';
import { COMMON_HEADERS, HEADER_NAME } from '../shared/headers.ts';

export type HeaderRow = { id: number; name: string; value: string };

const BUTTON = 'rounded border border-line bg-app px-3 py-1 hover:bg-bar pressed:bg-select disabled:opacity-40';
const FIELD = 'w-full rounded border border-line bg-app px-2 py-1 select-text placeholder:text-muted';

/** Only complete rows with a valid name are sent. */
export function toHeaders(rows: HeaderRow[]): Record<string, string> {
  return Object.fromEntries(rows.filter((r) => HEADER_NAME.test(r.name.trim()) && r.value.trim()).map((r) => [r.name.trim(), r.value.trim()]));
}

/** Extra headers for a manifest address: pick a common one or type any name. */
export function HeaderEditor({ rows, onChange }: { rows: HeaderRow[]; onChange: (rows: HeaderRow[]) => void }) {
  const [next, setNext] = useState(rows.length);
  const set = (id: number, change: Partial<HeaderRow>) => onChange(rows.map((r) => (r.id === id ? { ...r, ...change } : r)));
  const add = () => {
    onChange([...rows, { id: next, name: '', value: '' }]);
    setNext(next + 1);
  };
  const count = Object.keys(toHeaders(rows)).length;
  return (
    <DialogTrigger>
      <Button className={BUTTON}>{count ? `Headers: ${count}` : 'Headers'}</Button>
      <Popover placement="bottom end" className="w-[34rem] rounded border border-line bg-app p-3 shadow-xl">
        <Dialog aria-label="Request headers" className="outline-none">
          <p className="mb-2 text-muted">Sent with every request BitDog makes for a manifest address, for servers that check them. A page opened in Chrome sends its own.</p>
          <ul className="flex flex-col gap-1.5">
            {rows.map((row) => (
              <li key={row.id} className="grid grid-cols-[11rem_1fr_auto] gap-1.5">
                <ComboBox aria-label="Header name" allowsCustomValue inputValue={row.name} onInputChange={(name) => set(row.id, { name })} menuTrigger="focus">
                  <Input placeholder="Name" className={`${FIELD} ${row.name && !HEADER_NAME.test(row.name.trim()) ? 'border-error' : ''}`} />
                  <Popover className="w-44 rounded border border-line bg-app shadow-lg">
                    <ListBox className="max-h-60 overflow-auto py-1">
                      {COMMON_HEADERS.map((name) => <ListBoxItem key={name} id={name} className="px-2 py-0.5 focus:bg-select">{name}</ListBoxItem>)}
                    </ListBox>
                  </Popover>
                </ComboBox>
                <TextField aria-label={`${row.name || 'Header'} value`} value={row.value} onChange={(value) => set(row.id, { value })}>
                  <Input spellCheck="false" placeholder="Value" className={`${FIELD} font-mono`} />
                </TextField>
                <Button aria-label="Remove" onPress={() => onChange(rows.filter((r) => r.id !== row.id))} className="rounded px-2 text-muted hover:bg-bar">✕</Button>
              </li>
            ))}
          </ul>
          <Button onPress={add} className={`${BUTTON} mt-2`}>Add header</Button>
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}
