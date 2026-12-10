import { useState } from 'react';
import { Button, Checkbox, Dialog, DialogTrigger, FileTrigger, Popover } from 'react-aria-components';
import { BUNDLE_EXTENSION, BundleApi, type BundleOptions, type BundlePreview } from '../shared/bundle.ts';
import { bytes } from './format.ts';
import { BUTTON } from './OpenStream.tsx';
import { useFetched } from './useSession.ts';

const CHECK = 'flex items-center gap-2 disabled:opacity-40 [&[data-selected]>span]:bg-accent';
const BOX = 'size-3 rounded-sm border border-line';

const query = ({ includePackets, hideIps }: BundleOptions) => `?includePackets=${includePackets}&hideIps=${hideIps}`;

/** Exports a saved session as a redacted evidence bundle, showing exactly what the file will hold before it is made. */
export function ExportBundle({ sessionId }: { sessionId: string }) {
  const [options, setOptions] = useState<BundleOptions>({ includePackets: false, hideIps: false });
  return (
    <DialogTrigger>
      <Button className={BUTTON}>Evidence bundle</Button>
      <Popover placement="bottom end" className="max-h-[80vh] w-[40rem] overflow-auto rounded border border-line bg-app p-3 shadow-xl">
        <Dialog aria-label="Evidence bundle" className="space-y-2 outline-none">
          <p className="text-muted">One redacted file of this session for another engineer to open in BitDog. Nothing is sent anywhere.</p>
          <Checkbox isSelected={options.hideIps} onChange={(hideIps) => setOptions({ ...options, hideIps })} className={CHECK}><span className={BOX} />Hide IP addresses</Checkbox>
          <Checkbox isSelected={options.includePackets && !options.hideIps} isDisabled={options.hideIps} onChange={(includePackets) => setOptions({ ...options, includePackets })} className={CHECK}>
            <span className={BOX} />Include the packet file (not redacted; left out when IP addresses are hidden)
          </Checkbox>
          <Contents path={`${BundleApi.preview}/${encodeURIComponent(sessionId)}${query(options)}`} />
          <a href={`${BundleApi.export}/${encodeURIComponent(sessionId)}${query(options)}`} download={`${sessionId}${BUNDLE_EXTENSION}`} className="inline-block rounded bg-accent px-3 py-1 font-semibold text-white hover:opacity-90">Export</a>
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}

function Contents({ path }: { path: string }) {
  const preview = useFetched<BundlePreview>(path);
  if (!preview) return <p className="text-muted">Working out what the file will hold…</p>;
  const { contents, redactions } = preview.manifest;
  return (
    <div className="space-y-2 border-t border-line pt-2">
      <p>
        {contents.requests.toLocaleString()} requests, {contents.samples.toLocaleString()} player samples, {contents.documents} playlists, {contents.packetFiles} packet files.
        {' '}Session {bytes(contents.bytes.session)}, requests {bytes(contents.bytes.capture)}{contents.packetFiles ? `, packets ${bytes(contents.bytes.packets)}` : ''}; file {bytes(preview.fileBytes)} compressed.
      </p>
      <ul className="list-disc pl-5">{redactions.map((r) => <li key={r}>{r}</li>)}</ul>
      {preview.samples.length > 0 && (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-3 font-mono text-[11px] break-all select-text">
          {preview.samples.map(({ before, after }) => <div key={before} className="contents"><dt className="text-muted">now</dt><dd>{before}</dd><dt className="text-muted">sent</dt><dd className="mb-1">{after}</dd></div>)}
        </dl>
      )}
    </div>
  );
}

/** Opens a `.bitdog` file as a new, read-only saved session. */
export function ImportBundle({ onImported }: { onImported: (id: string) => void }) {
  const [error, setError] = useState('');
  const pick = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    const response = await fetch(`${BundleApi.import}?name=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file }).catch(() => null);
    const answer = (await response?.json().catch(() => null)) as { id?: string; message?: string } | null;
    setError(answer?.id ? '' : answer?.message ?? 'BitDog’s engine is not answering.');
    if (answer?.id) onImported(answer.id);
  };
  return (
    <span className="inline-flex items-center gap-2">
      <FileTrigger acceptedFileTypes={[BUNDLE_EXTENSION]} onSelect={(files) => void pick(files)}><Button className={BUTTON}>Import bundle…</Button></FileTrigger>
      {error && <span className="text-error">{error}</span>}
    </span>
  );
}
