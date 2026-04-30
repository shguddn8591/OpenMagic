const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bridge', {
  whipCrack: () => ipcRenderer.send('whip-crack'),
  hideOverlay: () => ipcRenderer.send('hide-overlay'),
  onSpawnWand: (fn) => ipcRenderer.on('spawn-wand', () => fn()),
  onDropWand: (fn) => ipcRenderer.on('drop-wand', () => fn()),
});
