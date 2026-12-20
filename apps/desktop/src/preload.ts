import { contextBridge, ipcRenderer } from "electron";

// The little the page can ask of the desktop app. Nothing here reads or writes files on its own: folders and files
// are only ever ones the person picked in a dialog.

type Listener = (state: unknown) => void;

contextBridge.exposeInMainWorld("homebaseDesktop", {
  version: ipcRenderer.sendSync("homebase:version") as string,
  platform: process.platform,
  chooseFolder: (title: string) => ipcRenderer.invoke("homebase:choose-folder", title),
  chooseFile: (title: string, extensions: string[]) => ipcRenderer.invoke("homebase:choose-file", title, extensions),
  showInFolder: (path: string) => ipcRenderer.invoke("homebase:show-in-folder", path),
  updates: {
    state: () => ipcRenderer.invoke("homebase:updates", "state"),
    check: () => ipcRenderer.invoke("homebase:updates", "check"),
    restart: () => ipcRenderer.invoke("homebase:updates", "restart"),
    setAutomatic: (on: boolean) => ipcRenderer.invoke("homebase:updates", "automatic", on),
    onChange: (listener: Listener) => {
      const handler = (_event: unknown, state: unknown) => listener(state);
      ipcRenderer.on("homebase:update-state", handler);
      return () => ipcRenderer.off("homebase:update-state", handler);
    },
  },
});
