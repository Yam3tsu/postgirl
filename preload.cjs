const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('localApp', Object.freeze({
  product: 'Postgirl',
  version: '0.1.0',
  chooseWorkspaceFolder: () => ipcRenderer.invoke('choose-workspace-folder')
}));
