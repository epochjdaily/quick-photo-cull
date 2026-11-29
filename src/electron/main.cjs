const path = require('node:path');
const { lstat } = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, protocol, shell } = require('electron');
const { PhotoService } = require('../main/photo-service.cjs');

const previewScheme = 'photo-preview';
protocol.registerSchemesAsPrivileged([{ scheme: previewScheme, privileges: { standard: true, secure: true, stream: true } }]);

let mainWindow;
let quitting = false;
const thumbnails = new Map();
const pendingWrites = new Set();
const writeActions = new Set([
  'save-shortcuts', 'save-groups', 'toggle-favorite', 'copy-to-group', 'delete-photo',
  'restore-recent', 'clear-recent', 'list-recent', 'list-favorites', 'commit-batch', 'record-draft', 'undo',
]);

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
  const openedFolders = new Set();

  function photoWithMedia(photo) {
    return { ...photo, thumbnailUrl: `${previewScheme}://thumbnail/${photo.id}` };
  }

  async function openFolder(directory) {
    const loading = service.openFolder(directory);
    // Opening an older folder can copy favorites or finish a pending filesystem move.
    pendingWrites.add(loading);
    try {
      const opened = await loading;
      openedFolders.add(opened.path);
      thumbnails.clear();
      return { ...opened, photos: opened.photos.map(photoWithMedia) };
    } finally {
      pendingWrites.delete(loading);
    }
  }

  async function openManagedDirectory(kind) {
    let directory;
    if (kind === 'recent') directory = (await service.listRecent()).path;
    else if (kind === 'favorites') directory = (await service.listFavorites()).path;
    else throw new Error('无法识别这个管理文件夹。');

    const directoryInfo = directory && await lstat(directory).catch(() => null);
    if (!directoryInfo?.isDirectory() || directoryInfo.isSymbolicLink()) {
      throw new Error('此管理文件夹还没有创建，或已被移动。');
    }
    const error = await shell.openPath(directory);
    if (error) throw new Error(error);
    return true;
  }

  const handlers = {
    'get-shortcuts': () => service.getShortcuts(),
    'save-shortcuts': (_window, shortcuts) => service.saveShortcuts(shortcuts),
    'choose-folder': async (window) => {
      const directory = await chooseDirectory(window, '打开源照片文件夹');
      return directory ? openFolder(directory) : null;
    },
    'reopen-folder': (_window, directory) => {
      if (!openedFolders.has(directory)) throw new Error('请通过打开文件夹选择这个目录。');
      return openFolder(directory);
    },
    'open-group': async (_window, shortcut) => openFolder(await service.getGroupPath(shortcut)),
    'choose-output-folder': (window) => chooseDirectory(window, '选择输出根目录'),
    'save-groups': (_window, groups) => service.saveGroups(groups),
    'toggle-favorite': (_window, id) => service.toggleFavorite(id),
    'copy-to-group': (_window, selection) => service.copyToGroup(selection),
    'delete-photo': async (_window, id) => {
      const result = await service.deletePhoto(id);
      thumbnails.delete(id);
      return result;
    },
    'list-recent': () => service.listRecent(),
    'list-favorites': (_window, options) => service.listFavorites(options),
    'restore-recent': async (_window, selection) => {
      const result = await service.restoreRecent(selection);
      return { ...result, restored: result.restored.map((entry) => ({ ...entry, photo: photoWithMedia(entry.photo) })) };
    },
    'clear-recent': () => service.clearRecent(),
    'open-managed-directory': (_window, kind) => openManagedDirectory(kind),
    'commit-batch': async (window, selection) => {
      const result = await service.commitBatch(selection, (progress) => {
        if (!window.isDestroyed()) window.webContents.send('photos:batch-progress', progress);
      });
      for (const id of result.moved) thumbnails.delete(id);
      return result;
    },
    'record-draft': (_window, context) => service.recordDraft(context),
    'get-undo': () => service.getUndo(),
    'undo': async () => {
      const result = await service.undo();
      for (const id of result.removed) thumbnails.delete(id);
      return { ...result, restored: result.restored.map(photoWithMedia) };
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
      // Leave Command+Z available to the workspace; focused inputs handle native editing.
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        { role: 'appMenu' },
        { label: '编辑', submenu: [{ role: 'redo' }, { type: 'separator' }, { role: 'cut' },
          { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
      ]));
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
