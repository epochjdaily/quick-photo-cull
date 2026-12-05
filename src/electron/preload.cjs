const { contextBridge, ipcRenderer, webUtils } = require('electron');

function invoke(action) {
  return async (input) => {
    const response = await ipcRenderer.invoke(`photos:${action}`, input);
    if (response.error) throw new Error(response.error);
    return response.value;
  };
}

function subscribe(channel, callback) {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(`photos:${channel}`, listener);
  return () => ipcRenderer.removeListener(`photos:${channel}`, listener);
}

const sendPosition = invoke('remember-position');
let latestPosition;
let queuedPosition;
let positionTimer;
let positionWrite = Promise.resolve();

function flushPosition() {
  clearTimeout(positionTimer);
  const position = queuedPosition;
  if (!position) return positionWrite;
  queuedPosition = undefined;
  const submitted = positionWrite.then(() => sendPosition(position.input));
  positionWrite = submitted.catch(() => {});
  void submitted.then((value) => {
    if (latestPosition === position) latestPosition = undefined;
    position.resolve(value);
  }, position.reject);
  return submitted;
}

function rememberPosition(input) {
  clearTimeout(positionTimer);
  queuedPosition?.resolve(undefined);
  return new Promise((resolve, reject) => {
    queuedPosition = { input, resolve, reject };
    latestPosition = queuedPosition;
    positionTimer = setTimeout(() => { void flushPosition().catch(() => {}); }, 300);
  });
}

function changePositionScope(action) {
  const change = invoke(action);
  return async (input) => {
    await flushPosition().catch(() => {});
    return change(input);
  };
}

// The main process already drains accepted writes and owns the final disk flush.
ipcRenderer.on('photos:closing-position', (event) => {
  const [port] = event.ports;
  if (!port) return;
  clearTimeout(positionTimer);
  queuedPosition?.resolve(undefined);
  queuedPosition = undefined;
  port.postMessage(latestPosition?.input ?? null);
  port.close();
});

const api = Object.freeze({
  getShortcuts: invoke('get-shortcuts'),
  saveShortcuts: invoke('save-shortcuts'),
  chooseFolder: changePositionScope('choose-folder'),
  listRecentFolders: invoke('list-recent-folders'),
  openRecentFolder: changePositionScope('open-recent-folder'),
  removeRecentFolder: invoke('remove-recent-folder'),
  rememberPosition,
  refreshFolder: invoke('refresh-folder'),
  onDirectoryChanged: (callback) => subscribe('directory-changed', callback),
  reopenFolder: changePositionScope('reopen-folder'),
  openGroup: changePositionScope('open-group'),
  openDropped(file) {
    return changePositionScope('open-dropped')(webUtils.getPathForFile(file));
  },
  chooseOutputFolder: invoke('choose-output-folder'),
  saveGroups: invoke('save-groups'),
  toggleFavorite: invoke('toggle-favorite'),
  copyToGroup: invoke('copy-to-group'),
  deletePhoto: invoke('delete-photo'),
  listRecent: invoke('list-recent'),
  listFavorites: invoke('list-favorites'),
  restoreRecent: invoke('restore-recent'),
  clearRecent: invoke('clear-recent'),
  openManagedDirectory: invoke('open-managed-directory'),
  commitBatch: invoke('commit-batch'),
  onBatchProgress: (callback) => subscribe('batch-progress', callback),
  recordDraft: invoke('record-draft'),
  getUndo: invoke('get-undo'),
  undo: invoke('undo'),
  getMetadata: invoke('get-metadata'),
  getEditorSource: invoke('get-editor-source'),
  revealPhoto: invoke('reveal-photo'),
  openPhotoExternally: invoke('open-photo-externally'),
  showPhotoContextMenu: invoke('show-photo-context-menu'),
  cancelPreview: (token) => ipcRenderer.send('photos:cancel-preview', token),
  getPreferences: invoke('get-preferences'),
  savePreferences: invoke('save-preferences'),
  setView: changePositionScope('set-view'),
  onCaptureSortProgress: (callback) => subscribe('capture-sort-progress', callback),
  ratePhotos: invoke('rate-photos'),
  undoRating: invoke('undo-rating'),
  getStaging: invoke('get-staging'),
  restoreStaging: invoke('restore-staging'),
  clearStaging: invoke('clear-staging'),
  undoStaging: invoke('undo-staging'),
  stageChange: invoke('stage-change'),
  commitStaging: invoke('commit-staging'),
  onStageProgress: (callback) => subscribe('stage-progress', callback),
  onStageSettled: (callback) => subscribe('stage-settled', callback),
  exportXmp: invoke('export-xmp'),
  previewOriginalExport: invoke('preview-original-export'),
  exportOriginals: invoke('export-originals'),
  cancelOriginalExport: invoke('cancel-original-export'),
  onOriginalExportProgress: (callback) => subscribe('original-export-progress', callback),
});

contextBridge.exposeInMainWorld('photos', api);
