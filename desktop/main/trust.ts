import type { WebContents } from 'electron'

/** 只允许主页面（app:// 或本地 dev server）调用主进程能力。 */
export const isTrustedUrl = (url: string): boolean =>
  url.startsWith('app://deepchat/') ||
  url.startsWith('http://127.0.0.1:8090/') ||
  url.startsWith('http://localhost:8090/')

export const isTrustedSender = (sender: WebContents): boolean => isTrustedUrl(sender.getURL())
