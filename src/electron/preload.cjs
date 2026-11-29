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

const api = Object.freeze({
  getShortcuts: invoke('get-shortcuts'),
  saveShortcuts: invoke('save-shortcuts'),
  chooseFolder: invoke('choose-folder'),
  listRecentFolders: invoke('list-recent-folders'),
  openRecentFolder: invoke('open-recent-folder'),
  removeRecentFolder: invoke('remove-recent-folder'),
  rememberPosition: invoke('remember-position'),
  refreshFolder: invoke('refresh-folder'),
  onDirectoryChanged: (callback) => subscribe('directory-changed', callback),
  reopenFolder: invoke('reopen-folder'),
  openGroup: invoke('open-group'),
  openDropped(file) {
    return invoke('open-dropped')(webUtils.getPathForFile(file));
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
  revealPhoto: invoke('reveal-photo'),
  openPhotoExternally: invoke('open-photo-externally'),
  showPhotoContextMenu: invoke('show-photo-context-menu'),
  cancelPreview: (token) => ipcRenderer.send('photos:cancel-preview', token),
  getPreferences: invoke('get-preferences'),
  savePreferences: invoke('save-preferences'),
  setView: invoke('set-view'),
  getStaging: invoke('get-staging'),
  restoreStaging: invoke('restore-staging'),
  clearStaging: invoke('clear-staging'),
  undoStaging: invoke('undo-staging'),
  stageChange: invoke('stage-change'),
  commitStaging: invoke('commit-staging'),
  onStageProgress: (callback) => subscribe('stage-progress', callback),
  onStageSettled: (callback) => subscribe('stage-settled', callback),
  exportXmp: invoke('export-xmp'),
});

contextBridge.exposeInMainWorld('photoCull', api);
contextBridge.exposeInMainWorld('photos', api);
