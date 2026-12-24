import { useState } from 'react'
import { Input } from '@/components/ui/input'
import type { BotMeta } from '@/lib/ipc'
import { AgentPicker, ModePicker } from '../chat/AgentPicker'
import { Field } from '../shell/common'

export function useBotForm(initial: BotMeta): { meta: BotMeta; fields: React.ReactNode } {
  const [meta, setMeta] = useState(initial)
  const set = (patch: Partial<BotMeta>): void => setMeta((old) => ({ ...old, ...patch }))
  return {
    meta,
    fields: (
      <>
        <Field label="Name">
          <Input autoFocus value={meta.name} maxLength={60} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="What it does">
          <Input value={meta.description} maxLength={200} onChange={(e) => set({ description: e.target.value })} />
        </Field>
        <div className="flex gap-4">
          <Field label="Agent">
            <AgentPicker size="sm" value={meta.agentId} onChange={(agentId) => set({ agentId })} />
          </Field>
          <Field label="Access">
            <ModePicker size="sm" value={meta.mode} onChange={(mode) => set({ mode })} />
          </Field>
        </div>
      </>
    )
  }
}
