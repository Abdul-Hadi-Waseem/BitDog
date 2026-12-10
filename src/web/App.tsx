import { useMemo, useState, type ReactNode } from 'react';
import { Button, Tab, TabList, TabPanel, Tabs } from 'react-aria-components';
import { InputKind, SessionStatus } from '../shared/constants.ts';
import type { Session } from '../shared/session.ts';
import { groupStreams } from '../shared/streams.ts';
import type { Issue } from '../shared/issues.ts';
import { toRows } from './rows.ts';
import { Summary } from './Summary.tsx';
import { Home } from './Home.tsx';
import { Mark } from './Brand.tsx';
import { BUTTON } from './OpenStream.tsx';
import { Monitor } from './views/Monitor.tsx';
import { reportUrl, stopSession, useSession } from './useSession.ts';
import { Throttle } from './Throttle.tsx';
import { Failures } from './views/Failures.tsx';
import { Ladder } from './views/Ladder.tsx';
import { Player } from './views/Player.tsx';
import { Playlists } from './views/Playlists.tsx';
import { Segments } from './views/Segments.tsx';
import { Spec } from './views/Spec.tsx';
import { Ads } from './views/Ads.tsx';
import { LowLatency } from './views/LowLatency.tsx';
import { Requests } from './views/Requests.tsx';
import { Servers } from './views/Servers.tsx';
import { Timing } from './views/Timing.tsx';

const SECTION = 'flex cursor-default items-center justify-between rounded px-2.5 py-1.5 text-muted hover:bg-bar selected:bg-select selected:text-text';
const elapsed = (from: string, to?: string) => {
  const s = Math.max(0, Math.round(((to ? Date.parse(to) : Date.now()) - Date.parse(from)) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export function App() {
  const { session, requests, samples, connected } = useSession();
  const [home, setHome] = useState(true);
  const [section, setSection] = useState('monitor');
  const streams = useMemo(() => (session ? groupStreams(session) : []), [session]);
  const timing = useMemo(() => session?.timing ?? { findings: [], behindLive: [] }, [session?.timing]);
  const rows = useMemo(() => {
    const byRequest = Map.groupBy(timing.findings.filter((f) => f.requestNo !== undefined), (f) => f.requestNo!);
    return toRows(requests, streams, new Map([...byRequest].map(([no, list]) => [no, list.map(({ check, ...f }): Issue => ({ ...f, name: check }))])), session?.throttle);
  }, [requests, streams, timing, session?.throttle]);
  // A new capture, from Home or from a saved session, opens on its Monitor.
  const [shown, setShown] = useState<string | null>(null);
  if (session && session.id !== shown) {
    setShown(session.id);
    setHome(false);
    setSection('monitor');
  }
  const running = session?.status === SessionStatus.Opening || session?.status === SessionStatus.Recording;
  const flagged = rows.filter((row) => row.issues.length).length;
  const offline = !connected && <p role="alert" className="bg-error px-3 py-1 text-app">BitDog’s engine is not answering. Quit BitDog and open it again.</p>;
  if (home || !session) return <div className="flex h-full flex-col"><div className="drag h-7 shrink-0" />{offline}<Home live={session} onResume={() => setHome(false)} /></div>;
  const ready = streams.length > 0 || rows.length > 0 || session.incidents.length > 0;
  const sections: [id: string, label: string, count?: ReactNode][] = [
    ['monitor', 'Monitor'], ['requests', 'Requests', <>{rows.length.toLocaleString()}{flagged > 0 && <span className="ml-1 text-warn">· {flagged}</span>}</>], ['segments', 'Segments'], ['playlists', 'Playlists'], ['ladder', 'Ladder'], ['spec', 'Spec checks'], ['lowlatency', 'Low latency'], ['ads', 'Ads'],
    ['timing', 'Timing', timing.findings.length > 0 && <span className="text-warn">{timing.findings.length}</span>], ['servers', 'Servers'], ['player', 'Player'],
    ['failures', 'Failures', session.incidents.length > 0 && <span className="text-error">{session.incidents.length}</span>],
  ];
  return (
    <div className="flex h-full flex-col">
      <header className="drag flex items-center gap-3 border-b border-line bg-bar py-1.5 pr-3 pl-22">
        <Button onPress={() => setHome(true)} className="flex items-center gap-1.5 rounded px-1.5 py-0.5 font-semibold hover:bg-select"><Mark size={16} />BitDog</Button>
        <span className="min-w-0 flex-1 truncate text-muted select-text">{session.input.url}</span>
        <span className={`flex items-center gap-1.5 ${running ? 'text-error' : 'text-muted'}`}>{running && <span className="size-2 animate-pulse rounded-full bg-error" />}{running ? 'Capturing' : 'Finished'} {elapsed(session.startedAt, session.endedAt)}</span>
        <Throttle session={session} />
        <a href={reportUrl()} download className={BUTTON} title="A single HTML file with the findings, to share or attach to a ticket">Report</a>
        <Button isDisabled={!running} onPress={() => void stopSession()} className={BUTTON}>Stop</Button>
        <Button onPress={() => setHome(true)} className={BUTTON}>New stream</Button>
      </header>
      {offline}
      {session.problem && <p role="alert" className="border-b border-line px-3 py-1 text-error">{session.problem}</p>}
      {ready ? (
        <>
          <Summary session={session} stream={streams[0]} samples={samples} />
          <Tabs orientation="vertical" selectedKey={section} onSelectionChange={(key) => setSection(String(key))} className="flex min-h-0 flex-1">
            <TabList aria-label="Sections" className="flex w-40 shrink-0 flex-col gap-0.5 border-r border-line p-2">
              {sections.map(([id, label, count]) => <Tab key={id} id={id} className={SECTION}><span>{label}</span><span className="text-[11px]">{count}</span></Tab>)}
            </TabList>
            <TabPanel id="monitor" className="min-h-0 flex-1"><Monitor session={session} rows={rows} samples={samples} onOpen={setSection} /></TabPanel>
            <TabPanel id="requests" className="min-h-0 flex-1"><Requests key={session.id} rows={rows} pageOpened={session.input.kind === InputKind.Page} packets={session.packetCapture} /></TabPanel>
            <TabPanel id="segments" className="min-h-0 flex-1"><Segments key={session.id} rows={rows} findings={timing.findings} /></TabPanel>
            <TabPanel id="playlists" className="min-h-0 flex-1"><Playlists key={session.id} rows={rows} startedAt={Date.parse(session.startedAt)} /></TabPanel>
            <TabPanel id="spec" className="min-h-0 flex-1"><Spec stream={streams[0]} rows={rows} /></TabPanel>
            <TabPanel id="lowlatency" className="min-h-0 flex-1"><LowLatency rows={rows} /></TabPanel>
            <TabPanel id="ads" className="min-h-0 flex-1"><Ads key={session.id} session={session.id} stream={streams[0]} rows={rows} /></TabPanel>
            <TabPanel id="ladder" className="min-h-0 flex-1"><Ladder key={session.id} streams={streams} rows={rows} /></TabPanel>
            <TabPanel id="timing" className="min-h-0 flex-1"><Timing findings={timing.findings} behindLive={timing.behindLive} /></TabPanel>
            <TabPanel id="servers" className="min-h-0 flex-1"><Servers rows={rows} servers={session.servers} packets={session.packetCapture} /></TabPanel>
            <TabPanel id="player" className="min-h-0 flex-1"><Player samples={samples} rows={rows} session={session} /></TabPanel>
            <TabPanel id="failures" className="min-h-0 flex-1"><Failures incidents={session.incidents} pageOpened={session.input.kind === InputKind.Page} /></TabPanel>
          </Tabs>
        </>
      ) : <Waiting session={session} />}
    </div>
  );
}

function Waiting({ session }: { session: Session | null }) {
  const [title, help] = waitingText(session);
  return <main className="m-auto max-w-md px-6 pb-16"><h1 className="text-base font-semibold">{title}</h1><p className="mt-1 text-[13px] text-muted">{help}</p></main>;
}

function waitingText(session: Session | null): [string, string] {
  const manifest = session?.input.kind === InputKind.Manifest;
  switch (session?.status) {
    case undefined: return ['', ''];
    case SessionStatus.Opening: return [manifest ? 'Reading the manifest' : 'Opening Chrome', ''];
    case SessionStatus.Recording: return manifest ? ['Reading the manifest', ''] : ['Waiting for the video', 'If it has not started, press play in the Chrome window.'];
    case SessionStatus.Failed: return ['That did not open', session?.error ?? ''];
    case SessionStatus.Ended: return ['No stream was found', 'The page loaded no HLS or DASH manifest while it was open. Open it again and let the video play for a few seconds.'];
  }
}
