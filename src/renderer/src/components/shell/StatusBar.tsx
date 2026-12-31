import { Bot as BotIcon, Cpu, GitBranch, TriangleAlert } from 'lucide-react'
import { AnsiText } from '@/lib/ansi'
import { baseName, compact, dollars } from '@/lib/format'
import type { ThreadUsage } from '@/lib/ipc'
import { perfDetails, perfLabels } from '@/lib/perf'
import { activePlace, isUsable, usePerfMetrics } from '@/lib/status-line'
import { reasonText } from '@/lib/reasons'
import { goTo, preferredAgent, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { FullAccessBadge } from '../chat/AgentPicker'

/** Only numbers the CLI reported; what it left out is left out here too. */
function Measured({ usage, current }: { usage: ThreadUsage; current: boolean }) {
  const { contextPercent: percent, contextTokens: used, contextWindow: size } = usage.last
  const context = [
    percent === null ? null : `${percent}%`,
    used === null ? null : size === null ? `${compact(used)} tokens` : `${compact(used)} / ${compact(size)}`
  ].filter((part) => part !== null)
  const partial = usage.repliesWithCost < usage.replies
  return (
    <>
      {current && context.length > 0 ? <span title={t('Context window in use after the latest reply')}>{t`Context ${context.join(' · ')}`}</span> : null}
      {(!current || context.length === 0) && (usage.inputTokens !== null || usage.outputTokens !== null) ? (
        <span title={t('Tokens of this chat, as the CLI reported them')}>
          {[[usage.inputTokens, 'in'], [usage.outputTokens, 'out']].filter(([n]) => n !== null).map(([n, what]) => `${compact(n as number)} ${what}`).join(' · ')}
        </span>
      ) : null}
      {usage.costUsd !== null ? (
        <span title={partial ? t`Only ${usage.repliesWithCost} of ${usage.replies} replies reported a cost` : t('Cost of this chat, as the CLI reported it')}>
          {dollars(usage.costUsd)}{partial ? '+' : ''}
        </span>
      ) : null}
    </>
  )
}

/** How fast the latest turn was and what it had cached; a dash is a number nobody measured. */
function Speed({ threadId, workspace }: { threadId: number; workspace: string | null }) {
  const { showPrefillTps, showDecodeTps, showCacheHit } = useApp((state) => state.settings)
  const metrics = usePerfMetrics(threadId, workspace)
  const { prefill, decode, cache } = perfLabels(metrics)
  const shown = [showPrefillTps && prefill, showDecodeTps && decode, showCacheHit && cache].filter((label) => label !== false)
  if (shown.length === 0) return null
  return (
    // In a small window the names beside it give way first.
    <span data-testid="perf-metrics" className="min-w-0 shrink-[0.1] truncate tabular-nums" title={perfDetails(metrics)}>
      {shown.map((label) => <span key={label} className="mr-2.5 last:mr-0">{label}</span>)}
    </span>
  )
}

function DefaultStatus() {
  const state = useApp()
  const { agents, settings } = state
  const { slug, bot, open, chat } = activePlace(state)
  const agentId = chat?.agentId ?? bot?.agentId ?? preferredAgent(agents, settings.agentId)?.id
  const usage = chat?.threadId != null ? state.usage[chat.threadId] : null
  const last = usage?.last
  const model = last?.agentId === agentId && last?.model ? last.model : bot?.agentId === agentId ? bot?.model : null
  return (
    <div className="flex h-4 items-center gap-4 overflow-hidden whitespace-nowrap [&_svg]:size-3 [&_svg]:shrink-0">
      {agentId ? (
        <span className="flex min-w-0 items-center gap-1">
          <Cpu aria-hidden="true" />
          <span className="truncate">{agents?.find((agent) => agent.id === agentId)?.name ?? agentId}{model ? ` · ${model}` : ''}</span>
        </span>
      ) : null}
      {/* After a change of agent the old context says nothing about the next reply. */}
      {usage ? <Measured usage={usage} current={last?.agentId === agentId || last?.agentId === chat?.fallback?.to.agentId} /> : null}
      {chat?.threadId != null ? <Speed threadId={chat.threadId} workspace={open?.tree.path ?? null} /> : null}
      <span className="flex-1" />
      {slug !== null ? (
        <span className="flex min-w-0 items-center gap-1"><BotIcon aria-hidden="true" /><span className="truncate">{bot?.name ?? slug}</span></span>
      ) : null}
      {open ? (
        <span className="flex min-w-0 items-center gap-1" title={open.tree.path}>
          <GitBranch aria-hidden="true" />
          <span className="truncate">{open.repo.name} / {open.tree.branch ?? open.tree.head.slice(0, 8)}</span>
        </span>
      ) : bot?.workspace ? <span className="truncate" title={bot.workspace}>{baseName(bot.workspace)}</span> : null}
    </div>
  )
}

/** The strip below every page: the user's own status line, or else what the app knows by itself. */
export function StatusBar() {
  const line = useApp((state) => state.statusLine)
  const run = useApp((state) => state.statusLineRun)
  const fallback = useApp((state) => activePlace(state).chat?.fallback)
  const full = useApp((state) => {
    const { bot, chat } = activePlace(state)
    return (chat?.mode ?? bot?.mode) === 'full'
  })
  const trouble = !line?.config ? null : !line.approved ? t('Status line not approved') : run && !isUsable(run) ? t('Status line failed') : null
  const custom = line?.approved && isUsable(run)
  return (
    <footer aria-label={t('Status bar')}
      className="flex min-h-6 shrink-0 items-center gap-4 bg-shell-frame px-3 py-1 text-2xs leading-4 text-muted-foreground tabular-nums select-none">
      <div className="min-w-0 flex-1">{custom ? <AnsiText text={run.stdout} /> : <DefaultStatus />}</div>
      {/* The user's own line cannot hide it. */}
      {full ? <FullAccessBadge /> : null}
      {fallback ? (
        <span className="shrink-0 text-status-warning-text" title={t`${fallback.from} could not answer (${reasonText(fallback.category)})`}>
          {t`Fallback: ${fallback.from} → ${fallback.to.agentId}${fallback.to.model ? ` (${fallback.to.model})` : ''}`}
        </span>
      ) : null}
      {trouble ? (
        <button type="button" className="flex shrink-0 items-center gap-1 rounded text-status-warning-text outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onClick={() => {
            useApp.setState({ settingsSection: 'status' })
            goTo({ page: 'settings' })
          }}>
          <TriangleAlert className="size-3" aria-hidden="true" />
          {trouble}
        </button>
      ) : null}
    </footer>
  )
}
