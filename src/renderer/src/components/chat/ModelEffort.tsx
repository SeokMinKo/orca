import { useEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { errorText, log, type AgentSettings, type ModelTarget } from '@/lib/ipc'
import { local } from '@/lib/local'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'
import { Floating } from '../shell/Floating'

export const NO_EFFORT = '미지원 (기본값)'
const PROVIDER = '프로바이더 기본'
const CUSTOM = ' custom'
const field = 'h-7 min-w-0 rounded-md border border-input bg-background px-1.5 text-xs outline-none focus-visible:border-ring disabled:cursor-not-allowed disabled:opacity-50'

export type Choice = Pick<ModelTarget, 'model' | 'effort'>

const shown = new Set<() => Promise<void>>()
/** Everything on screen that inherits these follows. */
export async function saveAgentDefaults(agent: string, { model, effort }: { model: string | null; effort: string | null }): Promise<void> {
  await local.saveAgentDefaults(agent, model, effort)
  await Promise.all([...shown].map((reload) => reload()))
}

/** What every agent takes and is set to, by agent. */
export function useAgentSettings(): { of: (agent: string) => AgentSettings | undefined; all: AgentSettings[]; error: string | null; reload: () => Promise<void> } {
  const { data, error, reload } = useLoad('agent-settings', () => local.agentSettings())
  useEffect(() => {
    shown.add(reload)
    return () => void shown.delete(reload)
  }, [reload])
  const all = Array.isArray(data) ? data : []
  return { all, error, reload, of: (agent) => all.find(({ agentId }) => agentId === agent) }
}

/** As the core checks it. A chat that does not exist yet has nobody else to ask. */
export function checkModel(model: string): void {
  if (!/^(?!-)[A-Za-z0-9._:/@-]{1,128}$/.test(model) || model.split('/').includes('..')) throw new Error(`"${model}" is not a model name`)
}

/** Only what this agent's CLI knows. Also shows an effort it was given before and does not take. */
export function EffortSelect({ label, settings, value, inherited, disabled, onChange }: {
  label: string
  settings: AgentSettings | undefined
  value: string | null
  /** What applies without a choice here. */
  inherited?: string | null
  disabled?: boolean
  onChange: (effort: string | null) => void
}) {
  const none = settings?.supportsEffort === false
  const efforts = settings?.supportedEfforts ?? []
  return (
    <select aria-label={label} className={field} disabled={disabled || none || !settings} value={none ? '' : value ?? ''}
      title={none ? t`${settings.name} has no effort setting` : undefined}
      onChange={(event) => onChange(event.target.value || null)}>
      <option value="">{none ? NO_EFFORT : inherited && inherited !== 'default' ? `기본값 (${inherited})` : '기본값'}</option>
      {!none && inherited && inherited !== 'default' ? <option value="default">{PROVIDER}</option> : null}
      {none ? null : efforts.map((effort) => <option key={effort.value} value={effort.value} title={effort.description}>{effort.value}</option>)}
      {!none && value && value !== 'default' && !efforts.some((effort) => effort.value === value) ? <option value={value} disabled>{value} (미지원)</option> : null}
      {!none && value === 'default' && !(inherited && inherited !== 'default') ? <option value="default">{PROVIDER}</option> : null}
    </select>
  )
}

/** Model and effort of one agent. `save` gets both and may refuse; its reason shows here. */
export function ModelEffort({ name, agentId, bot, settings, value, inherited = {}, disabled, save }: {
  name: string
  agentId: string
  bot: string | null
  settings: AgentSettings | undefined
  value: Choice
  inherited?: Choice
  disabled?: boolean
  save: (next: { model: string | null; effort: string | null }) => Promise<unknown>
}) {
  const found = useLoad(`models:${agentId}:${bot}`, () => (agentId ? local.models(agentId, bot) : Promise.resolve(null)))
  const [typed, setTyped] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const names = [...new Set(found.data?.models?.map(({ model }) => model) ?? [])]
  const { model = null, effort = null } = value
  const change = async (next: Partial<{ model: string | null; effort: string | null }>): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await save({ model, effort, ...next })
      if ('model' in next) setTyped(null)
    } catch (e) {
      log('warn', 'model_not_saved', { agent: agentId, reason: errorText(e) })
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const off = disabled || busy
  return (
    <div className="grid min-w-0 gap-1">
      <div className="flex flex-wrap items-center gap-1.5">
        <select aria-label={t`${name} model`} className={`${field} max-w-56 flex-1`} disabled={off} value={typed === null ? model ?? '' : CUSTOM}
          onChange={(event) => (event.target.value === CUSTOM ? setTyped(model ?? '') : void change({ model: event.target.value || null }))}>
          <option value="">기본값 ({inherited.model ?? PROVIDER})</option>
          {names.map((one) => <option key={one} value={one}>{one}</option>)}
          {model && !names.includes(model) ? <option value={model}>{model}</option> : null}
          <option value={CUSTOM}>직접 입력…</option>
        </select>
        <EffortSelect label={t`${name} effort`} settings={settings} value={effort} inherited={inherited.effort} disabled={off}
          onChange={(next) => void change({ effort: next })} />
      </div>
      {typed === null ? null : (
        <div className="flex items-center gap-1.5">
          <Input density="compact" autoFocus aria-label={t`${name} custom model`} aria-invalid={!!error} value={typed} maxLength={200} placeholder="provider/model"
            spellCheck={false} autoCapitalize="off" autoCorrect="off" className="font-mono" disabled={off}
            onChange={(event) => setTyped(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              void change({ model: typed || null })
            }} />
          <Button type="button" size="xs" disabled={off} onClick={() => void change({ model: typed || null })}>{t('Apply')}</Button>
          <Button type="button" size="xs" variant="ghost" disabled={off} onClick={() => { setTyped(null); setError('') }}>{t('Cancel')}</Button>
        </div>
      )}
      {error ? <p role="alert" className="text-xs break-words text-destructive">{error}</p> : null}
      {found.error ? <p role="status" className="text-2xs text-muted-foreground">{t`No suggestions: ${found.error}`}</p> : null}
    </div>
  )
}

/** The same for a composer: a button that says what applies, and the choice behind it. */
export function ModelPicker({ locked, ...props }: Omit<Parameters<typeof ModelEffort>[0], 'name' | 'disabled'> & { locked?: string }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (locked) setOpen(false)
  }, [locked])
  const trigger = useRef<HTMLButtonElement>(null)
  const { value, inherited, settings } = props
  const effort = settings?.supportsEffort === false ? null : value.effort ?? inherited?.effort
  const model = value.model ?? inherited?.model
  return (
    <span title={locked}>
      <Button ref={trigger} type="button" size="xs" variant="outline" className="h-7 max-w-44 font-normal" aria-label={t('Model and effort')} aria-haspopup="dialog"
        aria-expanded={open && !locked} disabled={!!locked || !props.agentId} onClick={() => setOpen(!open)}>
        <span className="truncate">{model ?? t('Default model')}{effort && effort !== 'default' ? ` · ${effort}` : ''}</span>
        <ChevronDown className="opacity-50" />
      </Button>
      {open && !locked ? (
        <Floating anchor={trigger} label={t('Model and effort')} width={340} onClose={() => setOpen(false)}>
          <div className="grid gap-1.5 p-2">
            <p className="text-2xs text-muted-foreground">{t('For this chat only.')} {settings?.name ?? props.agentId}{t("'s defaults are in Settings.")}</p>
            <ModelEffort key={props.agentId} name="Chat" {...props} />
          </div>
        </Floating>
      ) : null}
    </span>
  )
}
