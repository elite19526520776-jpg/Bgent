const {contextBridge, ipcRenderer} = require('electron');
contextBridge.exposeInMainWorld('bgent', Object.freeze({
  invoke: (action, payload) => ipcRenderer.invoke('bgent:command', action, payload),
}));

