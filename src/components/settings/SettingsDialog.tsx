import clsx from 'clsx'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  IconBrowseOutline16,
  IconDarkOutline16,
  IconDataOutline16,
  IconDownloadOutline16,
  IconFollowsystemOutline16,
  IconLightOutline16,
  IconLoadingOutline16,
  IconSettingsOutline16,
  IconSlidersOutline16,
  IconUploadOutline14,
} from '../base/icons.js'
import {
  BackupError,
  clearHistory,
  exportHistory,
  importHistory,
} from '../../services/chat/backup.js'
import { useChatStore } from '../../services/chat/store.js'
import { regionCodes, getRegionName, provinces } from '../../services/location.js'
import {
  isDesktop,
  type DesktopInfo,
  type DesktopSettings,
} from '../../services/platform/desktop.js'
import { shareFile } from '../../services/platform/shareFile.js'
import {
  BUILTIN_SYSTEM_PROMPT,
  isChineseBrowser,
  resetSystemPrompt,
  setApiOptions,
  setLatestReminder,
  setLatestReminderLocation,
  setLocale,
  setLocation,
  setSafetyCheck,
  setSystemPrompt,
  setThemePreference,
  setTtsVoice,
  useSettings,
  type ThemePreference,
} from '../../services/settings.js'
import { useTranslate, type TranslationKey, type TranslationMessage } from '../../i18n/index.js'
import { ApiOptionsControls } from '../apiOptions/ApiOptionsControls.js'
import { SafetyCheckField } from '../apiOptions/SafetyCheckField.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { usePresence } from '../base/presence.js'
import { Select } from '../base/Select.js'
import { showToast } from '../base/toastState.js'
import { ProviderSection } from './ProviderSection.js'
import { closeSettings, useSettingsDialog, type SettingsSection } from './settingsDialogState.js'
import apiStyles from '../apiOptions/ApiOptions.module.css'
import styles from './Settings.module.css'

/**
 * 设置弹窗：分「通用设置」（主题、语言、朗读音色、位置）、「模型服务」（提供商与模型）、
 * 「模型参数」（新对话的默认系统提示词、生成参数与安全审核）与「数据管理」（导入、导出、删除）。
 * 桌面端为居中弹窗、左侧导航；移动端为底部弹层、导航横排在内容上方
 */
export const SettingsDialog = () => {
  const open = useSettingsDialog((state) => state.open)
  const historyImport = useHistoryImport()
  // 底部抽屉的滑出比通用弹窗长一点，卸载时间要跟着放宽
  const { mounted, visible, closing } = usePresence(open, 320)
  return mounted ? (
    <SettingsContent visible={visible} closing={closing} historyImport={historyImport} />
  ) : null
}

const sections: { value: SettingsSection; label: TranslationKey; icon: ReactNode }[] = [
  {
    value: 'general',
    label: 'settingDialogAsideGeneralOptionLabel',
    icon: <IconSettingsOutline16 />,
  },
  {
    value: 'providers',
    label: 'settingDialogAsideProviderOptionLabel',
    icon: <IconBrowseOutline16 />,
  },
  {
    value: 'model',
    label: 'settingDialogAsideModelOptionLabel',
    icon: <IconSlidersOutline16 />,
  },
  { value: 'data', label: 'settingDialogAsideDataOptionLabel', icon: <IconDataOutline16 /> },
  ...(isDesktop()
    ? [
        {
          value: 'desktop' as const,
          label: 'settingDialogAsideDesktopOptionLabel' as const,
          icon: <IconSettingsOutline16 />,
        },
      ]
    : []),
]

const SettingsContent = ({
  visible,
  closing,
  historyImport,
}: {
  visible: boolean
  closing: boolean
  historyImport: ReturnType<typeof useHistoryImport>
}) => {
  const t = useTranslate()
  // 打开时按调用方指定的分组选中，之后在弹窗内切换
  const [section, setSection] = useState(() => useSettingsDialog.getState().section)
  const historyDelete = useHistoryDelete()
  const replacingHistory = useChatStore((state) => state.importingHistory)
  const historyBusy = historyImport.busy || historyDelete.busy || replacingHistory
  return (
    <>
      <Modal
        title={t('settings')}
        closable
        visible={visible}
        closing={closing}
        sheet
        dragToClose
        className={styles.dialog}
        mainClassName={styles.dialogMain}
        onClose={() => {
          if (!historyDelete.busy) {
            historyImport.dismiss()
            closeSettings()
          }
        }}
      >
        <div role="tablist" className={styles.navigation}>
          {sections.map((item) => (
            <button
              key={item.value}
              type="button"
              role="tab"
              aria-selected={section === item.value}
              className={clsx(styles.navItem, section === item.value && styles.navItemActive)}
              onClick={() => setSection(item.value)}
            >
              {item.icon}
              {t(item.label)}
            </button>
          ))}
        </div>
        <div role="tabpanel" className={styles.content}>
          {section === 'general' ? (
            <>
              <ThemeSetting />
              <LocaleSetting />
              <TtsVoiceSetting />
              <LocationSetting />
            </>
          ) : section === 'providers' ? (
            <ProviderSection />
          ) : section === 'model' ? (
            <ModelSetting />
          ) : section === 'desktop' ? (
            <DesktopSection />
          ) : (
            <>
              <ImportHistory historyImport={historyImport} disabled={historyBusy} />
              <ExportHistory disabled={historyBusy} />
              <SettingCell
                label={t('deleteAllSessions')}
                status={null}
                action={
                  <Button
                    variant="dangerOutlined"
                    size="m"
                    className={styles.cellButton}
                    disabled={historyBusy}
                    onClick={historyDelete.open}
                  >
                    {t('delete')}
                  </Button>
                }
              />
            </>
          )}
        </div>
      </Modal>
      {historyImport.file ? <ImportConfirm historyImport={historyImport} /> : null}
      {historyDelete.opened ? <DeleteAllConfirm historyDelete={historyDelete} /> : null}
    </>
  )
}

/** 新对话默认使用的系统提示词、生成参数与安全审核；单个会话可以在输入框的参数浮层里覆盖 */
const ModelSetting = () => {
  const t = useTranslate()
  const systemPrompt = useSettings((state) => state.systemPrompt)
  const apiOptions = useSettings((state) => state.apiOptions)
  const safetyCheck = useSettings((state) => state.safetyCheck)
  const latestReminder = useSettings((state) => state.latestReminder)
  const latestReminderLocation = useSettings((state) => state.latestReminderLocation)
  return (
    <div className={apiStyles.group}>
      <div className={apiStyles.groupHead}>
        <div className={apiStyles.groupTitle}>{t('settingsSystemPromptTitle')}</div>
        <p className={apiStyles.groupDescription}>{t('settingsSystemPromptDescription')}</p>
      </div>
      <div className={apiStyles.field}>
        <div className={apiStyles.fieldHead}>
          <span className={apiStyles.fieldLabel}>{t('apiOptionsSystemPrompt')}</span>
          {systemPrompt !== BUILTIN_SYSTEM_PROMPT ? (
            <button type="button" className={apiStyles.linkButton} onClick={resetSystemPrompt}>
              {t('settingsSystemPromptRestoreBuiltin')}
            </button>
          ) : null}
        </div>
        <textarea
          className={clsx(apiStyles.textarea, apiStyles.promptTextarea)}
          value={systemPrompt}
          placeholder={t('settingsSystemPromptPlaceholder')}
          aria-label={t('settingsSystemPromptTitle')}
          onChange={(event) => setSystemPrompt(event.target.value)}
        />
      </div>
      <div className={apiStyles.groupHead}>
        <div className={apiStyles.groupTitle}>{t('settingsLatestReminderTitle')}</div>
        <p className={apiStyles.groupDescription}>{t('settingsLatestReminderDescription')}</p>
      </div>
      <div className={styles.chipRow}>
        <button
          type="button"
          aria-pressed={latestReminder}
          className={clsx(styles.chip, latestReminder && styles.chipActive)}
          onClick={() => setLatestReminder(!latestReminder)}
        >
          {t('settingsLatestReminderEnable')}
        </button>
        <button
          type="button"
          aria-pressed={latestReminderLocation}
          className={clsx(
            styles.chip,
            latestReminderLocation && latestReminder && styles.chipActive,
          )}
          disabled={!latestReminder}
          onClick={() => setLatestReminderLocation(!latestReminderLocation)}
        >
          {t('settingsLatestReminderLocation')}
        </button>
      </div>
      <div className={apiStyles.groupHead}>
        <div className={apiStyles.groupTitle}>{t('settingDialogAsideModelOptionLabel')}</div>
        <p className={apiStyles.groupDescription}>{t('settingsApiOptionsDescription')}</p>
      </div>
      <ApiOptionsControls value={apiOptions} onChange={setApiOptions} hints />
      <div className={apiStyles.groupHead}>
        <div className={apiStyles.groupTitle}>{t('safetyCheckTitle')}</div>
        <p className={apiStyles.groupDescription}>{t('safetyCheckDescription')}</p>
      </div>
      <SafetyCheckField
        hideLabel
        value={safetyCheck}
        onChange={(next) => {
          // 设置页没有「跟随默认」一档，忽略 undefined
          if (next) {
            setSafetyCheck(next)
          }
        }}
      />
    </div>
  )
}

/** 删除确认保留在设置之上；失败可重试，成功只关闭确认弹窗。 */
const DeleteAllConfirm = ({
  historyDelete,
}: {
  historyDelete: ReturnType<typeof useHistoryDelete>
}) => {
  const t = useTranslate()
  return (
    <Modal
      title={t('deleteAllSessionsModalTitle')}
      className={styles.deleteConfirm}
      onClose={historyDelete.cancel}
      footer={
        <div className={styles.deleteActions} aria-busy={historyDelete.busy}>
          <Button
            variant="outlined"
            autoFocus
            disabled={historyDelete.busy}
            onClick={historyDelete.cancel}
          >
            {t('cancel')}
          </Button>
          <Button
            variant="danger"
            disabled={historyDelete.busy}
            onClick={() => void historyDelete.confirm()}
          >
            {t(historyDelete.busy ? 'historyDeleting' : 'deleteAllSessions')}
          </Button>
        </div>
      }
    >
      {t('deleteAllSessionsModalDescription')}
    </Modal>
  )
}

const useHistoryDelete = () => {
  const [opened, setOpened] = useState(false)
  const [busy, setBusy] = useState(false)
  const deleting = useRef(false)

  const confirm = async () => {
    if (deleting.current) {
      return
    }
    deleting.current = true
    setBusy(true)
    try {
      await clearHistory()
      setOpened(false)
      showToast({ key: 'historyDeleted' })
    } catch {
      showToast({ key: 'historyDeleteFailed', type: 'error' })
    } finally {
      deleting.current = false
      setBusy(false)
    }
  }

  return {
    opened,
    busy,
    open: () => setOpened(true),
    cancel: () => {
      if (!deleting.current) {
        setOpened(false)
      }
    },
    confirm,
  }
}

const LocationSetting = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const location = useSettings((state) => state.location)
  const province =
    location?.region === 'CN'
      ? provinces.find((item) => item.code === location.province)
      : undefined

  return (
    <SettingCell
      label={t('settingsLocation')}
      status={null}
      className={styles.locationCell}
      action={
        <div className={styles.locationSelectors}>
          {isChineseBrowser() ? (
            <>
              <Select
                ariaLabel={t('settingsLocationProvince')}
                className={styles.provinceSelect}
                value={province?.code ?? ''}
                placeholder={t('settingsLocationProvince')}
                options={provinces.map((item) => ({ value: item.code, label: item.name }))}
                onChange={(value) => {
                  if (value !== province?.code) {
                    setLocation({ region: 'CN', province: value })
                  }
                }}
              />
              <Select
                ariaLabel={t('settingsLocationCity')}
                className={styles.citySelect}
                value={province ? (location?.city ?? '') : ''}
                disabled={!province?.cities.length}
                placeholder={t('settingsLocationCity')}
                options={
                  province?.cities.map((item) => ({ value: item.code, label: item.name })) ?? []
                }
                onChange={(value) => {
                  if (province) {
                    setLocation({ region: 'CN', province: province.code, city: value })
                  }
                }}
              />
            </>
          ) : (
            <Select
              ariaLabel={t('settingsLocationRegion')}
              className={styles.regionSelect}
              value={location?.region ?? ''}
              placeholder={t('settingsLocationRegion')}
              options={regionCodes
                .map((code) => ({ value: code, label: getRegionName(code, locale) }))
                .sort((a, b) => a.label.localeCompare(b.label, locale))}
              onChange={(value) => setLocation({ region: value })}
            />
          )}
        </div>
      }
    />
  )
}

const LocaleSetting = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  return (
    <SettingCell
      label={t('settingsLocalePreference')}
      status={null}
      action={
        <Select
          ariaLabel={t('settingsLocalePreference')}
          value={locale}
          options={[
            { value: 'zh-CN', label: t('settingsLocaleZhCN'), lang: 'zh-CN' },
            { value: 'en-US', label: t('settingsLocaleEnUS'), lang: 'en' },
          ]}
          onChange={setLocale}
        />
      }
    />
  )
}

const Toggle = ({
  checked,
  label,
  disabled,
  onChange,
}: {
  checked: boolean
  label: string
  disabled?: boolean
  onChange: (checked: boolean) => void
}) => (
  <button
    type="button"
    role="switch"
    aria-label={label}
    aria-checked={checked}
    disabled={disabled}
    className={clsx(styles.toggle, checked && styles.toggleOn)}
    onClick={() => onChange(!checked)}
  >
    <span className={styles.toggleThumb} />
  </button>
)

/** 桌面设置：托盘、开机启动、自动检查更新、全局快捷键与数据目录。 */
const DesktopSection = () => {
  const t = useTranslate()
  const bridge = window.deepchatDesktop
  const [info, setInfo] = useState<DesktopInfo | null>(null)
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    let alive = true
    void bridge
      ?.getDesktopInfo()
      .then((next) => {
        if (alive) {
          setInfo(next)
        }
      })
      .catch(() => {
        if (alive) {
          showToast(t('desktopSettingsSaveFailed'))
        }
      })
    return () => {
      alive = false
    }
  }, [bridge, t])

  if (!bridge || !info) {
    return null
  }

  const apply = async (patch: Partial<DesktopSettings>) => {
    const previous = info
    setInfo({ ...info, settings: { ...info.settings, ...patch } })
    try {
      const next = await bridge.setDesktopSettings(patch)
      setInfo(next)
    } catch {
      setInfo(previous)
      showToast(t('desktopSettingsSaveFailed'))
    }
  }

  const checkUpdates = async () => {
    if (checking) {
      return
    }
    setChecking(true)
    try {
      const result = await bridge.checkForUpdates()
      if (!result.ok) {
        showToast(
          result.code === 'unsupported'
            ? t('desktopSettingsUpdatesUnsupported')
            : (result.message ?? t('desktopSettingsCheckUpdatesFailed'))
        )
      }
    } finally {
      setChecking(false)
    }
  }

  return (
    <>
      <SettingCell
        label={t('desktopSettingsCloseToTrayLabel')}
        description={t('desktopSettingsCloseToTrayDescription')}
        status={null}
        action={
          <Toggle
            label={t('desktopSettingsCloseToTrayLabel')}
            checked={info.settings.closeToTray}
            onChange={(checked) => void apply({ closeToTray: checked })}
          />
        }
      />
      <SettingCell
        label={t('desktopSettingsNotificationsLabel')}
        description={t('desktopSettingsNotificationsDescription')}
        status={null}
        action={
          <Toggle
            label={t('desktopSettingsNotificationsLabel')}
            checked={info.settings.notifications}
            onChange={(checked) => void apply({ notifications: checked })}
          />
        }
      />
      {info.capabilities.launchAtLogin && (
        <SettingCell
          label={t('desktopSettingsLaunchAtLoginLabel')}
          description={t('desktopSettingsLaunchAtLoginDescription')}
          status={null}
          action={
            <Toggle
              label={t('desktopSettingsLaunchAtLoginLabel')}
              checked={info.settings.launchAtLogin}
              onChange={(checked) => void apply({ launchAtLogin: checked })}
            />
          }
        />
      )}
      {info.capabilities.autoUpdate && (
        <SettingCell
          label={t('desktopSettingsAutoCheckUpdatesLabel')}
          description={t('desktopSettingsAutoCheckUpdatesDescription')}
          status={null}
          action={
            <Toggle
              label={t('desktopSettingsAutoCheckUpdatesLabel')}
              checked={info.settings.autoCheckUpdates}
              onChange={(checked) => void apply({ autoCheckUpdates: checked })}
            />
          }
        />
      )}
      <SettingCell
        label={t('desktopSettingsShortcutLabel')}
        description={
          info.settings.globalShortcut === null
            ? t('desktopSettingsShortcutDescription')
            : info.shortcutRegistered
              ? t('desktopSettingsShortcutDescription')
              : t('desktopSettingsShortcutUnavailable')
        }
        status={null}
        action={
          <input
            key={info.settings.globalShortcut ?? 'none'}
            aria-label={t('desktopSettingsShortcutLabel')}
            className={styles.shortcutInput}
            defaultValue={info.settings.globalShortcut ?? ''}
            placeholder={t('desktopSettingsShortcutPlaceholder')}
            onBlur={(event) => {
              const value = event.currentTarget.value.trim()
              const next = value.length > 0 ? value : null
              if (next !== info.settings.globalShortcut) {
                void apply({ globalShortcut: next })
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.currentTarget.blur()
              }
            }}
          />
        }
      />
      <SettingCell
        label={t('desktopSettingsOpenDataDir')}
        status={null}
        action={
          <Button
            variant="outlined"
            size="s"
            onClick={() => {
              void bridge.openDataDir().then((result) => {
                if (!result.ok) {
                  showToast(result.message ?? t('desktopSettingsOpenDataDirFailed'))
                }
              })
            }}
          >
            {t('desktopSettingsOpenDataDirAction')}
          </Button>
        }
      />
      <SettingCell
        label={t('desktopSettingsVersion')}
        description={
          info.updateMode === 'check-only'
            ? `v${info.version} · ${t('desktopSettingsPortableHint')}`
            : `v${info.version}`
        }
        status={null}
        action={
          <Button
            variant="outlined"
            size="s"
            disabled={checking}
            onClick={() => void checkUpdates()}
          >
            {checking
              ? t('desktopSettingsCheckingUpdates')
              : info.updateMode === 'check-only'
                ? t('desktopSettingsCheckNewVersion')
                : t('desktopSettingsCheckUpdates')}
          </Button>
        }
      />
    </>
  )
}

/** 朗读音色：stella（海星，女声）/ tide（暗潮，男声） */
const TtsVoiceSetting = () => {
  const t = useTranslate()
  const ttsVoice = useSettings((state) => state.ttsVoice)
  return (
    <SettingCell
      label={t('settingsTtsVoice')}
      status={null}
      action={
        <Select
          ariaLabel={t('settingsTtsVoice')}
          value={ttsVoice}
          options={[
            { value: 'stella', label: t('settingsTtsVoiceStella') },
            { value: 'tide', label: t('settingsTtsVoiceTide') },
          ]}
          onChange={setTtsVoice}
        />
      }
    />
  )
}

/** 覆盖导入的二次确认，叠在设置弹窗上 */
const ImportConfirm = ({
  historyImport,
}: {
  historyImport: ReturnType<typeof useHistoryImport>
}) => {
  const t = useTranslate()
  return (
    <Modal
      title={t('historyImportConfirmTitle')}
      className={styles.importConfirm}
      onClose={historyImport.cancel}
      footer={
        <>
          <Button variant="outlined" size="m" autoFocus onClick={historyImport.cancel}>
            {t('cancel')}
          </Button>
          <Button variant="dangerOutlined" size="m" onClick={() => void historyImport.confirm()}>
            {t('historyImportConfirm')}
          </Button>
        </>
      }
    >
      <div className={styles.importConfirmText}>{t('historyImportConfirmDescription')}</div>
    </Modal>
  )
}

const themeOptions: { value: ThemePreference; label: TranslationKey; icon: ReactNode }[] = [
  {
    value: 'light',
    label: 'avatarMenuSettingsDialogThemeSelectLightOption',
    icon: <IconLightOutline16 />,
  },
  {
    value: 'dark',
    label: 'avatarMenuSettingsDialogThemeSelectDarkOption',
    icon: <IconDarkOutline16 />,
  },
  {
    value: 'system',
    label: 'avatarMenuSettingsDialogThemeSelectSystemOption',
    icon: <IconFollowsystemOutline16 />,
  },
]

/**
 * 主题项：标题下方浅色 / 深色 / 跟随系统三个选块。
 * 与下方语言选项连续排列。
 */
const ThemeSetting = () => {
  const t = useTranslate()
  const themePreference = useSettings((state) => state.themePreference)
  const label = t('avatarMenuSettingsDialogThemeItemLabel')
  return (
    <div className={styles.theme}>
      {label}
      <div role="radiogroup" aria-label={label} className={styles.themeOptions}>
        {themeOptions.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={themePreference === option.value}
            className={clsx(
              styles.themeOption,
              themePreference === option.value && styles.themeOptionSelected
            )}
            onClick={() => setThemePreference(option.value)}
          >
            {option.icon}
            {t(option.label)}
          </button>
        ))}
      </div>
    </div>
  )
}

/** `reason` 为失败原因的文案 key，展示时按当前语言翻译后填入 `message` 参数。 */
type Status = (TranslationMessage & { error?: boolean; reason?: TranslationKey }) | null

/** 导出失败附带原因：预期的错误用对应文案作原因，其他错误用错误信息。 */
const errorStatus = (key: TranslationKey, error: unknown): Status => ({
  key,
  ...(error instanceof BackupError
    ? { reason: error.key }
    : { params: { message: error instanceof Error ? error.message : String(error) } }),
  error: true,
})

const SettingCell = ({
  label,
  description,
  status,
  action,
  className,
}: {
  label: string
  description?: string
  status: Status
  action: ReactNode
  className?: string
}) => {
  const t = useTranslate()
  return (
    <div className={clsx(styles.cell, styles.row, className)}>
      <div className={styles.text}>
        <div className={styles.label}>{label}</div>
        {status || description ? (
          <div className={clsx(styles.description, status?.error && styles.error)}>
            {status
              ? t(status.key, status.reason ? { message: t(status.reason) } : status.params)
              : description}
          </div>
        ) : null}
      </div>
      {action}
    </div>
  )
}

/** 选文件后先提示覆盖；确认后才检查文件并执行导入，任何错误都提示导入失败。 */
const useHistoryImport = () => {
  const [file, setFile] = useState<File | null>(null)
  const [progress, setProgress] = useState<{ processed: number; total?: number } | null>(null)
  const [status, setStatus] = useState<Status>(null)
  const importing = useRef(false)

  const confirm = async () => {
    if (!file || importing.current) {
      return
    }
    importing.current = true
    setFile(null)
    setProgress({ processed: 0 })
    setStatus(null)
    try {
      const count = await importHistory(file, (processed, total) =>
        setProgress({ processed, total })
      )
      setStatus({ key: count === 1 ? 'historyImportedOne' : 'historyImported', params: { count } })
    } catch {
      setStatus({ key: 'historyImportFailed', error: true })
    } finally {
      importing.current = false
      setProgress(null)
    }
  }

  return {
    file,
    busy: progress !== null,
    progress,
    status,
    select: setFile,
    cancel: () => setFile(null),
    dismiss: () => {
      setFile(null)
      setStatus(null)
    },
    confirm,
  }
}

/** 导入 = 覆盖：用选中文件替换本地全部会话与附件。 */
const ImportHistory = ({
  historyImport,
  disabled,
}: {
  historyImport: ReturnType<typeof useHistoryImport>
  disabled: boolean
}) => {
  const t = useTranslate()
  const inputRef = useRef<HTMLInputElement>(null)
  const { progress } = historyImport

  return (
    <SettingCell
      className={progress ? styles.importing : undefined}
      label={t('historyImport')}
      description={t('historyImportDescription')}
      status={historyImport.status}
      action={
        <>
          <Button
            variant="outlined"
            size="m"
            className={clsx(styles.cellButton, styles.uploadButton)}
            aria-busy={historyImport.busy}
            aria-label={historyImport.busy ? t('historyImport') : undefined}
            disabled={disabled}
            onClick={() => inputRef.current?.click()}
          >
            {progress ? (
              <IconLoadingOutline16 />
            ) : (
              <>
                <IconUploadOutline14 />
                {t('upload')}
              </>
            )}
          </Button>
          <input
            ref={inputRef}
            type="file"
            accept=".zip,application/zip,application/x-zip-compressed"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) {
                historyImport.select(file)
              }
            }}
          />
          {progress?.total !== undefined && (
            <div className={styles.importProgress}>
              <div
                className={styles.importTrack}
                role="progressbar"
                aria-label={t('historyImport')}
                aria-valuemin={0}
                aria-valuemax={progress.total}
                aria-valuenow={progress.processed}
              >
                <span
                  style={{
                    width: `${progress.total ? (progress.processed / progress.total) * 100 : 0}%`,
                  }}
                />
              </div>
              <span>
                {progress.processed} / {progress.total}
              </span>
            </div>
          )}
        </>
      }
    />
  )
}

/** 将全部会话及图片导出为 ZIP 文件并下载 */
const ExportHistory = ({ disabled }: { disabled: boolean }) => {
  const t = useTranslate()
  const empty = useChatStore((state) => state.sessions.length === 0)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<Status>(null)

  const onExport = async () => {
    setBusy(true)
    setStatus(null)
    try {
      const { name, blob } = await exportHistory()
      const result = await shareFile(blob, name)
      if (result === 'shared' || result === 'canceled') {
        return
      }
      if (result === 'failed') {
        throw new Error('history export failed')
      }
      // 浏览器不支持原生保存/分享时退回 <a download>。
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = name
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch (error) {
      setStatus(errorStatus('historyExportFailed', error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingCell
      label={t('exportAllLabel')}
      description={t('historyExportDescription')}
      status={status}
      action={
        <Button
          variant="outlined"
          size="m"
          className={styles.cellButton}
          disabled={disabled || busy || empty}
          onClick={() => void onExport()}
        >
          <IconDownloadOutline16 />
          {t('exportAllDownload')}
        </Button>
      }
    />
  )
}
