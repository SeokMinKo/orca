import { useState } from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { BotMeta, ModelTarget } from '@/lib/ipc'
import { preferredAgent, useApp } from '@/store/app-store'
import { AgentPicker, FullAccessBadge, ModePicker } from '../chat/AgentPicker'
import { Field, IconButton } from '../shell/common'

const EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max']
const DEFAULT = 'default'
const MAX_FALLBACKS = 8

/** Agent, model and effort. A model belongs to its agent, so a new agent starts without one. */
function Target({ name, value, onChange }: { name: string; value: ModelTarget; onChange: (next: ModelTarget) => void }) {
  return (
    <>
      <AgentPicker size="sm" label={`${name} agent`} value={value.agentId} onChange={(agentId) => onChange({ agentId, model: null, effort: null })} />
      <Input
        aria-label={`${name} model`}
        value={value.model ?? ''}
        maxLength={128}
        placeholder="Default model"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        className="h-8 min-w-24 flex-1 font-mono text-xs"
        onChange={(e) => onChange({ ...value, model: e.target.value.trim() || null })}
      />
      <Select value={value.effort ?? DEFAULT} onValueChange={(effort) => onChange({ ...value, effort: effort === DEFAULT ? null : effort })}>
        <SelectTrigger size="sm" aria-label={`${name} effort`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={DEFAULT}>Default effort</SelectItem>
          {EFFORTS.map((effort) => (
            <SelectItem key={effort} value={effort}>
              {effort}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </>
  )
}

function Fallbacks({ value, onChange }: { value: ModelTarget[]; onChange: (next: ModelTarget[]) => void }) {
  const swap = (index: number, other: number): void =>
    onChange(value.map((target, i) => (i === index ? value[other] : i === other ? value[index] : target)))
  const add = (): void => {
    const { agents, settings } = useApp.getState()
    onChange([...value, { agentId: preferredAgent(agents, settings.agentId)?.id ?? '', model: null, effort: null }])
  }
  return (
    <section aria-label="Fallback models" className="grid gap-1.5 text-sm">
      <h3 className="font-medium">Fallback models</h3>
      <p className="text-xs text-muted-foreground">
        Tried in this order when the agent above is missing, signed out, out of quota or not answering.
      </p>
      <ol className="grid gap-1.5">
        {value.map((target, index) => (
          <li key={index} className="flex items-center gap-1.5 *:data-[slot=select-trigger]:max-w-36">
            <Target
              name={`Fallback ${index + 1}`}
              value={target}
              onChange={(next) => onChange(value.map((old, i) => (i === index ? next : old)))}
            />
            <IconButton label={`Move fallback ${index + 1} up`} disabled={index === 0} onClick={() => swap(index, index - 1)}>
              <ArrowUp />
            </IconButton>
            <IconButton label={`Move fallback ${index + 1} down`} disabled={index === value.length - 1} onClick={() => swap(index, index + 1)}>
              <ArrowDown />
            </IconButton>
            <IconButton label={`Remove fallback ${index + 1}`} onClick={() => onChange(value.filter((_, i) => i !== index))}>
              <Trash2 />
            </IconButton>
          </li>
        ))}
      </ol>
      <Button type="button" size="xs" variant="outline" className="justify-self-start" disabled={value.length >= MAX_FALLBACKS} onClick={add}>
        <Plus />
        Add fallback
      </Button>
    </section>
  )
}

/** `set` is for fields that only some forms have. */
export function useBotForm(initial: BotMeta): { meta: BotMeta; set: (patch: Partial<BotMeta>) => void; fields: React.ReactNode } {
  const [meta, setMeta] = useState(initial)
  const set = (patch: Partial<BotMeta>): void => setMeta((old) => ({ ...old, ...patch }))
  return {
    meta,
    set,
    fields: (
      <>
        <Field label="Name">
          <Input autoFocus value={meta.name} maxLength={60} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="What it does">
          <Input value={meta.description} maxLength={200} onChange={(e) => set({ description: e.target.value })} />
        </Field>
        <section aria-label="Agent" className="grid gap-1.5 text-sm">
          <h3 className="font-medium">Agent</h3>
          <div className="flex items-center gap-1.5 *:data-[slot=select-trigger]:max-w-48">
            <Target name="Primary" value={meta} onChange={({ agentId, model, effort }) => set({ agentId, model, effort })} />
          </div>
        </section>
        <Fallbacks value={meta.fallbackModels ?? []} onChange={(fallbackModels) => set({ fallbackModels })} />
        <Field label="Access" action={meta.mode === 'full' ? <FullAccessBadge /> : null}
          hint={meta.mode === 'full' ? 'Also when a schedule or another bot starts it, without anybody watching.' : undefined}>
          <ModePicker size="sm" value={meta.mode} onChange={(mode) => set({ mode })} />
        </Field>
      </>
    )
  }
}
