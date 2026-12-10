import { app, BrowserWindow, dialog } from 'electron';
import { DATA_DIR } from '../server/config.ts';
import { startServer, type RunningServer } from '../server/server.ts';

const WINDOW = { width: 1360, height: 880, minWidth: 960, minHeight: 600, backgroundColor: '#100e24', titleBarStyle: 'hiddenInset' } as const;

let server: RunningServer | undefined;

function openWindow(url: string): void {
  const window = new BrowserWindow(WINDOW);
  // The window only ever shows the dashboard; the analysed page opens in Chrome.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  void window.loadURL(url);
}

async function start(): Promise<void> {
  await app.whenReady();
  server = await startServer({ dataDir: DATA_DIR });
  openWindow(server.url);
  app.on('second-instance', () => BrowserWindow.getAllWindows()[0]?.focus());
}

// Close Chrome and save the session before the app goes away.
app.on('before-quit', (event) => {
  if (!server) return;
  event.preventDefault();
  const closing = server;
  server = undefined;
  void closing.close().finally(() => app.quit());
});
app.on('window-all-closed', () => app.quit());

if (app.requestSingleInstanceLock()) {
  start().catch((err: Error) => {
    dialog.showErrorBox('BitDog could not start', err.message);
    app.quit();
  });
} else {
  app.quit();
}
