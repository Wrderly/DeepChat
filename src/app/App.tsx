import { useEffect, useState } from 'react'
import { useTranslate } from '../i18n/index.js'
import { setSiderCollapsed, useSettings } from '../services/settings.js'
import { useIsMobile, useMobileViewport, usePreventPageScroll } from './viewport.js'
import {
  bindChatPersistence,
  initChat,
  newChat,
  retrySaveSessions,
  selectSession,
  useChatStore,
} from '../services/chat/store.js'
import { openSettings } from '../components/settings/settingsDialogState.js'
import { SearchPanel } from '../components/search/SearchPanel.js'
import { closeSearchPanel } from '../components/search/searchPanelState.js'
import { SessionView } from '../components/session/SessionView.js'
import { MobileHeader } from '../components/session/MobileHeader.js'
import { Welcome } from '../components/session/Welcome.js'
import { SettingsDialog } from '../components/settings/SettingsDialog.js'
import { Toast } from '../components/base/Toast.js'
import { showToast } from '../components/base/toastState.js'
import { onUploadNotice } from '../services/attachments.js'
import { Button } from '../components/base/Button.js'
import { stopReadAloud } from '../services/speech/readAloud.js'
import { CollapsedSider } from '../components/sider/CollapsedSider.js'
import { closeMobileSider } from '../components/sider/mobileSiderState.js'
import { MobileSider, Sider } from '../components/sider/Sider.js'
import styles from './App.module.css'

export const App = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const locale = useSettings((state) => state.locale)
  // 移动端侧边栏以独立抽屉管理开合状态
  const siderCollapsed = useSettings((state) => state.siderCollapsed) && !isMobile
  const ready = useChatStore((state) => state.ready)
  const initError = useChatStore((state) => state.initError)
  const saveError = useChatStore((state) => Object.values(state.sessionSaveErrors).some(Boolean))
  const importingHistory = useChatStore((state) => state.importingHistory)
  const session = useChatStore((state) =>
    state.activeId !== null && Object.hasOwn(state.sessionCache, state.activeId)
      ? state.sessionCache[state.activeId]
      : undefined
  )
  const sessionLoadError = useChatStore((state) =>
    state.activeId === null ? false : state.sessionLoadErrors[state.activeId] === true
  )
  const frameRef = useMobileViewport(isMobile)
  const streaming = useChatStore((state) =>
    state.activeId === null ? false : Object.hasOwn(state.streaming, state.activeId)
  )
  const activeId = useChatStore((state) => state.activeId)

  usePreventPageScroll(isMobile)

  const loading = !ready || (activeId !== null && !session)
  const loadFailed = !ready ? initError : sessionLoadError
  const [showLoadingHint, setShowLoadingHint] = useState(false)

  // 冷启动通常几十毫秒就绪，立刻渲染「正在加载对话...」会白闪一行小字再切走；
  // 延迟一小段再显示，正常启动时用户只看到背景直接过渡到页面。
  // 切换会话时（ready 已为真）仍然立即显示，避免点开对话后空白一片。
  useEffect(() => {
    if (!loading || loadFailed || ready) {
      setShowLoadingHint(false)
      return
    }
    const timer = setTimeout(() => setShowLoadingHint(true), 240)
    return () => {
      clearTimeout(timer)
    }
  }, [loading, loadFailed, ready])

  const showLoadingState = loadFailed || showLoadingHint || (loading && ready)

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  // 文件数、存储空间达到上限时，附件上只显示「上传失败」，原因用 toast 说明
  useEffect(() => onUploadNotice(showToast), [])
  useEffect(bindChatPersistence, [])

  // 搜索结果面板只属于当前会话
  useEffect(closeSearchPanel, [activeId])
  // 切换会话时停止朗读
  useEffect(stopReadAloud, [activeId])
  // 移动端选中会话、切换布局后收起抽屉
  useEffect(closeMobileSider, [activeId, isMobile])

  useEffect(() => {
    void initChat()
  }, [])

  // 桌面菜单/托盘命令统一从主进程转发；网页端没有该桥，直接跳过。
  useEffect(() => {
    const bridge = window.deepchatDesktop
    if (!bridge) {
      return
    }
    return bridge.onCommand((command) => {
      if (command === 'new-chat') {
        newChat()
        closeMobileSider()
      } else if (command === 'open-settings') {
        openSettings('general')
      } else if (command === 'open-desktop-settings') {
        openSettings('desktop')
      } else if (command === 'toggle-sider') {
        setSiderCollapsed(!useSettings.getState().siderCollapsed)
      }
    })
  }, [])

  // 点击系统通知后定位到对应会话；主进程已负责显示并聚焦窗口。
  useEffect(() => {
    const bridge = window.deepchatDesktop
    if (!bridge) {
      return
    }
    return bridge.onOpenSession((sessionId) => {
      closeMobileSider()
      selectSession(sessionId)
    })
  }, [])

  return (
    <>
      <div ref={frameRef} className={styles.frame}>
        {isMobile ? <MobileSider /> : siderCollapsed ? null : <Sider />}
        <main className={styles.main}>
          {saveError ? (
            <div className={styles.saveError} role="alert">
              <span>{t('sessionSaveFailed')}</span>
              <Button
                variant="outlined"
                size="s"
                disabled={importingHistory}
                onClick={retrySaveSessions}
              >
                {t('retry')}
              </Button>
            </div>
          ) : null}
          <div className={styles.content}>
            {siderCollapsed ? <CollapsedSider /> : null}
            {loading ? (
              <div className={styles.loadingView}>
                {isMobile ? <MobileHeader /> : null}
                {showLoadingState ? (
                  <div className={styles.loadingState} role="status" aria-live="polite">
                    <span>
                      {loadFailed
                        ? t(!ready ? 'sessionListLoadFailed' : 'sessionLoadFailed')
                        : t('sessionLoading')}
                    </span>
                    {loadFailed ? (
                      <Button
                        variant="outlined"
                        size="m"
                        onClick={() => {
                          if (!ready) {
                            void initChat()
                          } else if (activeId !== null) {
                            selectSession(activeId)
                          }
                        }}
                      >
                        {t('retry')}
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : session ? (
              <SessionView
                session={session}
                streaming={streaming}
                siderCollapsed={siderCollapsed}
              />
            ) : (
              <Welcome />
            )}
          </div>
        </main>
        <SearchPanel />
      </div>
      <SettingsDialog />
      <Toast />
    </>
  )
}
