import { Activity, BellRing, Cable, Film, KeyRound, GitCompareArrows, History, Layers, List, ListChecks, ListVideo, Megaphone, MonitorPlay, OctagonAlert, Server, Timer, Zap, type LucideIcon } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { useHotkeys } from 'react-hotkeys-hook';
import { Button, Tab, TabList, TabPanel, Tabs } from 'react-aria-components';
import { InputKind, SessionStatus } from '../shared/constants.ts';
import type { Session } from '../shared/session.ts';
import { groupStreams } from '../shared/streams.ts';
import type { Issue } from '../shared/issues.ts';
import { toRows } from './rows.ts';
import { Summary } from './Summary.tsx';
import { Home } from './Home.tsx';
import { Mark } from './Brand.tsx';
import { THEMES, useTheme } from './theme.ts';
import { ThemeSwitch } from './ThemeSwitch.tsx';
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
import { Changes } from './views/Changes.tsx';
import { Compare } from './views/Compare.tsx';
import { Connections } from './views/Connections.tsx';
import { Drm } from './views/Drm.tsx';
import { FaultPanel } from './FaultPanel.tsx';
import { LowLatency } from './views/LowLatency.tsx';
import { Requests } from './views/Requests.tsx';
import { Servers } from './views/Servers.tsx';
import { Timing } from './views/Timing.tsx';
import { AlertsPanel, MonitorToggle } from './AlertsPanel.tsx';
import { ExportBundle } from './BundleDialog.tsx';
import { Explain } from './Explain.tsx';

const SECTION = 'flex cursor-default items-center gap-2 rounded px-2.5 py-1.5 text-muted hover:bg-raised selected:bg-accent-soft selected:text-text';
/** Sidebar groups, in order, per docs/PRODUCT.md §2. */
const Group = { Capture: 'Capture', Analyze: 'Analyze', Investigate: 'Investigate' } as const;
type Group = (typeof Group)[keyof typeof Group];
/** Sidebar order; `key` is the digit that opens it with ⌘: the first nine in order, ⌘0 for Failures. */
const SECTIONS: { id: string; label: string; icon: LucideIcon; group: Group; key?: string }[] = [
  { id: 'monitor', label: 'Monitor', icon: Activity, group: Group.Capture, key: '1' }, { id: 'requests', label: 'Requests', icon: List, group: Group.Capture, key: '2' },
  { id: 'segments', label: 'Segments', icon: Film, group: Group.Capture, key: '3' }, { id: 'playlists', label: 'Playlists', icon: ListVideo, group: Group.Capture, key: '4' },
  { id: 'player', label: 'Player', icon: MonitorPlay, group: Group.Capture, key: '5' }, { id: 'connections', label: 'Connections', icon: Cable, group: Group.Capture, key: '6' },
  { id: 'ladder', label: 'Ladder', icon: Layers, group: Group.Analyze, key: '7' }, { id: 'timing', label: 'Timing', icon: Timer, group: Group.Analyze, key: '8' },
  { id: 'spec', label: 'Spec checks', icon: ListChecks, group: Group.Analyze, key: '9' }, { id: 'lowlatency', label: 'Low latency', icon: Zap, group: Group.Analyze },
  { id: 'ads', label: 'Ads', icon: Megaphone, group: Group.Analyze }, { id: 'drm', label: 'DRM', icon: KeyRound, group: Group.Analyze },
  { id: 'changes', label: 'Changes', icon: History, group: Group.Analyze }, { id: 'servers', label: 'Servers', icon: Server, group: Group.Analyze },
  { id: 'failures', label: 'Failures', icon: OctagonAlert, group: Group.Investigate, key: '0' }, { id: 'alerts', label: 'Alerts', icon: BellRing, group: Group.Investigate },
  { id: 'compare', label: 'Compare', icon: GitCompareArrows, group: Group.Investigate },
];
/**
 * The tab list is `display: contents`, so its tabs and these headings share one flex column and CSS `order` puts each
 * heading above its group; the headings stay outside the tab list and out of its keyboard navigation.
 */
const HEADINGS = Object.values(Group).map((group, n) => ({ group, order: SECTIONS.findIndex((s) => s.group === group) + n }));
const orderOf = (index: number) => index + Object.values(Group).indexOf(SECTIONS[index]!.group) + 1;
const FILTER_FIELD = 'input[aria-label="Filter"]';
const ADDRESS_FIELD = 'input[aria-label="Page or manifest address"]';
const HOTKEYS = { enableOnFormTags: true, preventDefault: true } as const;
/** Focuses a field once the section holding it has rendered. */
const focusLater = (selector: string) => requestAnimationFrame(() => document.querySelector<HTMLInputElement>(selector)?.focus());
const elapsed = (from: string, to?: string) => {
  const s = Math.max(0, Math.round(((to ? Date.parse(to) : Date.now()) - Date.parse(from)) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

export function App() {
  const { session, requests, samples, connected } = useSession();
  const [home, setHome] = useState(true);
  const [section, setSection] = useState('monitor');
  // A request another view pointed at, opened in Requests.
  const [openNo, setOpenNo] = useState<number>();
  const openRequest = (no: number) => { setOpenNo(no); setSection('requests'); };
  const { theme, setTheme, dark } = useTheme();
  useHotkeys(SECTIONS.flatMap((s) => (s.key ? [`mod+${s.key}`] : [])), (_event, { keys }) => {
    const found = SECTIONS.find((s) => keys?.includes(s.key ?? ''));
    if (found) { setHome(false); setSection(found.id); }
  }, HOTKEYS);
  useHotkeys('mod+f', () => { setHome(false); setSection('requests'); focusLater(FILTER_FIELD); }, HOTKEYS);
  useHotkeys('mod+n,mod+l', () => { setHome(true); focusLater(ADDRESS_FIELD); }, HOTKEYS);
  useHotkeys('mod+period', () => void stopSession(), HOTKEYS);
  useHotkeys('mod+alt+t', () => setTheme(THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length]!), HOTKEYS, [theme]);
  const streams = useMemo(() => (session ? groupStreams(session) : []), [session]);
  const timing = useMemo(() => session?.timing ?? { findings: [], behindLive: [] }, [session?.timing]);
  const rows = useMemo(() => {
    const byRequest = Map.groupBy(timing.findings.filter((f) => f.requestNo !== undefined), (f) => f.requestNo!);
    return toRows(requests, streams, new Map([...byRequest].map(([no, list]) => [no, list.map(({ check, ...f }): Issue => ({ ...f, name: check }))])), session?.throttle, session?.networks);
  }, [requests, streams, timing, session?.throttle, session?.networks]);
  // A new capture, from Home or from a saved session, opens on its Monitor.
  const [shown, setShown] = useState<string | null>(null);
  if (session && session.id !== shown) {
    setShown(session.id);
    setHome(false);
    setSection('monitor');
  }
  const running = session?.status === SessionStatus.Opening || session?.status === SessionStatus.Recording;
  const flagged = rows.filter((row) => row.issues.length).length;
  const openAlerts = session?.alerts?.filter((a) => a.end === undefined).length ?? 0;
  const offline = !connected && <p role="alert" className="bg-error px-3 py-1 text-app">BitDog’s engine is not answering. Quit BitDog and open it again.</p>;
  if (home || !session) return <div className="flex h-full flex-col"><div className="drag h-7 shrink-0" />{offline}<Guarded><Home live={session} onResume={() => setHome(false)} dark={dark} theme={<ThemeSwitch theme={theme} onChange={setTheme} />} /></Guarded></div>;
  const ready = streams.length > 0 || rows.length > 0 || session.incidents.length > 0;
  const counts: Record<string, ReactNode> = {
    // Every request of the run is counted; memory holds the newest REQUEST_WINDOW of them.
    requests: <>{(rows.at(-1)?.no ?? 0).toLocaleString()}{flagged > 0 && <span className="ml-1 text-warn">· {flagged}</span>}</>,
    timing: timing.findings.length > 0 && <span className="text-warn">{timing.findings.length}</span>,
    failures: session.incidents.length > 0 && <span className="text-error">{session.incidents.length}</span>,
    alerts: openAlerts > 0 && <span className="text-error">{openAlerts}</span>,
  };
  return (
    <div className="flex h-full flex-col">
      <header className="drag flex items-center gap-3 border-b border-line bg-bar py-1.5 pr-3 pl-22">
        <Button onPress={() => setHome(true)} aria-label="BitDog" className="flex items-center gap-1.5 rounded px-1.5 py-0.5 hover:bg-raised"><Mark size={18} /><span className="text-[13px] font-bold tracking-tight">Bit<span className="text-accent">Dog</span></span></Button>
        <span className="min-w-0 flex-1 truncate text-muted select-text">{session.input.url}</span>
        <span className={`flex items-center gap-1.5 font-mono ${running ? 'text-accent' : 'text-muted'}`}>{running && <span className="live-dot" />}{running ? 'Capturing' : 'Finished'} {elapsed(session.startedAt, session.endedAt)}</span>
        <Throttle session={session} />
        <FaultPanel session={session} rows={rows} />
        <MonitorToggle session={session} />
        <a href={reportUrl()} download className={BUTTON} title="A single HTML file with the findings, to share or attach to a ticket">Report</a>
        <ExportBundle sessionId={session.id} />
        <Explain sessionId={session.id} />
        <Button isDisabled={!running} onPress={() => void stopSession()} className={BUTTON}>Stop <kbd className="ml-1 text-[10px] text-muted">⌘.</kbd></Button>
        <Button onPress={() => setHome(true)} className={BUTTON}>New stream</Button>
      </header>
      {offline}
      {session.problem && <p role="alert" className="border-b border-line px-3 py-1 text-error">{session.problem}</p>}
      {ready ? (
        <>
          <Summary session={session} stream={streams[0]} samples={samples} />
          <Tabs orientation="vertical" selectedKey={section} onSelectionChange={(key) => { setOpenNo(undefined); setSection(String(key)); }} className="flex min-h-0 flex-1">
            <div className="flex w-44 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-line bg-bar p-2">
              {HEADINGS.map(({ group, order }) => <div key={group} aria-hidden style={{ order }} className="px-2.5 pt-2 pb-0.5 text-[10px] font-semibold tracking-wider text-muted uppercase first:pt-0">{group}</div>)}
              <TabList aria-label="Sections" className="contents">
                {SECTIONS.map(({ id, label, icon: Icon, key, group }, index) => (
                  <Tab key={id} id={id} aria-label={`${label}${counts[id] ? `, ${counts[id]}` : ''}, ${group} group`} className={SECTION} style={{ order: orderOf(index) }}>
                    <Icon size={14} aria-hidden className="shrink-0" /><span className="flex-1">{label}</span>
                    <span className="font-mono text-[11px]">{counts[id] || (key && <kbd className="text-[10px] opacity-50">⌘{key}</kbd>)}</span>
                  </Tab>
                ))}
              </TabList>
              <div className="order-last mt-auto pt-2"><ThemeSwitch theme={theme} onChange={setTheme} /></div>
            </div>
            <TabPanel id="monitor" className="min-h-0 flex-1"><Guarded><Monitor session={session} rows={rows} samples={samples} onOpen={setSection} /></Guarded></TabPanel>
            <TabPanel id="requests" className="min-h-0 flex-1"><Guarded><Requests key={`${session.id} ${openNo}`} selectNo={openNo} rows={rows} pageOpened={session.input.kind === InputKind.Page} packets={session.packetCapture} /></Guarded></TabPanel>
            <TabPanel id="segments" className="min-h-0 flex-1"><Guarded><Segments key={session.id} rows={rows} findings={timing.findings} /></Guarded></TabPanel>
            <TabPanel id="playlists" className="min-h-0 flex-1"><Guarded><Playlists key={session.id} rows={rows} startedAt={Date.parse(session.startedAt)} /></Guarded></TabPanel>
            <TabPanel id="spec" className="min-h-0 flex-1"><Guarded><Spec stream={streams[0]} rows={rows} /></Guarded></TabPanel>
            <TabPanel id="lowlatency" className="min-h-0 flex-1"><Guarded><LowLatency rows={rows} /></Guarded></TabPanel>
            <TabPanel id="ads" className="min-h-0 flex-1"><Guarded><Ads key={session.id} session={session.id} stream={streams[0]} rows={rows} /></Guarded></TabPanel>
            <TabPanel id="changes" className="min-h-0 flex-1"><Guarded><Changes key={session.id} session={session} rows={rows} /></Guarded></TabPanel>
            <TabPanel id="alerts" className="min-h-0 flex-1 overflow-auto"><Guarded><AlertsPanel session={session} now={samples.at(-1)?.at ?? rows.at(-1)?.request.at ?? 0} onOpen={openRequest} /></Guarded></TabPanel>
            <TabPanel id="compare" className="min-h-0 flex-1"><Guarded><Compare key={session.id} current={session} /></Guarded></TabPanel>
            <TabPanel id="connections" className="min-h-0 flex-1"><Guarded><Connections key={session.id} session={session} rows={rows} /></Guarded></TabPanel>
            <TabPanel id="drm" className="min-h-0 flex-1"><Guarded><Drm session={session} rows={rows} /></Guarded></TabPanel>
            <TabPanel id="ladder" className="min-h-0 flex-1"><Guarded><Ladder key={session.id} streams={streams} rows={rows} onOpenRequest={openRequest} /></Guarded></TabPanel>
            <TabPanel id="timing" className="min-h-0 flex-1"><Guarded><Timing findings={timing.findings} behindLive={timing.behindLive} rows={rows} samples={samples} onOpenRequest={openRequest} /></Guarded></TabPanel>
            <TabPanel id="servers" className="min-h-0 flex-1"><Guarded><Servers rows={rows} servers={session.servers} packets={session.packetCapture} /></Guarded></TabPanel>
            <TabPanel id="player" className="min-h-0 flex-1"><Guarded><Player samples={samples} rows={rows} session={session} /></Guarded></TabPanel>
            <TabPanel id="failures" className="min-h-0 flex-1"><Guarded><Failures session={session} rows={rows} samples={samples} pageOpened={session.input.kind === InputKind.Page} onOpenRequest={openRequest} onOpen={setSection} /></Guarded></TabPanel>
          </Tabs>
        </>
      ) : <Waiting session={session} />}
    </div>
  );
}

/** One broken view shows its error and a retry instead of blanking the whole app. */
function Guarded({ children }: { children: ReactNode }) {
  return (
    <ErrorBoundary fallbackRender={({ error, resetErrorBoundary }) => (
      <div role="alert" className="m-auto max-w-md px-6 py-6">
        <h1 className="text-base font-semibold">This view could not be shown</h1>
        <p className="mt-1 font-mono text-[12px] text-error select-text">{error instanceof Error ? error.message : String(error)}</p>
        <Button onPress={resetErrorBoundary} className={`${BUTTON} mt-3`}>Try again</Button>
      </div>
    )}>{children}</ErrorBoundary>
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
