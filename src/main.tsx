import { createRoot } from 'react-dom/client'
import { App } from './app/App.js'
import { setupTheme } from './app/theme.js'
import { setupAndroidBackButton } from './services/platform/backButton.js'
import { flushChatPersistence } from './services/chat/store.js'
import { isDesktop, registerFlushHandler } from './services/platform/desktop.js'
import { ensureKatex } from './services/markdown/katex.js'
import './app/theme.css'
import './app/global.css'

ensureKatex()
setupTheme()
setupAndroidBackButton()
if (isDesktop()) {
  registerFlushHandler(flushChatPersistence)
}

createRoot(document.getElementById('root') as HTMLElement).render(<App />)
