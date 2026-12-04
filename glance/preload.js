const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  ask: (text) => ipcRenderer.invoke('ask', text),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (patch) => ipcRenderer.invoke('save-settings', patch),
  login: () => ipcRenderer.send('login'),
  quit: () => ipcRenderer.send('quit'),
  resize: (h) => ipcRenderer.send('resize', h),
  session: (on) => ipcRenderer.send('session', on),
  transcribe: (role, audio) => ipcRenderer.invoke('transcribe', role, audio),
  on: (channel, fn) => ipcRenderer.on(channel, (_e, v) => fn(v)),
});
