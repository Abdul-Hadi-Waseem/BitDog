import { useState, type FormEvent } from 'react';
import { Button, Input, TextField } from 'react-aria-components';
import { HeaderEditor, toHeaders, type HeaderRow } from './HeaderEditor.tsx';
import { openUrl } from './useSession.ts';

export const BUTTON = 'rounded border border-line bg-app px-3 py-1 hover:bg-bar pressed:bg-select disabled:opacity-40';

/** The address of a page or manifest, extra headers, and Open stream. */
export function OpenStream({ large = false }: { large?: boolean }) {
  const [url, setUrl] = useState('');
  const [headers, setHeaders] = useState<HeaderRow[]>([{ id: 0, name: 'Referer', value: '' }]);
  const [problem, setProblem] = useState<string | null>(null);
  const open = async (event: FormEvent) => {
    event.preventDefault();
    setProblem(await openUrl(url, toHeaders(headers)));
  };
  return (
    <form onSubmit={open}>
      <div className="flex items-center gap-2">
        <TextField aria-label="Page or manifest address" autoFocus value={url} onChange={setUrl} className="min-w-0 flex-1">
          <Input spellCheck="false" placeholder="Address of a page with a player, or of a manifest (.m3u8)" className={`w-full rounded border border-line bg-app px-2 select-text placeholder:text-muted ${large ? 'py-2 text-sm' : 'py-1'}`} />
        </TextField>
        <HeaderEditor rows={headers} onChange={setHeaders} />
        <Button type="submit" isDisabled={!url.trim()} className={`${BUTTON} ${large ? 'bg-accent py-2 text-sm font-semibold text-white disabled:bg-app disabled:text-muted' : ''}`}>Open stream</Button>
      </div>
      {problem && <p role="alert" className="mt-1 text-error">{problem}</p>}
    </form>
  );
}
