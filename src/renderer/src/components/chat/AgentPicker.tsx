import { useEffect, useState } from 'react'
import { ShieldAlert } from 'lucide-react'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import type { AccessMode } from '@/lib/ipc'
import { installedAgents, useApp } from '@/store/app-store'
import { t } from '@/lib/i18n'
import { FormDialog } from '../shell/common'

const native = ['claude', 'codex', 'agy', 'antigravity', 'opencode']
/** The others have no permission controls of their own, so the app asks before they run. */
export const asksItself = (agent: string): boolean => native.includes(agent)

type Size = 'xs' | 'sm' | 'default'

export function AgentPicker({
  value,
  onChange,
  size = 'xs',
  label = 'Agent',
  disabled
}: {
  value: string
  onChange: (id: string) => void
  size?: Size
  label?: string
  disabled?: boolean
}) {
  const agents = useApp((state) => state.agents)
  const installed = installedAgents(agents)
  const known = installed.some((agent) => agent.id === value)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])
  return (
    <Select
      value={value}
      open={disabled ? false : open}
      onOpenChange={(next) => setOpen(disabled ? false : next)}
      onValueChange={(next) => {
        setOpen(false)
        onChange(next)
      }}
      disabled={disabled}
    >
      <SelectTrigger size={size} aria-label={label}>
        <SelectValue placeholder={t('Choose an agent')} />
      </SelectTrigger>
      <SelectContent>
        {installed.map((agent) => (
          <SelectItem key={agent.id} value={agent.id}>
            {agent.name}
          </SelectItem>
        ))}
        {value && !known ? (
          <SelectItem value={value} disabled>
            {agents?.find((agent) => agent.id === value)?.name ?? value} {t('(not installed)')}
          </SelectItem>
        ) : null}
      </SelectContent>
    </Select>
  )
}

/** How the picker below names each access. */
export function modeLabel(mode: AccessMode): string {
  return mode === 'full' ? t('Full access') : mode === 'edit' ? t('Workspace Edit') : mode === 'ask' ? t('Ask') : t('Read only')
}

/** Says what a reply was allowed to do when that differs from what the chat allows now. */
export function PastAccess({ then, now }: { then?: AccessMode | null; now: AccessMode }) {
  if (!then || then === now) return null
  return (
    <span className={then === 'full' ? 'text-destructive' : undefined} title={t('What this reply was allowed to do; the chat is set to something else now')}>
      {modeLabel(then)}
    </span>
  )
}

/** Marks a form that is about to give something full access. */
export function FullAccessBadge() {
  return (
    <span title={t('No sandbox and no questions: this agent can use every file and command your account can')}
      className="inline-flex shrink-0 items-center gap-1 rounded-md bg-destructive/10 px-1.5 py-0.5 text-2xs font-medium text-destructive">
      <ShieldAlert className="size-3" aria-hidden="true" />
      {t('Full access')}
    </span>
  )
}

/** Passes a chosen mode on, but full access only once the user agreed to it. */
export function useModeChoice(onChange: (mode: AccessMode) => void): { choose: (mode: AccessMode) => void; dialog: React.ReactNode } {
  const [asking, setAsking] = useState(false)
  return {
    choose: (mode) => (mode === 'full' ? setAsking(true) : onChange(mode)),
    dialog: asking ? (
      <FormDialog
        title={t('Allow full access?')}
        description={t('The agent runs without a sandbox and without asking. It can run any command, use the network, and read, change or delete every file your account can reach, not only this workspace.')}
        submit={t('Allow full access')}
        destructive
        onClose={() => setAsking(false)}
        onSubmit={() => {
          setAsking(false)
          onChange('full')
        }}
      >
        <p className="text-xs text-muted-foreground">{t('It stays on until you choose another access. Use it only for work and content you trust.')}</p>
      </FormDialog>
    ) : null
  }
}

export function ModePicker({
  value,
  onChange,
  size = 'xs',
  disabled,
  offerFull = true
}: {
  value: AccessMode
  onChange: (mode: AccessMode) => void
  size?: Size
  disabled?: boolean
  /** Off where the choice would become a default. */
  offerFull?: boolean
}) {
  const { choose, dialog } = useModeChoice(onChange)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])
  return (
    <>
      <Select
        value={value}
        open={disabled ? false : open}
        onOpenChange={(next) => setOpen(disabled ? false : next)}
        onValueChange={(mode) => {
          setOpen(false)
          choose(mode as AccessMode)
        }}
        disabled={disabled}
      >
        <SelectTrigger size={size} aria-label={t('Access')} title={value === 'full' ? t('No sandbox and no questions: this agent can use every file and command your account can') : undefined}
          className={value === 'full' ? 'border-destructive/40 bg-destructive/10 font-medium text-destructive' : undefined}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="read" description={t('The agent reads and answers')}>
            {t('Read only')}
          </SelectItem>
          <SelectItem value="ask" description={t('Review a plan before allowing edits')}>{t('Ask')}</SelectItem>
          <SelectItem value="edit" description={t('The agent may also change files')}>
            {t('Workspace Edit')}
          </SelectItem>
          {offerFull ? (
            <SelectItem value="full" description={t('No sandbox and no questions, on this whole computer')}>
              {t('Full access')}
            </SelectItem>
          ) : null}
        </SelectContent>
      </Select>
      {dialog}
    </>
  )
}
