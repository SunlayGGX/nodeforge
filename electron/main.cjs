// Desktop shell: serves the built web app (dist/) from a private app:// origin so ES modules, workers and localStorage work.
const { app, BrowserWindow, Menu, net, protocol, session, shell } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
const root = path.join(__dirname, '..', 'dist');

if (!app.requestSingleInstanceLock()) app.quit();

app.whenReady().then(() => {
  // the app saves files as downloads: show a normal Save dialog in Documents (its title would otherwise be the blob: URL)
  session.defaultSession.on('will-download', (_e, item) => {
    item.setSaveDialogOptions({ title: 'Save', defaultPath: path.join(app.getPath('documents'), item.getFilename()) });
  });
  protocol.handle('app', (req) => {
    const rel = decodeURIComponent(new URL(req.url).pathname);
    const file = path.normalize(path.join(root, rel === '/' ? 'index.html' : rel));
    if (!file.startsWith(root + path.sep)) return new Response('Not found', { status: 404 }); // never serve outside dist/
    return net.fetch(pathToFileURL(file).toString());
  });
  Menu.setApplicationMenu(null); // the app draws its own menu bar
  const win = new BrowserWindow({
    width: 1600, height: 960, minWidth: 900, minHeight: 600, backgroundColor: '#393939', title: 'Nodeforge',
    icon: path.join(__dirname, 'icon.ico'), show: false,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.once('ready-to-show', () => win.show());
  // links open in the user's browser; the window itself never leaves the app
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('app://')) e.preventDefault(); });
  win.loadURL('app://nodeforge/index.html');
  app.on('second-instance', () => { if (win.isMinimized()) win.restore(); win.focus(); });
});

app.on('window-all-closed', () => app.quit());
