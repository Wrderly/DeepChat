import clsx from 'clsx'
import { useTranslate } from '../../i18n/index.js'
import { getVisibleMessages } from '../../services/chat/branches.js'
import { useStreamMetric } from '../../services/chat/streamMetrics.js'
import type { Session } from '../../services/chat/types.js'
import {
  contextUsage,
  formatCacheHitRate,
  formatPercent,
  formatTokens,
  sumUsage,
} from '../../services/chat/usage.js'
import { resolveContextWindow, sessionModelRef } from '../../services/providers/select.js'
import styles from './UsageBar.module.css'

/** 输入框下沿的状态栏：生成速度、累计用量与缓存命中、上下文占用。 */
export const UsageBar = ({ session }: { session: Session }) => {
  const t = useTranslate()
  const metric = useStreamMetric(session.id)
  const visible = getVisibleMessages(session)
  const totals = sumUsage(session)
  const contextWindow = resolveContextWindow(sessionModelRef(session))
  const last = visible.at(-1)
  const liveOutput =
    metric?.running && last?.role === 'assistant' && last.usage
      ? Math.max(0, metric.outputTokens - last.usage.output_tokens)
      : 0
  const displayTotal = totals.total + liveOutput
  const context = contextUsage(session, contextWindow, metric?.outputTokens ?? 0)
  const hasUsage = visible.some(
    (message) => message.role === 'assistant' && message.usage !== undefined
  )

  const tps = metric?.tps ?? null
  const speedText =
    tps === null ? `— ${t('usageBarTokPerSec')}` : `${Math.round(tps)} ${t('usageBarTokPerSec')}`
  const usageText =
    hasUsage || visible.length === 0
      ? `${formatTokens(displayTotal)} ${t('usageBarTok')}`
      : t('usageBarNoUsage')
  const rateText = formatCacheHitRate(totals.cacheHitRate)
  const cacheText =
    rateText && (totals.cacheRead > 0 || totals.cacheWrite > 0)
      ? `${t('usageBarCacheHit')} ${rateText}`
      : null
  const percentText = formatPercent(context.percent)
  const danger = context.percent >= 90
  const barWidth = context.percent > 0 ? `max(2px, ${context.percent}%)` : '0%'
  const tooltip = [
    `${t('usageBarSpeed')} ${speedText}`,
    `${t('usageBarTotal')} ${formatTokens(displayTotal)} ${t('usageBarTok')}`,
    `${t('usageBarInput')} ${formatTokens(totals.input)} · ${t('usageBarCacheWrite')} ${formatTokens(totals.cacheWrite)} · ${t('usageBarCacheRead')} ${formatTokens(totals.cacheRead)} · ${t('usageBarOutput')} ${formatTokens(totals.output + liveOutput)}`,
    `${t('usageBarContext')} ${t('usageBarContextDetail', {
      used: formatTokens(context.used),
      window: formatTokens(context.window),
    })}`,
    ...(context.estimated ? [t('usageBarEstimate')] : []),
    ...(danger ? [t('usageBarContextWarn')] : []),
  ].join('\n')

  return (
    <div
      className={clsx(styles.bar, danger && styles.danger)}
      role="group"
      aria-label={tooltip}
      title={tooltip}
    >
      <span className={styles.group}>
        <span className={styles.nums}>{speedText}</span>
      </span>
      <span className={styles.sep} aria-hidden="true">
        ·
      </span>
      <span className={styles.group}>
        <span className={styles.nums}>{usageText}</span>
        {cacheText ? (
          <>
            <span className={styles.sep} aria-hidden="true">
              ·
            </span>
            <span className={styles.nums}>{cacheText}</span>
          </>
        ) : null}
      </span>
      <span className={styles.sep} aria-hidden="true">
        ·
      </span>
      <span className={styles.group}>
        <span className={styles.track} aria-hidden="true">
          <span className={styles.fill} style={{ width: barWidth }} />
        </span>
        <span className={styles.nums}>{percentText}</span>
      </span>
    </div>
  )
}
