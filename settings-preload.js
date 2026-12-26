const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("settingsAPI", {
  get: () => ipcRenderer.invoke("settings:get"),
  iconData: (file) => ipcRenderer.invoke("settings:icon-data", file),
  save: (config, iconDataUrl) => ipcRenderer.invoke("settings:save", config, iconDataUrl),
  openLog: () => ipcRenderer.send("settings:open-log"),
  restart: () => ipcRenderer.send("settings:restart"),
});
