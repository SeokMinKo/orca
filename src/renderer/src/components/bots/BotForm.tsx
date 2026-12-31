import { useId, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { errorText, log, type AgentSettings, type BotMeta, type ModelTarget } from '@/lib/ipc'
import { local } from '@/lib/local'
import { preferredAgent, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { AgentPicker, FullAccessBadge, ModePicker } from '../chat/AgentPicker'
import { EffortSelect, useAgentSettings } from '../chat/ModelEffort'
import { ErrorNote, Field, IconButton } from '../shell/common'

type SettingsOf = (agent: string) => AgentSettings | undefined
const MAX_FALLBACKS = 8

/** Any name is fine. The suggestions come from files on this computer, read when the field is first used. */
function ModelInput({ label, agentId, bot, value, inherited, onChange }: {
  label: string
  agentId: string
  bot: string | null
  value: string
  inherited?: string | null
  onChange: (model: string) => void
}) {
  const id = useId()
  const asked = useRef(false)
  const [found, setFound] = useState<{ names: { model: string; source: string }[]; note: string } | null>(null)
  const look = (): void => {
    if (asked.current || !agentId) return
    asked.current = true
    local.models(agentId, bot).then(({ models, warnings }) => setFound({
      names: models,
      note: models.length > 0 ? t('Suggestions are not checked with the provider.') : (warnings[0]?.reason ?? t('No suggestions. Type a model name.'))
    }), (error) => {
      asked.current = false
      log('warn', 'models_not_listed', { agent: agentId, reason: errorText(error) })
      setFound({ names: [], note: t`No suggestions: ${errorText(error)}` })
    })
  }
  return (
    <span className="grid min-w-24 flex-1 gap-0.5">
      <Input
        aria-label={label}
        aria-describedby={found ? `${id}-note` : undefined}
        list={`${id}-names`}
        value={value}
        maxLength={128}
        placeholder={inherited ? `기본값 (${inherited})` : t('Default model')}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        className="h-8 font-mono text-xs"
        onFocus={look}
        onChange={(e) => onChange(e.target.value)}
      />
      <datalist id={`${id}-names`}>
        {found?.names.map(({ model, source }) => <option key={model} value={model}>{t`${source}, not verified`}</option>)}
      </datalist>
      {found ? <span id={`${id}-note`} role="status" className="text-2xs text-muted-foreground">{found.note}</span> : null}
    </span>
  )
}

/** Agent, model and effort. A model belongs to its agent, so a new agent starts without one. */
function Target({ name, value, bot, settingsOf, onChange }: { name: string; value: ModelTarget; bot: string | null; settingsOf: SettingsOf; onChange: (next: ModelTarget) => void }) {
  const settings = settingsOf(value.agentId)
  return (
    <>
      <AgentPicker size="sm" label={t`${name} agent`} value={value.agentId} onChange={(agentId) => onChange({ agentId, model: null, effort: null })} />
      <ModelInput key={value.agentId} label={t`${name} model`} agentId={value.agentId} bot={bot} value={value.model ?? ''} inherited={settings?.model}
        onChange={(model) => onChange({ ...value, model: model.trim() || null })} />
      <EffortSelect label={t`${name} effort`} settings={settings} value={value.effort ?? null} inherited={settings?.effort}
        onChange={(effort) => onChange({ ...value, effort })} />
    </>
  )
}

function Fallbacks({ value, bot, settingsOf, onChange }: { value: ModelTarget[]; bot: string | null; settingsOf: SettingsOf; onChange: (next: ModelTarget[]) => void }) {
  const swap = (index: number, other: number): void =>
    onChange(value.map((target, i) => (i === index ? value[other] : i === other ? value[index] : target)))
  const add = (): void => {
    const { agents, settings } = useApp.getState()
    onChange([...value, { agentId: preferredAgent(agents, settings.agentId)?.id ?? '', model: null, effort: null }])
  }
  return (
    <section aria-label={t('Fallback models')} className="grid gap-1.5 text-sm">
      <h3 className="font-medium">{t('Fallback models')}</h3>
      <p className="text-xs text-muted-foreground">
        {t('Tried in this order when the agent above is missing, signed out, out of quota or not answering.')}
      </p>
      <ol className="grid gap-1.5">
        {value.map((target, index) => (
          <li key={index} className="flex flex-wrap items-center gap-1.5 *:data-[slot=select-trigger]:max-w-36">
            <Target
              name={t`Fallback ${index + 1}`}
              bot={bot}
              settingsOf={settingsOf}
              value={target}
              onChange={(next) => onChange(value.map((old, i) => (i === index ? next : old)))}
            />
            <IconButton label={t`Move fallback ${index + 1} up`} disabled={index === 0} onClick={() => swap(index, index - 1)}>
              <ArrowUp />
            </IconButton>
            <IconButton label={t`Move fallback ${index + 1} down`} disabled={index === value.length - 1} onClick={() => swap(index, index + 1)}>
              <ArrowDown />
            </IconButton>
            <IconButton label={t`Remove fallback ${index + 1}`} onClick={() => onChange(value.filter((_, i) => i !== index))}>
              <Trash2 />
            </IconButton>
          </li>
        ))}
      </ol>
      <Button type="button" size="xs" variant="outline" className="justify-self-start" disabled={value.length >= MAX_FALLBACKS} onClick={add}>
        <Plus />
        {t('Add fallback')}
      </Button>
    </section>
  )
}

/** `set` is for fields that only some forms have. `bot` is the bot that exists already, whose account the suggestions follow. */
export function useBotForm(initial: BotMeta, bot: string | null = null): { meta: BotMeta; set: (patch: Partial<BotMeta>) => void; fields: React.ReactNode } {
  const [meta, setMeta] = useState(initial)
  const agents = useAgentSettings()
  const set = (patch: Partial<BotMeta>): void => setMeta((old) => ({ ...old, ...patch }))
  return {
    meta,
    set,
    fields: (
      <>
        <Field label={t('Name')}>
          <Input autoFocus value={meta.name} maxLength={60} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label={t('What it does')}>
          <Input value={meta.description} maxLength={200} onChange={(e) => set({ description: e.target.value })} />
        </Field>
        <section aria-label={t('Agent')} className="grid gap-1.5 text-sm">
          <h3 className="font-medium">{t('Agent')}</h3>
          <div className="flex flex-wrap items-center gap-1.5 *:data-[slot=select-trigger]:max-w-48">
            <Target name={t('Primary')} bot={bot} settingsOf={agents.of} value={meta} onChange={({ agentId, model, effort }) => set({ agentId, model, effort })} />
          </div>
          {agents.error && <ErrorNote retry={agents.reload}>{agents.error}</ErrorNote>}
        </section>
        <Fallbacks bot={bot} settingsOf={agents.of} value={meta.fallbackModels ?? []} onChange={(fallbackModels) => set({ fallbackModels })} />
        <Field label={t('Access')} action={meta.mode === 'full' ? <FullAccessBadge /> : null}
          hint={meta.mode === 'full' ? t('Also when a schedule or another bot starts it, without anybody watching.') : undefined}>
          <ModePicker size="sm" value={meta.mode} onChange={(mode) => set({ mode })} />
        </Field>
      </>
    )
  }
}
