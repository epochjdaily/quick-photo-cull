const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, protocol, shell } = require('electron');
const { PhotoService } = require('../main/photo-service.cjs');

const previewScheme = 'photo-preview';
protocol.registerSchemesAsPrivileged([{ scheme: previewScheme, privileges: { standard: true, secure: true, stream: true } }]);

let mainWindow;
let quitting = false;
const thumbnails = new Map();
const pendingWrites = new Set();
const writeActions = new Set(['save-shortcuts', 'save-groups', 'toggle-favorite', 'copy-to-group', 'delete-photo']);

function thumbnailFor(id, filePath) {
  const saved = thumbnails.get(id);
  if (saved) {
    thumbnails.delete(id);
    thumbnails.set(id, saved);
    return saved;
  }

  const pending = nativeImage.createThumbnailFromPath(filePath, { width: 384, height: 384 })
    .then((image) => image.isEmpty() ? null : image.toJPEG(85))
    .catch(() => null);
  thumbnails.set(id, pending);
  if (thumbnails.size > 48) thumbnails.delete(thumbnails.keys().next().value);
  return pending;
}

function registerPreviewHandler(service) {
  protocol.handle(previewScheme, async (request) => {
    try {
      const url = new URL(request.url);
      const id = /^\/([\w-]+)$/.exec(url.pathname)?.[1];
      if (request.method !== 'GET' || !id || !['image', 'thumbnail'].includes(url.hostname)) {
        return new Response(null, { status: 404 });
      }
      const filePath = await service.getPreviewPath(id);
      if (url.hostname === 'thumbnail') {
        const thumbnail = await thumbnailFor(id, filePath);
        if (thumbnail) return new Response(thumbnail, { headers: { 'Content-Type': 'image/jpeg' } });
      }
      return await net.fetch(pathToFileURL(filePath).href);
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}

async function chooseDirectory(window, title) {
  const { canceled, filePaths } = await dialog.showOpenDialog(window, { title, properties: ['openDirectory'] });
  return canceled ? null : filePaths[0] ?? null;
}

function registerHandlers(service) {
  const handlers = {
    'get-shortcuts': () => service.getShortcuts(),
    'save-shortcuts': (_window, shortcuts) => service.saveShortcuts(shortcuts),
    'choose-folder': async (window) => {
      const directory = await chooseDirectory(window, '打开源照片文件夹');
      if (!directory) return null;
      const opened = await service.openFolder(directory);
      thumbnails.clear();
      const photos = opened.photos.map((photo) => ({
        ...photo,
        thumbnailUrl: `${previewScheme}://thumbnail/${photo.id}`,
      }));
      return { ...opened, photos };
    },
    'choose-output-folder': (window) => chooseDirectory(window, '选择输出根目录'),
    'save-groups': (_window, groups) => service.saveGroups(groups),
    'toggle-favorite': (_window, id) => service.toggleFavorite(id),
    'copy-to-group': (_window, selection) => service.copyToGroup(selection),
    'delete-photo': async (_window, id) => {
      const result = await service.deletePhoto(id);
      thumbnails.delete(id);
      return result;
    },
  };

  for (const [action, handler] of Object.entries(handlers)) {
    ipcMain.handle(`photos:${action}`, async (event, input) => {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (quitting || !window || window !== mainWindow || event.senderFrame !== event.sender.mainFrame) {
        return { error: '当前窗口无法执行照片操作。' };
      }
      const operation = Promise.resolve().then(() => handler(window, input));
      const isWrite = writeActions.has(action);
      if (isWrite) pendingWrites.add(operation);
      try {
        return { value: await operation };
      } catch (error) {
        return { error: error instanceof Error ? error.message : '操作失败。' };
      } finally {
        if (isWrite) pendingWrites.delete(operation);
      }
    });
  }
}

function createWindow() {
  const window = new BrowserWindow({
    width: 1480,
    height: 960,
    minWidth: 760,
    minHeight: 520,
    title: '快速选图',
    backgroundColor: '#15171a',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow = window;
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.once('ready-to-show', () => window.show());
  window.on('closed', () => { mainWindow = undefined; });
  void window.loadFile(path.join(app.getAppPath(), 'dist', 'renderer', 'index.html')).catch((error) => {
    if (!window.isDestroyed()) {
      dialog.showErrorBox('快速选图启动失败', error.message);
      app.quit();
    }
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.focus();
  });

  void app.whenReady().then(() => {
    if (process.platform === 'win32') app.setAppUserModelId('app.quickphotocull.desktop');
    if (process.platform === 'darwin') {
      Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }]));
    } else {
      Menu.setApplicationMenu(null);
    }
    const service = new PhotoService({ dataDir: app.getPath('userData'), trashItem: (filePath) => shell.trashItem(filePath) });
    registerPreviewHandler(service);
    registerHandlers(service);
    createWindow();
    app.on('activate', () => { if (!mainWindow) createWindow(); });
  });

  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', (event) => {
    if (!pendingWrites.size) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void Promise.allSettled([...pendingWrites]).then(() => app.quit());
  });
}
