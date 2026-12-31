import { useEffect, useState, type ReactNode } from 'react'
import { Brain, Check, ChevronRight, Minus, X } from 'lucide-react'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { spent } from '@/lib/format'
import { t } from '@/lib/i18n'
import type { Message } from '@/lib/ipc'
import { inOrder, type Work } from '@/lib/progress'

type Props = {
  message: Message
  /** Shortens the paths inside the workspace. */
  short: (text: string) => string
  text: (text: string, key: number) => ReactNode
  mark: (text: string) => ReactNode
}

const NAMES: Record<string, string> = {
  read: 'Read file', edit: 'Edit file', multiedit: 'Edit file', patch: 'Edit file', apply_patch: 'Edit file', file_change: 'Edit file', write: 'Write file',
  bash: 'Run command', shell: 'Run command', powershell: 'Run command', command_execution: 'Run command', grep: 'Search files', glob: 'Search files', list: 'Search files', ls: 'Search files',
  webfetch: 'Open page', websearch: 'Search the web', web_search: 'Search the web', task: 'Ask a helper', agent: 'Ask a helper', subagent: 'Ask a helper', todowrite: 'Update to-do list'
}
const nameOf = (name: string): string => (NAMES[name.toLowerCase()] ? t(NAMES[name.toLowerCase()]!) : name)

/** Texts, thoughts and tool calls in the order they came. The work is open while it goes on and folds up after. */
export function Progress({ message, short, text, mark }: Props) {
  const running = message.status === 'running'
  const parts = inOrder(message)
  return parts.map((part, index) =>
    typeof part === 'string' ? text(part, index)
      : <WorkGroup key={index} work={part} open={running && index === parts.length - 1} running={running} short={short} mark={mark} />)
}

function WorkGroup({ work, open, running, short, mark }: { work: Work[]; open: boolean; running: boolean } & Pick<Props, 'short' | 'mark'>) {
  // What the user opened or closed stays so.
  const [chosen, setChosen] = useState<boolean>()
  const shown = chosen ?? open
  const calls = work.flatMap((one) => ('call' in one ? [one.call] : []))
  const failed = calls.filter((call) => call.status === 'failed').length
  const thought = work.reduce((sum, one) => sum + ('ms' in one ? one.ms ?? 0 : 0), 0)
  const label = [
    calls.length === 1 ? `${nameOf(calls[0]!.name)} ${short(calls[0]!.target)}`.trim() : calls.length > 1 ? t`${calls.length} actions` : null,
    thought >= 1000 || calls.length === 0 ? t`Thought for ${spent(thought)}` : null
  ].filter(Boolean).join(' · ')
  return (
    <div className="my-2 min-w-0 text-xs text-chat-foreground-faint">
      <button
        type="button"
        aria-expanded={shown}
        onClick={() => setChosen(!shown)}
        className="flex max-w-full items-center gap-1.5 rounded py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <ChevronRight className={`size-3 shrink-0 transition-transform ${shown ? 'rotate-90' : ''}`} aria-hidden="true" />
        <span className="min-w-0 truncate">{open ? t('Working') : mark(label)}</span>
        {failed > 0 ? <span className="shrink-0 text-destructive">{t`${failed} failed`}</span> : null}
      </button>
      {shown ? (
        <ol className="mt-1 ml-1.5 grid min-w-0 gap-1 border-l border-border pl-3">
          {work.map((one, index) => (
            <li key={index} className="min-w-0">
              {'call' in one ? <CallLine call={one.call} running={running} short={short} mark={mark} /> : <Thought work={one} running={running} mark={mark} />}
            </li>
          ))}
        </ol>
      ) : null}
    </div>
  )
}

function Line({ icon, children, detail }: { icon: ReactNode; children: ReactNode; detail?: ReactNode }) {
  const line = <>{icon}{children}</>
  if (!detail) return <div className="flex min-w-0 items-center gap-1.5 py-0.5">{line}</div>
  return (
    <details className="min-w-0">
      <summary className="flex min-w-0 cursor-pointer list-none items-center gap-1.5 rounded py-0.5 outline-none focus-visible:ring-2 focus-visible:ring-ring">{line}</summary>
      <div className="scrollbar-sleek my-1 max-h-60 overflow-auto rounded-md border bg-card p-2 whitespace-pre-wrap wrap-anywhere select-text">{detail}</div>
    </details>
  )
}

function CallLine({ call, running, short, mark }: { call: Extract<Work, { call: unknown }>['call']; running: boolean } & Pick<Props, 'short' | 'mark'>) {
  const going = call.status === 'running' || call.status === 'preparing'
  const [icon, state] = going
    ? running ? [<LoadingSpinner key="i" className="size-3.5 shrink-0" />, t('running')] : [<Minus key="i" className="size-3.5 shrink-0" />, t('stopped')]
    : call.status === 'failed' ? [<X key="i" className="size-3.5 shrink-0 text-destructive" />, t('failed')]
    : [<Check key="i" className="size-3.5 shrink-0 text-chat-foreground" />, t('succeeded')]
  return (
    <Line icon={icon} detail={call.output ? <span className="font-mono">{mark(`${call.target}\n\n${call.output}`)}</span> : undefined}>
      <span className="sr-only">{state}</span>
      <span className="shrink-0 font-medium text-chat-foreground">{mark(nameOf(call.name))}</span>
      <code className="min-w-0 truncate" title={call.target}>{mark(short(call.target))}</code>
      <span className="shrink-0 tabular-nums">
        {going ? running && call.startedAt ? <Ticking since={call.startedAt} /> : state
          : call.status === 'failed' ? <span className="text-destructive">{state}</span> : call.durationMs != null && call.durationMs >= 1000 ? spent(call.durationMs) : null}
      </span>
    </Line>
  )
}

function Thought({ work, running, mark }: { work: Extract<Work, { thinking: string }>; running: boolean } & Pick<Props, 'mark'>) {
  const going = running && work.ms === undefined
  return (
    <Line icon={going ? <LoadingSpinner className="size-3.5 shrink-0" /> : <Brain className="size-3.5 shrink-0" aria-hidden="true" />} detail={work.thinking.trim() ? mark(work.thinking.trim()) : undefined}>
      <span>{going ? t('Thinking') : t`Thought for ${spent(work.ms ?? 0)}`}</span>
      {going ? <Ticking since={work.at} /> : null}
    </Line>
  )
}

function Ticking({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return <span className="tabular-nums" aria-hidden="true">{spent(Math.max(0, now - since))}</span>
}
