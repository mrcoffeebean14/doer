const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('glance', {
  platform: process.platform,
  getState: () => ipcRenderer.invoke('get-state'),
  patch: (p) => ipcRenderer.invoke('patch-state', p),
  send: (channel, arg) => ipcRenderer.send(channel, arg),
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  on: (channel, fn) => {
    const h = (_e, v) => fn(v);
    ipcRenderer.on(channel, h);
    return () => ipcRenderer.off(channel, h);
  },
});
