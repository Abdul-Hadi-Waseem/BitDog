import { app, BrowserWindow, dialog, Menu, Notification } from 'electron';
import { DATA_DIR } from '../server/config.ts';
import { MonitorEvent, monitorEvents } from '../server/monitor.ts';
import { startServer, type RunningServer } from '../server/server.ts';
import { keychainStore } from './keychain.ts';

const WINDOW = { width: 1360, height: 880, minWidth: 960, minHeight: 600, backgroundColor: '#0b0f12', titleBarStyle: 'hiddenInset' } as const;

let server: RunningServer | undefined;

function openWindow(url: string): void {
  const window = new BrowserWindow(WINDOW);
  // The window only ever shows the dashboard; the analysed page opens in Chrome.
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  void window.loadURL(url);
}

/**
 * Electron's standard menus, except View: its Actual Size takes ⌘0, which opens Failures. Copy and paste come from
 * the Edit menu, so it has to stay. Reload and the developer tools only in development.
 */
function setMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' }, { role: 'editMenu' },
    { label: 'View', submenu: [
      ...(app.isPackaged ? [] : [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }] as const),
      { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' },
    ] },
    { role: 'windowMenu' },
  ]));
}

async function start(): Promise<void> {
  await app.whenReady();
  setMenu();
  server = await startServer({ dataDir: DATA_DIR, keyStore: keychainStore(DATA_DIR) });
  // A monitored stream's alerts, as macOS notifications; silent, as a long run is often left unattended.
  monitorEvents.on(MonitorEvent.Opened, (alert) => {
    if (Notification.isSupported()) new Notification({ title: alert.title, body: alert.detail, silent: true }).show();
  });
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
