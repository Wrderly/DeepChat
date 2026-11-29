import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type {
  DesktopBridge,
  DesktopCommand,
  DesktopInfo,
  DesktopSettings,
  NetBeginRequest,
  NetEvent,
  SaveBeginResult,
  SaveResult,
} from '../shared/ipc.js'

const bridge: DesktopBridge = {
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
  netBegin: (input: NetBeginRequest) => ipcRenderer.invoke('net:begin', input),
  netChunk: (requestId: string, bytes: Uint8Array) =>
    ipcRenderer.invoke('net:chunk', requestId, bytes),
  netEnd: (requestId: string) => {
    ipcRenderer.send('net:end', requestId)
  },
  netAbort: (requestId: string) => {
    ipcRenderer.send('net:abort', requestId)
  },
  onNetEvent: (listener: (event: NetEvent) => void) => {
    const handler = (_event: IpcRendererEvent, payload: NetEvent) => {
      listener(payload)
    }
    ipcRenderer.on('net:event', handler)
    return () => {
      ipcRenderer.removeListener('net:event', handler)
    }
  },
  saveBegin: (name: string, size: number) =>
    ipcRenderer.invoke('file:save-begin', name, size) as Promise<SaveBeginResult>,
  saveChunk: (saveId: string, bytes: Uint8Array) =>
    ipcRenderer.invoke('file:save-chunk', saveId, bytes) as Promise<SaveResult>,
  saveEnd: (saveId: string) => ipcRenderer.invoke('file:save-end', saveId) as Promise<SaveResult>,
  saveAbort: (saveId: string) => {
    ipcRenderer.send('file:save-abort', saveId)
  },
  getDesktopInfo: () => ipcRenderer.invoke('desktop:info') as Promise<DesktopInfo>,
  setDesktopSettings: (patch: Partial<DesktopSettings>) =>
    ipcRenderer.invoke('desktop:set-settings', patch) as Promise<DesktopInfo>,
  openDataDir: () =>
    ipcRenderer.invoke('desktop:open-data-dir') as Promise<{ ok: boolean; message?: string }>,
  checkForUpdates: () =>
    ipcRenderer.invoke('desktop:check-updates') as Promise<{ ok: boolean; message?: string }>,
  onCommand: (listener: (command: DesktopCommand) => void) => {
    const handler = (_event: IpcRendererEvent, command: DesktopCommand) => {
      listener(command)
    }
    ipcRenderer.on('desktop:command', handler)
    return () => {
      ipcRenderer.removeListener('desktop:command', handler)
    }
  },
}

contextBridge.exposeInMainWorld('deepchatDesktop', bridge)
