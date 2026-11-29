import { Capacitor } from '@capacitor/core'
import { Directory, Filesystem } from '@capacitor/filesystem'
import { Share } from '@capacitor/share'
import { isDesktop, saveFileToDesktop } from './desktop.js'

export type ShareResult = 'shared' | 'canceled' | 'unsupported' | 'failed'

/** 把 Blob 读成不带 data URL 前缀的 base64，Capacitor 的 Filesystem 只接受这种格式。 */
const toBase64 = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('read failed'))
    reader.onload = () => {
      const { result } = reader
      if (typeof result !== 'string') {
        reject(new Error('read failed'))
        return
      }
      const comma = result.indexOf(',')
      resolve(comma === -1 ? result : result.slice(comma + 1))
    }
    reader.readAsDataURL(blob)
  })

/**
 * 桌面端走系统保存对话框并分块写盘；Android 写入应用缓存后唤起系统分享；
 * 浏览器返回 unsupported，调用方继续用 `<a download>` 下载。
 */
export const shareFile = async (blob: Blob, name: string): Promise<ShareResult> => {
  if (isDesktop()) {
    const result = await saveFileToDesktop(blob, name)
    return result === 'saved' ? 'shared' : result
  }
  if (!Capacitor.isNativePlatform()) {
    return 'unsupported'
  }
  try {
    const data = await toBase64(blob)
    const { uri } = await Filesystem.writeFile({
      path: name,
      data,
      directory: Directory.Cache,
      recursive: true,
    })
    await Share.share({ title: name, url: uri, dialogTitle: name })
    return 'shared'
  } catch {
    return 'failed'
  }
}
