const { contextBridge, ipcRenderer } = require('electron');

function invoke(action) {
  return async (input) => {
    const response = await ipcRenderer.invoke(`photos:${action}`, input);
    if (response.error) throw new Error(response.error);
    return response.value;
  };
}

contextBridge.exposeInMainWorld('photos', Object.freeze({
  getShortcuts: invoke('get-shortcuts'),
  saveShortcuts: invoke('save-shortcuts'),
  chooseFolder: invoke('choose-folder'),
  reopenFolder: invoke('reopen-folder'),
  openGroup: invoke('open-group'),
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
  onBatchProgress(callback) {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('photos:batch-progress', listener);
    return () => ipcRenderer.removeListener('photos:batch-progress', listener);
  },
  recordDraft: invoke('record-draft'),
  getUndo: invoke('get-undo'),
  undo: invoke('undo'),
}));
