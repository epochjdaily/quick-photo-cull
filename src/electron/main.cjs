const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { lstat, realpath } = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, ipcMain, Menu, MessageChannelMain, nativeImage, net, protocol, shell } = require('electron');
const { PhotoService } = require('../main/photo-service.cjs');
const { StagingStore } = require('../main/staging-store.cjs');
const { createImageCache, createPreviewCancellation } = require('../main/image-cache.cjs');
const { extractRawPreview, isRawFile } = require('../main/raw-preview.cjs');
const { readPhotoMetadata } = require('../main/photo-metadata.cjs');
const { pathKey } = require('../main/group-copy.cjs');
const { canonicalDirectory } = require('../main/source-history.cjs');
const { mergeWatchChanges, watchPhotoFolder } = require('../main/folder-watch.cjs');
const { runOriginalExport } = require('../main/original-export.cjs');

const previewScheme = 'photo-preview';
protocol.registerSchemesAsPrivileged([{ scheme: previewScheme, privileges: {
  standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true,
} }]);

let mainWindow;
let quitting = false;
let runtime;
let exitApproved = false;
let exitRequest;
const closedWithPermission = new WeakSet();
const pendingWrites = new Set();
const writeActions = new Set([
  'save-shortcuts', 'save-groups', 'toggle-favorite', 'copy-to-group', 'delete-photo',
  'restore-recent', 'clear-recent', 'list-recent', 'list-favorites', 'commit-batch', 'record-draft', 'undo',
  'save-preferences', 'stage-change', 'clear-staging', 'undo-staging', 'commit-staging', 'export-xmp',
  'remove-recent-folder', 'remember-position', 'refresh-folder', 'set-view', 'rate-photos', 'undo-rating', 'export-originals',
]);
const parallelFolderActions = new Set(['remove-recent-folder', 'remember-position', 'save-shortcuts', 'refresh-folder']);

function registerPreviewHandler(service, cache) {
  const origins = { 'Access-Control-Allow-Origin': '*' };
  const cancellation = createPreviewCancellation();
  ipcMain.on('photos:cancel-preview', (event, token) => {
    if (event.sender === mainWindow?.webContents && event.senderFrame === event.sender.mainFrame) cancellation.cancel(token);
  });
  protocol.handle(previewScheme, async (request) => {
    let scope;
    try {
      const url = new URL(request.url);
      const [, id, format] = /^\/([\w-]+)(?:~(raw|jpg))?$/.exec(url.pathname) ?? [];
      if (request.method !== 'GET' || !id || !['image', 'thumbnail', 'preview'].includes(url.hostname)) {
        return new Response(null, { status: 404, headers: origins });
      }
      scope = cancellation.begin(url.searchParams.get('r'), request.signal);
      const signal = scope.signal;
      signal?.throwIfAborted();
      const filePath = await service.getPreviewPath(id, format);
      signal?.throwIfAborted();
      if (url.hostname !== 'image' || isRawFile(filePath)) {
        const data = url.hostname === 'image'
          ? await extractRawPreview(filePath, { signal })
          : await cache.render(filePath, {
            kind: url.hostname, width: Number(url.searchParams.get('w')), signal,
            priority: url.searchParams.get('priority') === 'high' ? 'high' : 'normal',
          });
        if (data) return new Response(data, { headers: {
          ...origins, 'Content-Type': 'image/jpeg', 'Cache-Control': url.hostname === 'image' ? 'private, max-age=60' : 'no-cache',
        } });
        if (isRawFile(filePath) || url.hostname === 'preview') {
          return new Response(null, { status: 404, headers: origins });
        }
      }
      const original = await net.fetch(pathToFileURL(filePath).href, { signal });
      const headers = new Headers(original.headers);
      headers.set('Access-Control-Allow-Origin', '*');
      headers.set('Cache-Control', 'private, max-age=60');
      return new Response(original.body, { status: original.status, headers });
    } catch {
      return new Response(null, { status: scope?.signal?.aborted || request.signal?.aborted ? 499 : 404, headers: origins });
    } finally {
      scope?.close();
    }
  });
}

async function chooseDirectory(window, title) {
  const { canceled, filePaths } = await dialog.showOpenDialog(window, { title, properties: ['openDirectory'] });
  return canceled ? null : filePaths[0] ?? null;
}

function registerHandlers(service, staging, cache) {
  const openedFolders = new Set();
  let activeFolder;
  let opening = false;
  let refreshing = false;
  let stopWatching;
  let watchedKey;
  let watchedFolder;
  let watchedChanges;
  let watchGeneration = 0;
  let watchFailed = false;
  let exportPreview;
  let exportJob;

  function photoWithMedia(photo) {
    return { ...photo, thumbnailUrl: photo.thumbnailUrl ?? `${previewScheme}://thumbnail/${photo.id}` };
  }

  function progress(window, channel) {
    return (value) => {
      if (window && !window.isDestroyed()) window.webContents.send(channel, value);
    };
  }

  async function commitStage(window) {
    const result = await staging.commit(activeFolder, progress(window, 'photos:stage-progress'));
    const { photos, ...details } = await service.setView({});
    return { ...result, ...details, photos: photos.map(photoWithMedia) };
  }

  async function confirmLeave(window, leavingApp = false) {
    const snapshot = await staging.snapshot(activeFolder);
    if (!snapshot.items.length) return true;
    const options = {
      type: 'warning', title: '还有待提交的标记', message: `${snapshot.items.length} 张照片有待提交操作。`,
      detail: '现在执行、保留供下次处理，或丢弃这些标记。',
      buttons: ['立即提交', leavingApp ? '保留暂存并退出' : '保留暂存并继续', '丢弃暂存', '取消'],
      defaultId: 1, cancelId: 3, noLink: true,
    };
    const { response } = await (window && !window.isDestroyed()
      ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
    if (response === 3) return false;
    if (response === 0) {
      const result = await commitStage(window);
      progress(window, 'photos:stage-settled')({ ...result, folder: activeFolder });
      if (result.failed.length || result.warnings.length) {
        dialog.showErrorBox('仍有照片需要处理', [...result.failed.map(({ name, error }) => `${name} · ${error}`), ...result.warnings].slice(0, 8).join('\n'));
        return false;
      }
    } else if (response === 1) await staging.keep(activeFolder);
    else if (response === 2) {
      const stage = await staging.discard(activeFolder);
      progress(window, 'photos:stage-settled')({ folder: activeFolder, stage });
    }
    return true;
  }

  function updateWatch(window, retry = false) {
    const options = activeFolder && service.getWatchOptions();
    const key = options && JSON.stringify([activeFolder, options.includeSubdirectories, options.maxDepth, options.pairRawWithJpg, options.exclude]);
    if (key === watchedKey && !(retry && watchFailed)) return;
    const generation = ++watchGeneration;
    stopWatching?.();
    if (watchedFolder !== activeFolder) watchedChanges = undefined;
    else if (watchedChanges !== undefined) watchedChanges = null;
    watchedKey = key;
    watchedFolder = activeFolder;
    watchFailed = false;
    stopWatching = options && watchPhotoFolder(activeFolder, options, (event) => {
      if (!quitting && watchGeneration === generation && event.path === activeFolder) {
        watchedChanges = mergeWatchChanges(watchedChanges, event.changes);
        if (event.warning) watchFailed = true;
        progress(window, 'photos:directory-changed')({ path: event.path, warning: event.warning,
          refresh: event.changes !== undefined });
      }
    });
  }

  async function folderSnapshot(snapshot, selectedPath) {
    return { ...snapshot, photos: snapshot.photos.map(photoWithMedia), selectedPath,
      staging: await staging.snapshot(snapshot.path, true) };
  }

  async function openFolder(window, directory, selectedPath, { known = false } = {}) {
    if (opening || refreshing) throw new Error('正在打开或刷新文件夹，请稍候。');
    opening = true;
    let loading;
    try {
      const selected = await canonicalDirectory(directory);
      if (!selected || (known && pathKey(selected) !== pathKey(directory))) throw new Error('原文件夹已不可用，请重新选择。');
      if (activeFolder && selected !== activeFolder && !await confirmLeave(window)) return null;
      loading = service.openFolder(selected, { known: true, selectedPath });
      // Opening may migrate bookmarks or complete a journaled file move.
      pendingWrites.add(loading);
      const opened = await loading;
      if (activeFolder !== opened.path) exportPreview = undefined;
      activeFolder = opened.path;
      openedFolders.add(opened.path);
      updateWatch(window, true);
      return await folderSnapshot(opened, selectedPath);
    } finally {
      opening = false;
      if (loading) pendingWrites.delete(loading);
    }
  }

  async function openRecentFolder(window, directory) {
    if (!await service.recentFolderStatus(directory)) return { missing: true, path: directory };
    try {
      return await openFolder(window, directory, undefined, { known: true });
    } catch (error) {
      if (!await service.recentFolderStatus(directory)) return { missing: true, path: directory };
      throw error;
    }
  }

  async function refreshFolder(window, request) {
    if (!activeFolder || opening || refreshing) return null;
    const changes = watchedChanges;
    const automatic = request?.watched === true;
    if (automatic && changes === undefined) return null;
    watchedChanges = undefined;
    refreshing = true;
    try {
      const snapshot = await service.refreshFolder(automatic ? changes : undefined);
      updateWatch(window, !automatic);
      if (snapshot.patches) return { ...snapshot, staging: await staging.snapshot(snapshot.path, true) };
      return await folderSnapshot(snapshot);
    } catch (error) {
      if (changes !== undefined) watchedChanges = null;
      throw error;
    } finally {
      refreshing = false;
    }
  }

  async function revealPhoto(id) {
    shell.showItemInFolder(await service.getExternalPhotoPath(id));
    return true;
  }

  async function openPhotoExternally(id) {
    const error = await shell.openPath(await service.getExternalPhotoPath(id));
    if (error) throw new Error(error);
    return true;
  }

  async function showPhotoContextMenu(window, id) {
    await service.getExternalPhotoPath(id);
    return new Promise((resolve, reject) => {
      let selected = false;
      function action(perform) {
        return () => {
          selected = true;
          void perform(id).then(resolve, reject);
        };
      }
      const menu = Menu.buildFromTemplate([
        { label: process.platform === 'darwin' ? '在访达中显示' : '在资源管理器中显示', click: action(revealPhoto) },
        { label: '用外部应用打开', click: action(openPhotoExternally) },
      ]);
      menu.popup({ window, callback: () => { setImmediate(() => { if (!selected) resolve(false); }); } });
    });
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

  async function previewOriginalExport(request) {
    const { plan, preview } = await service.prepareOriginalExport(request);
    if (activeFolder !== plan.sourceFolder) throw new Error('文件夹已切换，请重新预览导出。');
    const token = randomUUID();
    exportPreview = { token, plan };
    return { ...preview, token };
  }

  async function exportOriginals(window, request) {
    if (exportJob) throw new Error('正在导出原图。');
    const preview = exportPreview;
    if (!preview || request?.token !== preview.token || preview.plan.sourceFolder !== activeFolder) {
      throw new Error('请重新预览要导出的照片。');
    }
    const controller = new AbortController();
    exportJob = controller;
    try {
      const directory = await chooseDirectory(window, '选择原图导出文件夹');
      if (!directory || controller.signal.aborted) return { canceled: true };
      if (exportPreview !== preview || activeFolder !== preview.plan.sourceFolder) throw new Error('文件夹已切换，请重新预览导出。');
      return await runOriginalExport(preview.plan, directory, { signal: controller.signal,
        onProgress: progress(window, 'photos:original-export-progress') });
    } finally {
      exportJob = undefined;
    }
  }

  const handlers = {
    'get-shortcuts': () => service.getShortcuts(),
    'save-shortcuts': (_window, shortcuts) => service.saveShortcuts(shortcuts),
    'choose-folder': async (window) => {
      const directory = await chooseDirectory(window, '打开源照片文件夹');
      return directory ? openFolder(window, directory) : null;
    },
    'list-recent-folders': () => service.listRecentFolders(),
    'open-recent-folder': (window, directory) => openRecentFolder(window, directory),
    'remove-recent-folder': (_window, directory) => service.removeRecentFolder(directory),
    'remember-position': (_window, position) => service.rememberPosition(position),
    'refresh-folder': (window, request) => refreshFolder(window, request),
    'open-dropped': async (window, dropped) => {
      if (typeof dropped !== 'string' || !path.isAbsolute(dropped)) throw new Error('请从文件管理器拖入照片或文件夹。');
      const known = await realpath(dropped);
      const item = await lstat(known);
      if (item.isDirectory()) return openFolder(window, known);
      if (item.isFile() && (isRawFile(known) || /\.(jpe?g|png|webp|bmp)$/i.test(known))) {
        return openFolder(window, path.dirname(known), known);
      }
      throw new Error('请选择受支持的照片或文件夹。');
    },
    'reopen-folder': (window, directory) => {
      if (!openedFolders.has(directory)) throw new Error('请通过打开文件夹选择这个目录。');
      return openFolder(window, directory, undefined, { known: true });
    },
    'open-group': async (window, shortcut) => openFolder(window, await service.getGroupPath(shortcut)),
    'choose-output-folder': (window) => chooseDirectory(window, '选择输出根目录'),
    'save-groups': async (window, groups) => {
      const saved = await service.saveGroups(groups);
      updateWatch(window);
      return saved;
    },
    'toggle-favorite': (_window, id) => service.toggleFavorite(id),
    'copy-to-group': (_window, selection) => service.copyToGroup(selection),
    'delete-photo': (_window, id) => service.deletePhoto(id),
    'list-recent': () => service.listRecent(),
    'list-favorites': (_window, options) => service.listFavorites(options),
    'restore-recent': async (_window, selection) => {
      const result = await service.restoreRecent(selection);
      return { ...result, restored: result.restored.map((entry) => ({ ...entry, photo: photoWithMedia(entry.photo) })) };
    },
    'clear-recent': () => service.clearRecent(),
    'open-managed-directory': (_window, kind) => openManagedDirectory(kind),
    'commit-batch': (window, selection) => service.commitBatch(selection, progress(window, 'photos:batch-progress')),
    'record-draft': (_window, context) => service.recordDraft(context),
    'get-undo': () => service.getUndo(),
    'undo': async () => {
      const result = await service.undo();
      return { ...result, restored: result.restored.map(photoWithMedia) };
    },
    'get-metadata': async (_window, id) => readPhotoMetadata(await service.getViewedPreviewPath(id)),
    'get-editor-source': (_window, request) => service.getEditorSource(request),
    'reveal-photo': (_window, id) => revealPhoto(id),
    'open-photo-externally': (_window, id) => openPhotoExternally(id),
    'show-photo-context-menu': (window, id) => showPhotoContextMenu(window, id),
    'get-preferences': () => service.getPreferences(),
    'save-preferences': async (window, patch) => {
      if (patch?.commitMode === 'immediate' && (await service.getPreferences()).commitMode === 'staged' && !await confirmLeave(window)) {
        return service.getPreferences();
      }
      const preferences = await service.savePreferences(patch);
      cache.setDiskThumbnailsEnabled(preferences.diskThumbnailCache);
      updateWatch(window);
      return preferences;
    },
    'set-view': async (window, request) => {
      const requestId = request?.sortRequestId;
      const sendProgress = progress(window, 'photos:capture-sort-progress');
      const onCaptureProgress = Number.isSafeInteger(requestId) ? (value) => sendProgress({ requestId, ...value }) : undefined;
      const result = await service.setView(request, { onCaptureProgress });
      return { ...result, photos: result.photos.map(photoWithMedia) };
    },
    'rate-photos': (_window, request) => service.ratePhotos(request),
    'undo-rating': (_window, request) => service.undoRating(request),
    'get-staging': () => staging.snapshot(activeFolder),
    'restore-staging': () => staging.recover(activeFolder),
    'clear-staging': () => staging.discard(activeFolder),
    'undo-staging': () => staging.undo(activeFolder),
    'stage-change': async (_window, intent) => {
      if ((await service.getPreferences()).commitMode !== 'staged') throw new Error('请先开启暂存模式。');
      return staging.mark(activeFolder, intent);
    },
    'commit-staging': (window) => commitStage(window),
    'export-xmp': async () => {
      const current = await staging.snapshot(activeFolder);
      return service.exportXmp(current.items);
    },
    'preview-original-export': (_window, request) => previewOriginalExport(request),
    'export-originals': (window, request) => exportOriginals(window, request),
    'cancel-original-export': () => {
      exportJob?.abort();
      return Boolean(exportJob);
    },
  };

  for (const [action, handler] of Object.entries(handlers)) {
    ipcMain.handle(`photos:${action}`, async (event, input) => {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (quitting || !window || window !== mainWindow || event.senderFrame !== event.sender.mainFrame) {
        return { error: '当前窗口无法执行照片操作。' };
      }
      const isWrite = writeActions.has(action);
      if ((opening || refreshing) && isWrite && !parallelFolderActions.has(action)) {
        if (action === 'rate-photos' || action === 'undo-rating') {
          return { value: { folderBusy: opening ? '正在打开文件夹，请稍候再试。' : '正在刷新文件夹，请稍候再试。' } };
        }
        return { error: '正在打开或刷新文件夹，请稍候。' };
      }
      const operation = Promise.resolve().then(() => handler(window, input));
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
  return { confirmLeave, async flushPendingData(window) {
    const position = await closingPosition(window);
    if (position) await service.rememberPosition(position);
    await Promise.all([service.flushPositions(), service.flushRatings()]);
  }, closeFolder: () => {
    stopWatching?.();
    stopWatching = undefined;
    watchedKey = undefined;
    watchedFolder = undefined;
    watchedChanges = undefined;
    watchGeneration++;
    watchFailed = false;
    activeFolder = undefined;
    exportPreview = undefined;
    openedFolders.clear();
    service.closeFolder();
  } };
}

function developmentUrl() {
  if (app.isPackaged || !process.env.VITE_DEV_SERVER_URL) return null;
  try {
    const target = new URL(process.env.VITE_DEV_SERVER_URL);
    if (target.protocol === 'http:' && target.hostname === '127.0.0.1' && target.port === '5173' &&
      !target.username && !target.password && target.pathname === '/' && !target.search && !target.hash) return target.href;
  } catch {
    // Invalid development URLs fall back to the local build.
  }
  return null;
}

function closingPosition(window) {
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return Promise.resolve();
  const { port1, port2 } = new MessageChannelMain();
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(), 300);
    function finish(position) {
      clearTimeout(timer);
      port1.close();
      resolve(position);
    }
    port1.once('message', ({ data }) => finish(data));
    port1.start();
    try { window.webContents.postMessage('photos:closing-position', null, [port2]); }
    catch { port2.close(); finish(); }
  });
}

function requestExit(window, quitApplication) {
  if (exitRequest) return;
  quitting = true;
  exitRequest = (async () => {
    await Promise.allSettled([...pendingWrites]);
    if (runtime && !await runtime.confirmLeave(window, true)) return;
    await runtime?.flushPendingData(window);
    if (quitApplication) {
      exitApproved = true;
      app.quit();
    } else if (window && !window.isDestroyed()) {
      closedWithPermission.add(window);
      window.close();
    }
  })().catch((error) => {
    dialog.showErrorBox('保存未完成', error.message);
  }).finally(() => {
    exitRequest = undefined;
    if (!exitApproved) quitting = false;
  });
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
  const devUrl = developmentUrl();
  window.webContents.on('will-navigate', (event, url) => {
    const destination = typeof url === 'string' ? url : event.url ?? url?.url;
    if (!devUrl || destination !== devUrl) event.preventDefault();
  });
  window.once('ready-to-show', () => window.show());
  window.on('close', (event) => {
    if (exitApproved || closedWithPermission.has(window)) return;
    event.preventDefault();
    requestExit(window, process.platform !== 'darwin');
  });
  window.on('closed', () => {
    if (mainWindow !== window) return;
    mainWindow = undefined;
    runtime?.closeFolder();
  });
  const loaded = devUrl ? window.loadURL(devUrl) : window.loadFile(path.join(app.getAppPath(), 'dist', 'renderer', 'index.html'));
  void loaded.catch((error) => {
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

  void app.whenReady().then(async () => {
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
    const dataDir = app.getPath('userData');
    const service = new PhotoService({ dataDir, trashItem: (filePath) => shell.trashItem(filePath),
      onRatingSaveError: (error) => dialog.showErrorBox('星级保存未完成', error.message) });
    let sharp;
    try {
      sharp = require('sharp');
    } catch {
      // Some distributions can still use the native OS thumbnail engine.
      sharp = null;
    }
    const preferences = await service.getPreferences().catch(() => ({}));
    const cache = createImageCache({ sharp, nativeImage, diskCacheDirectory: path.join(dataDir, 'thumb-cache'),
      diskThumbnailsEnabled: preferences.diskThumbnailCache });
    const staging = new StagingStore(dataDir, service);
    registerPreviewHandler(service, cache);
    runtime = registerHandlers(service, staging, cache);
    createWindow();
    app.on('activate', () => { if (!mainWindow) createWindow(); });
  });

  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', (event) => {
    if (exitApproved || (!runtime && !pendingWrites.size)) return;
    event.preventDefault();
    requestExit(mainWindow, true);
  });
}
