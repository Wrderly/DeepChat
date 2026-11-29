import { randomUUID } from 'node:crypto'
import { open, unlink } from 'node:fs/promises'
import path from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, type WebContents } from 'electron'
import type { SaveBeginResult, SaveResult } from '../shared/ipc.js'
import { isTrustedSender } from './trust.js'

const MAX_SAVE_BYTES = 1024 * 1024 * 1024
const MAX_ACTIVE_SAVES = 4

interface ActiveSave {
  saveId: string
  sender: WebContents
  path: string
  handle: Awaited<ReturnType<typeof open>>
}

const activeSaves = new Map<string, ActiveSave>()
const watchedSenders = new WeakSet<WebContents>()

const safeName = (name: string): string => {
  const base = [...path.basename(name)]
    .map((character) =>
      character.charCodeAt(0) < 32 || /[<>:"/\\|?*]/.test(character) ? '_' : character
    )
    .join('')
  return base.length > 0 ? base : 'deepchat-export.zip'
}

const abortOne = (saveId: string): void => {
  const save = activeSaves.get(saveId)
  if (!save) {
    return
  }
  activeSaves.delete(saveId)
  void save.handle.close().catch(() => undefined)
  void unlink(save.path).catch(() => undefined)
}

const abortAllFor = (sender: WebContents): void => {
  for (const save of [...activeSaves.values()]) {
    if (save.sender.id === sender.id) {
      abortOne(save.saveId)
    }
  }
}

const watchSender = (sender: WebContents): void => {
  if (watchedSenders.has(sender)) {
    return
  }
  watchedSenders.add(sender)
  sender.once('destroyed', () => abortAllFor(sender))
  sender.once('render-process-gone', () => abortAllFor(sender))
}

const registerFileSave = (): void => {
  ipcMain.handle(
    'file:save-begin',
    async (event, name: string, size: number): Promise<SaveBeginResult> => {
      const sender = event.sender
      if (!isTrustedSender(sender)) {
        return { ok: false, canceled: false, message: 'Untrusted sender' }
      }
      watchSender(sender)
      if (activeSaves.size >= MAX_ACTIVE_SAVES) {
        return { ok: false, canceled: false, message: 'Too many active saves' }
      }
      if (!Number.isFinite(size) || size < 0 || size > MAX_SAVE_BYTES) {
        return { ok: false, canceled: false, message: 'File is too large' }
      }

      const fileName = safeName(name)
      let defaultDir: string
      try {
        defaultDir = app.getPath('downloads')
      } catch {
        defaultDir = app.getPath('home')
      }

      const parent = BrowserWindow.fromWebContents(sender)
      const options = {
        title: 'Save file',
        defaultPath: path.join(defaultDir, fileName),
        filters: [{ name: 'ZIP archive', extensions: ['zip'] }],
      }
      let result: Awaited<ReturnType<typeof dialog.showSaveDialog>>
      try {
        result = parent
          ? await dialog.showSaveDialog(parent, options)
          : await dialog.showSaveDialog(options)
      } catch (error) {
        return {
          ok: false,
          canceled: false,
          message: error instanceof Error ? error.message : String(error),
        }
      }
      if (result.canceled || !result.filePath) {
        return { ok: false, canceled: true }
      }

      const handle = await open(result.filePath, 'w')
      const saveId = randomUUID()
      activeSaves.set(saveId, { saveId, sender, path: result.filePath, handle })
      return { ok: true, saveId }
    }
  )

  ipcMain.handle(
    'file:save-chunk',
    async (event, saveId: string, bytes: Uint8Array): Promise<SaveResult> => {
      const save = activeSaves.get(saveId)
      if (!save || save.sender.id !== event.sender.id) {
        return { ok: false, message: 'Save is not active' }
      }
      if (!(bytes instanceof Uint8Array)) {
        return { ok: false, message: 'Invalid chunk' }
      }
      try {
        await save.handle.write(new Uint8Array(bytes))
        return { ok: true }
      } catch (error) {
        abortOne(saveId)
        return {
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        }
      }
    }
  )

  ipcMain.handle('file:save-end', async (event, saveId: string): Promise<SaveResult> => {
    const save = activeSaves.get(saveId)
    if (!save || save.sender.id !== event.sender.id) {
      return { ok: false, message: 'Save is not active' }
    }
    activeSaves.delete(saveId)
    try {
      await save.handle.close()
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      }
    }
  })

  ipcMain.on('file:save-abort', (event, saveId: string) => {
    const save = activeSaves.get(saveId)
    if (save && save.sender.id === event.sender.id) {
      abortOne(saveId)
    }
  })
}

export const setupFileSave = (): void => {
  registerFileSave()
}
