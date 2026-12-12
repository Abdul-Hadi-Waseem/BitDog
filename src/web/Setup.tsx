import { useEffect, useState } from 'react';
import { Button } from 'react-aria-components';
import { Api } from '../shared/constants.ts';
import { SetupAction, SetupItem, type SetupState } from '../shared/setup.ts';

const NAME: Readonly<Record<SetupItem, [string, string]>> = {
  [SetupItem.Browser]: ['Browser', 'Opening player pages'],
  [SetupItem.Tshark]: ['Wireshark’s tshark', 'Round-trip time and retransmits in the Servers tab'],
  [SetupItem.Permission]: ['Packet capture permission', 'Round-trip time and retransmits in the Servers tab'],
  [SetupItem.Ffmpeg]: ['FFmpeg', 'Black, frozen and silent checks, blur and blocking per segment'],
  [SetupItem.QualityModel]: ['Quality model', 'A learned quality score per segment, compared across rungs (Google UVQ 1.5)'],
};
const LABEL: Readonly<Record<SetupAction, string>> = {
  [SetupAction.OpenChromePage]: 'Get Google Chrome', [SetupAction.DownloadTestBrowser]: 'Download a test browser (about 150 MB, no DRM)',
  [SetupAction.InstallTshark]: 'Install with Homebrew', [SetupAction.GrantPermission]: 'Allow packet capture…', [SetupAction.OpenWiresharkPage]: 'Get Wireshark',
  [SetupAction.InstallFfmpeg]: 'Install with Homebrew',
  [SetupAction.DownloadQualityModel]: 'Download (32 MB)',
};
const AFTER: Partial<Record<SetupAction, string>> = {
  [SetupAction.GrantPermission]: 'Finish the installer macOS opens. Then log out and back in, so the permission applies.',
};
const BUTTON = 'rounded border border-line bg-app px-3 py-1 hover:bg-bar pressed:bg-select disabled:opacity-40';

/** What BitDog needs from this Mac, kept current: checked every few seconds, and every second while installing. */
export function useSetup(): [SetupState | null, (action: SetupAction) => void] {
  const [state, setState] = useState<SetupState | null>(null);
  useEffect(() => {
    const load = () => void fetch(Api.setup).then(async (r) => r.ok && setState((await r.json()) as SetupState)).catch(() => {});
    load();
    const timer = setInterval(load, state?.busy ? 1000 : 5000);
    return () => clearInterval(timer);
  }, [state?.busy]);
  const start = (action: SetupAction) => void fetch(`${Api.setup}/${action}`, { method: 'POST' }).then(() => fetch(Api.setup)).then(async (r) => setState((await r.json()) as SetupState));
  return [state, start];
}

/** The checklist, with a button for each piece that is missing. Nothing is installed without one. */
export function SetupList({ state, start }: { state: SetupState | null; start: (action: SetupAction) => void }) {
  return (
    <>
          <ul className="flex flex-col gap-3">
            {state?.items.map((item) => (
              <li key={item.id} className="grid grid-cols-[1.25rem_1fr] gap-x-2">
                <span className={item.ready ? 'text-accent' : 'text-warn'}>{item.ready ? '✓' : '!'}</span>
                <div>
                  <p className="font-semibold">{NAME[item.id][0]} <span className="font-normal text-muted">for {NAME[item.id][1].toLowerCase()}</span></p>
                  <p className="text-muted">{item.detail}</p>
                  <div className="mt-1 flex flex-wrap gap-2">
                    {item.actions?.map((action) => <Button key={action} isDisabled={Boolean(state.busy)} onPress={() => start(action)} className={BUTTON}>{LABEL[action]}</Button>)}
                  </div>
                </div>
              </li>
            ))}
          </ul>
          {state?.busy && <p className="mt-3 text-accent">{LABEL[state.busy.action]}: {state.busy.progress}</p>}
          {state?.busy && AFTER[state.busy.action] && <p className="mt-1 text-muted">{AFTER[state.busy.action]}</p>}
          {state?.error && <p role="alert" className="mt-3 text-error">That did not finish: {state.error}</p>}
          <p className="mt-3 text-muted">Only the browser is required. Each download or install starts only when you press its button.</p>
    </>
  );
}
