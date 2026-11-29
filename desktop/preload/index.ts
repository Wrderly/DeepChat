import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type {
  DesktopBridge,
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
}

contextBridge.exposeInMainWorld('deepchatDesktop', bridge)
