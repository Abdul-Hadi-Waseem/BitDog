import { useEffect, useState, type ReactNode } from 'react';
import { Button } from 'react-aria-components';
import type { SavedSession, Session } from '../shared/session.ts';
import { Logo } from './Brand.tsx';
import { ImportBundle } from './BundleDialog.tsx';
import { OpenStream, BUTTON } from './OpenStream.tsx';
import { SetupList, useSetup } from './Setup.tsx';
import { InterfacePicker } from './views/Connections.tsx';
import { listSaved, openSaved } from './useSession.ts';

const when = (iso: string) => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short', hour12: false });
const length = ({ startedAt, endedAt }: SavedSession) => {
  const seconds = endedAt ? Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000) : 0;
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
};

/** What BitDog opens on: start a capture, go back to an earlier one, and see what this Mac still needs. */
/** `theme` is the appearance switch, shown in the corner. */
export function Home({ live, onResume, dark, theme }: { live: Session | null; onResume: () => void; dark: boolean; theme: ReactNode }) {
  const [saved, setSaved] = useState<SavedSession[]>([]);
  const [setup, start] = useSetup();
  useEffect(() => void listSaved().then(setSaved), [live?.id, live?.status]);
  const missing = setup?.items.filter((i) => !i.ready).length ?? 0;
  return (
    <main className="h-full overflow-auto">
      <div className="mx-auto max-w-5xl px-8 py-10">
        <div className="flex items-start justify-between gap-6">
          <div><h1 className="sr-only">BitDog</h1><Logo dark={dark} height={64} /><p className="mt-2 text-muted">See what a live stream is really doing: every request, every segment, every failure, and why.</p></div>
          <div className="w-56">{theme}</div>
        </div>
        <section className="mt-8 rounded-lg border border-line bg-bar p-4">
          <h2 className="mb-2 font-semibold">Analyze a stream</h2>
          <OpenStream large />
          <p className="mt-2 text-muted">A page opens in BitDog’s own Chrome window, where you can log in or press play. A manifest address is followed like a player would, rung by rung.</p>
        </section>
        {live && (
          <section className="mt-4 flex items-center justify-between rounded-lg border border-accent p-4">
            <div><p className="font-semibold">{live.status === 'recording' ? 'Capturing now' : 'Last capture'}</p><p className="text-muted">{live.input.url}</p></div>
            <Button onPress={onResume} className={BUTTON}>Show it</Button>
          </section>
        )}
        <div className="mt-8 grid grid-cols-[1fr_22rem] gap-8">
          <section>
            <div className="mb-2 flex items-center justify-between"><h2 className="font-semibold">Recent sessions</h2><ImportBundle onImported={() => void listSaved().then(setSaved)} /></div>
            {saved.length ? (
              <ul className="divide-y divide-line rounded-lg border border-line">
                {saved.slice(0, 30).map((s) => (
                  <li key={s.id}>
                    <Button onPress={() => void openSaved(s.id).then(onResume)} className="grid w-full grid-cols-[0.6rem_9.5rem_1fr_auto] items-center gap-3 px-3 py-2 text-left hover:bg-bar">
                      <span className={`size-2 rounded-full ${s.status === 'failed' || s.incidents ? 'bg-error' : 'bg-accent'}`} />
                      <span className="text-muted">{when(s.startedAt)}</span>
                      <span className="truncate">{s.url}{s.imported && <span className="text-muted"> · imported from {s.imported.file} · redacted</span>}</span>
                      <span className="text-muted">{length(s)} · {s.incidents ? <span className="text-error">{s.incidents} failures</span> : `${s.documents} playlists`}</span>
                    </Button>
                  </li>
                ))}
              </ul>
            ) : <p className="rounded-lg border border-dashed border-line p-4 text-muted">Captures are saved on this Mac as you make them, and show here to open again, even offline.</p>}
          </section>
          <section>
            <h2 className="mb-2 font-semibold">This Mac {missing ? <span className="font-normal text-warn">· {missing} missing</span> : <span className="font-normal text-muted">· ready</span>}</h2>
            <div className="rounded-lg border border-line p-3"><SetupList state={setup} start={start} /><div className="mt-3 border-t border-line pt-3"><InterfacePicker /></div></div>
          </section>
        </div>
      </div>
    </main>
  );
}
