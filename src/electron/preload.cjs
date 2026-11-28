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
  chooseOutputFolder: invoke('choose-output-folder'),
  saveGroups: invoke('save-groups'),
  toggleFavorite: invoke('toggle-favorite'),
  copyToGroup: invoke('copy-to-group'),
  deletePhoto: invoke('delete-photo'),
}));
