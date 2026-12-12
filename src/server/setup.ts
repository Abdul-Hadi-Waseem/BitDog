import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import { chromium } from 'playwright-core';
import { SetupAction, SetupItem, type SetupState } from '../shared/setup.ts';
import { packetCapture } from './packets.ts';
import { findFfmpeg } from './picture.ts';
import { downloadQualityModel, hasQualityModel } from './quality.ts';

const run = promisify(execFile);
const CHROME_APP = 'Google Chrome.app';
const CHROME_DOWNLOAD = 'https://www.google.com/chrome/';
const WIRESHARK_DOWNLOAD = 'https://www.wireshark.org/download.html';
const BREW_PATHS = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'] as const;
/** The Homebrew package that holds Wireshark's disk image, which holds the permission installer. */
const PERMISSION_CASK = 'wireshark-chmodbpf';
const PERMISSION_PKG = 'Install ChmodBPF.pkg';

/** What is running now, and its last line of progress. One at a time. */
let busy: { action: SetupAction; progress: string } | null = null;
let lastError: string | null = null;

/** The browser BitDog opens pages in: the user's Chrome, or the test browser it downloaded. Null when neither is there. */
export function browserToUse(): { channel: 'chrome' } | { executablePath: string } | null {
  if (hasChrome()) return { channel: 'chrome' };
  return existsSync(chromium.executablePath()) ? { executablePath: chromium.executablePath() } : null;
}

export function setupState(): SetupState {
  const capture = packetCapture();
  const brew = findBrew();
  return {
    busy, error: lastError,
    items: [
      hasChrome()
        ? { id: SetupItem.Browser, ready: true, detail: 'Google Chrome is installed.' }
        : existsSync(chromium.executablePath())
          ? { id: SetupItem.Browser, ready: true, detail: 'Using the test browser BitDog downloaded. Install Google Chrome to play DRM streams.', actions: [SetupAction.OpenChromePage] }
          : { id: SetupItem.Browser, ready: false, detail: 'BitDog opens player pages in Google Chrome, which is not installed.', actions: [SetupAction.OpenChromePage, SetupAction.DownloadTestBrowser] },
      capture.tshark
        ? { id: SetupItem.Tshark, ready: true, detail: 'Wireshark’s tshark is installed.' }
        : { id: SetupItem.Tshark, ready: false, detail: 'Packet capture uses Wireshark’s tshark, which is not installed.', actions: [brew ? SetupAction.InstallTshark : SetupAction.OpenWiresharkPage] },
      capture.available
        ? { id: SetupItem.Permission, ready: true, detail: 'Your account may capture packets.' }
        : { id: SetupItem.Permission, ready: false, detail: 'macOS does not let your account capture packets yet. Wireshark’s permission installer allows it; macOS asks for your password.', actions: capture.tshark ? [brew ? SetupAction.GrantPermission : SetupAction.OpenWiresharkPage] : [] },
      findFfmpeg()
        ? { id: SetupItem.Ffmpeg, ready: true, detail: 'FFmpeg is installed.' }
        : { id: SetupItem.Ffmpeg, ready: false, detail: 'Picture and sound checks decode segments with FFmpeg, which is not installed.', actions: brew ? [SetupAction.InstallFfmpeg] : [] },
      hasQualityModel()
        ? { id: SetupItem.QualityModel, ready: true, detail: 'The quality model is downloaded.' }
        : { id: SetupItem.QualityModel, ready: false, detail: 'A learned quality score per segment needs Google’s UVQ 1.5 model (Apache-2.0), downloaded once and checked against its SHA-256.', actions: [SetupAction.DownloadQualityModel] },
    ],
  };
}

/** Starts an action the user chose. Returns at once; `setupState` reports progress. */
export function startSetup(action: SetupAction): boolean {
  if (busy) return false;
  busy = { action, progress: 'Starting…' };
  lastError = null;
  perform(action).catch((err: Error) => { lastError = err.message.split('\n').at(-1) ?? err.message; }).finally(() => { busy = null; });
  return true;
}

async function perform(action: SetupAction): Promise<void> {
  switch (action) {
    case SetupAction.OpenChromePage: return void (await run('open', [CHROME_DOWNLOAD]));
    case SetupAction.OpenWiresharkPage: return void (await run('open', [WIRESHARK_DOWNLOAD]));
    case SetupAction.DownloadTestBrowser: {
      // Playwright's own installer, run with the Node inside BitDog. About 150 MB, into Playwright's cache.
      const cli = createRequire(import.meta.url).resolve('playwright-core/cli.js');
      return stream(process.execPath, [cli, 'install', 'chromium', '--no-shell'], { ELECTRON_RUN_AS_NODE: '1' });
    }
    case SetupAction.InstallTshark: return stream(brew(), ['install', 'wireshark']);
    case SetupAction.InstallFfmpeg: return stream(brew(), ['install', 'ffmpeg']);
    case SetupAction.DownloadQualityModel: return downloadQualityModel((text) => busy && (busy.progress = text));
    case SetupAction.GrantPermission: {
      // Homebrew downloads Wireshark's disk image without admin rights. The installer inside asks macOS for the password.
      await stream(brew(), ['fetch', '--cask', PERMISSION_CASK]);
      const { stdout } = await run(brew(), ['--cache', '--cask', PERMISSION_CASK]);
      const mount = mkdtempSync(join(tmpdir(), 'bitdog-wireshark-'));
      await run('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, stdout.trim()]);
      return void (await run('open', ['-W', join(mount, PERMISSION_PKG)]).finally(() => run('hdiutil', ['detach', mount]).catch(() => {})));
    }
  }
}

/** Runs a command and keeps its last line of output as the progress shown to the user. */
function stream(command: string, args: string[], env: Record<string, string> = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: { ...process.env, ...env, HOMEBREW_NO_AUTO_UPDATE: '1' } });
    const show = (chunk: Buffer) => {
      const line = chunk.toString().split(/[\r\n]/).map((l) => l.trim()).findLast(Boolean);
      if (line && busy) busy.progress = stripVTControlCharacters(line).slice(0, 200);
    };
    child.stdout.on('data', show);
    child.stderr.on('data', show);
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(busy?.progress ?? `exit code ${code}`))));
  });
}

function hasChrome(): boolean {
  return [join('/Applications', CHROME_APP), join(homedir(), 'Applications', CHROME_APP)].some(existsSync);
}

function findBrew(): string | undefined {
  return BREW_PATHS.find(existsSync);
}

function brew(): string {
  const path = findBrew();
  if (!path) throw new Error('Homebrew is not installed');
  return path;
}
