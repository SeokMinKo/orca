import { useState } from 'react'
import { ArrowDown, ArrowUp } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { groupChat, type GroupAccess, type GroupList, type GroupRoom, type GroupRuleChoice, type GroupRules, type GroupState } from '@/lib/group-chat'
import { t } from '@/lib/i18n'
import { errorText, type Bot } from '@/lib/ipc'
import { Field, FormDialog, IconButton } from '../shell/common'

const accessLabel = (access: GroupAccess): string => (access === 'own' ? t("Each bot's own access") : t('Everyone reads only'))
const memoryLabel = (auto: boolean): string => (auto ? t('Conclusions are saved by themselves') : t('Only when I save it'))
const FOLLOW = 'default'

function Choice({ label, hint, value, options, danger, onChange }: {
  label: string; hint: string; value: string; options: [string, string][]; danger?: boolean; onChange: (value: string) => void
}) {
  return (
    <Field label={label} hint={hint}>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger size="sm" aria-label={label} className={danger ? 'border-destructive/40 bg-destructive/10 text-destructive' : undefined}><SelectValue /></SelectTrigger>
        <SelectContent>{options.map(([id, text]) => <SelectItem key={id} value={id}>{text}</SelectItem>)}</SelectContent>
      </Select>
    </Field>
  )
}

/** The three rules. With `base`, each may also follow the defaults. */
function RuleFields({ value, base, maxRounds, onChange }: {
  value: GroupRuleChoice; base?: GroupRules; maxRounds: number; onChange: (next: GroupRuleChoice) => void
}) {
  const [asking, setAsking] = useState(false)
  const follow = (text: string): [string, string][] => (base ? [[FOLLOW, t`Default (${text})`]] : [])
  const pick = <T,>(text: string, read: (text: string) => T): T | null => (text === FOLLOW ? null : read(text))
  const access = value.access ?? base?.access
  return (
    <>
      <Choice label={t('Rounds between bots')} hint={t`Bots stop by themselves after this many rounds. Each round costs up to one reply per bot. At most ${maxRounds}.`}
        value={value.rounds == null ? FOLLOW : String(value.rounds)}
        options={[...follow(t`${base?.rounds} rounds`), ...Array.from({ length: maxRounds }, (_, i): [string, string] => [String(i + 1), t`${i + 1} rounds`])]}
        onChange={(text) => onChange({ ...value, rounds: pick(text, Number) })} />
      <Choice label={t('Access in the group')} danger={access === 'own'}
        hint={t('Reading only keeps a bot from changing files because another bot said so. Hand work over as an item instead.')}
        value={value.access ?? FOLLOW}
        options={[...follow(base ? accessLabel(base.access) : ''), ['read', accessLabel('read')], ['own', accessLabel('own')]]}
        onChange={(text) => {
          const next = pick(text, (id) => id as GroupAccess)
          // Asked when it becomes true, also by going back to defaults that say so.
          if ((next ?? base?.access) === 'own' && access !== 'own') setAsking(true)
          else onChange({ ...value, access: next })
        }} />
      <Choice label={t('Memory of the bots')} hint={t('What is said in the group stays out of MEMORY.md until then.')}
        value={value.autoMemory == null ? FOLLOW : value.autoMemory ? 'auto' : 'manual'}
        options={[...follow(base ? memoryLabel(base.autoMemory) : ''), ['manual', memoryLabel(false)], ['auto', memoryLabel(true)]]}
        onChange={(text) => onChange({ ...value, autoMemory: pick(text, (id) => id === 'auto') })} />
      {asking ? (
        <FormDialog title={t("Use each bot's own access?")} destructive submit={t('Use their own access')}
          description={t('A bot with edit or full access can then change files during the conversation, also because of what another bot wrote. With full access there is no sandbox and no question.')}
          onClose={() => setAsking(false)} onSubmit={() => { setAsking(false); onChange({ ...value, access: 'own' }) }} />
      ) : null}
    </>
  )
}

export function GroupDefaultsDialog({ list, onClose, onSaved }: { list: GroupList; onClose: () => void; onSaved: () => void }) {
  const [rules, setRules] = useState<GroupRuleChoice>(list.defaults)
  const [error, setError] = useState<string | null>(null)
  return (
    <FormDialog title={t('Default rules of group chats')} description={t('They hold in every group chat that sets no rule of its own.')}
      submit={t('Save')} error={error} onClose={onClose}
      onSubmit={() => void groupChat.setDefaults(rules as GroupRules).then(() => { onSaved(); onClose() }, (e) => setError(errorText(e)))}>
      <RuleFields value={rules} maxRounds={list.maxRounds} onChange={setRules} />
    </FormDialog>
  )
}

/** Creates a group chat, or changes `room`. */
export function GroupDialog({ room, bots, list, onClose, onSaved, onDeleted }: {
  room?: GroupRoom; bots: Bot[]; list: GroupList; onClose: () => void; onSaved: (room: GroupRoom) => void; onDeleted?: () => void
}) {
  const [title, setTitle] = useState(room?.title ?? '')
  const [members, setMembers] = useState(room?.members.filter((slug) => bots.some((bot) => bot.slug === slug)) ?? [])
  const [rules, setRules] = useState<GroupRuleChoice>(room?.rules ?? {})
  const [error, setError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  // Chosen bots first, in the order they speak.
  const shown = [...members.map((slug) => bots.find((bot) => bot.slug === slug)!), ...bots.filter((bot) => !members.includes(bot.slug))]
  const move = (at: number, by: number): void => {
    const next = [...members]
    ;[next[at], next[at + by]] = [next[at + by], next[at]]
    setMembers(next)
  }
  const fail = (e: unknown): void => setError(errorText(e))
  if (deleting && room) {
    return (
      <FormDialog title={t`Delete ${room.title}?`} description={t('The whole conversation is deleted. The bots, their items and what is in their memory stay.')}
        submit={t('Delete')} destructive error={error} onClose={() => setDeleting(false)}
        onSubmit={() => void groupChat.remove(room.id).then(() => onDeleted?.(), fail)} />
    )
  }
  return (
    <FormDialog title={room ? t('Group chat settings') : t('New group chat')} submit={room ? t('Save') : t('Create')}
      description={t('Several bots answer in one conversation, one after another, so each reads what the ones before it said.')}
      disabled={!title.trim() || members.length < 2} error={error} onClose={onClose}
      extra={room ? <Button type="button" variant="ghost-destructive" className="mr-auto" onClick={() => setDeleting(true)}>{t('Delete')}</Button> : undefined}
      onSubmit={() => void groupChat.save({ ...(room && { id: room.id }), title: title.trim(), members, rules }).then(onSaved, fail)}>
      <Field label={t('Name')}><Input autoFocus value={title} maxLength={100} onChange={(event) => setTitle(event.target.value)} /></Field>
      <fieldset className="grid gap-1.5 text-sm">
        <legend className="mb-1.5 font-medium">{t('Bots, in the order they speak')}</legend>
        <ul className="scrollbar-sleek grid max-h-48 gap-1 overflow-y-auto">
          {shown.map((bot) => {
            const at = members.indexOf(bot.slug)
            return (
              <li key={bot.slug} className="flex min-h-7 items-center gap-2 rounded-md px-1">
                <label className="flex min-w-0 flex-1 items-center gap-2">
                  <Checkbox aria-label={bot.name} checked={at >= 0}
                    onCheckedChange={(on) => setMembers(on === true ? [...members, bot.slug] : members.filter((slug) => slug !== bot.slug))} />
                  <span className="shrink-0">{bot.name}</span>
                  <span className="min-w-0 truncate text-xs text-muted-foreground">{bot.description}</span>
                </label>
                {at >= 0 ? (
                  <>
                    <IconButton label={t`Move ${bot.name} up`} disabled={at === 0} onClick={() => move(at, -1)}><ArrowUp /></IconButton>
                    <IconButton label={t`Move ${bot.name} down`} disabled={at === members.length - 1} onClick={() => move(at, 1)}><ArrowDown /></IconButton>
                  </>
                ) : null}
              </li>
            )
          })}
        </ul>
        {members.length < 2 ? <p className="text-xs text-muted-foreground">{t('Choose at least two bots.')}</p> : null}
      </fieldset>
      <RuleFields value={rules} base={list.defaults} maxRounds={list.maxRounds} onChange={setRules} />
    </FormDialog>
  )
}

export function DiscussDialog({ state, bots, maxRounds, topic: initial, onClose, onStarted }: {
  state: GroupState; bots: Bot[]; maxRounds: number; topic: string; onClose: () => void; onStarted: () => void
}) {
  const [topic, setTopic] = useState(initial)
  const [rounds, setRounds] = useState(state.rules.rounds)
  const [speakers, setSpeakers] = useState(bots.map((bot) => bot.slug))
  const [concluder, setConcluder] = useState(bots.at(-1)?.slug ?? '')
  const [error, setError] = useState<string | null>(null)
  return (
    <FormDialog title={t('Start a discussion')} submit={t('Start')} disabled={!topic.trim() || speakers.length < 2 || !concluder} error={error} onClose={onClose}
      description={t('The bots exchange their views round by round, then one of them writes the conclusion. You can join in or stop them at any time.')}
      onSubmit={() => void groupChat.discuss(state.room.id, { topic: topic.trim(), rounds, bots: speakers, concluder }).then(onStarted, (e) => setError(errorText(e)))}>
      <Field label={t('Topic')}>
        <Textarea autoFocus value={topic} rows={3} onChange={(event) => setTopic(event.target.value)} />
      </Field>
      <fieldset className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
        <legend className="mb-1.5 font-medium">{t('Who takes part')}</legend>
        {bots.map((bot) => (
          <label key={bot.slug} className="flex items-center gap-2">
            <Checkbox aria-label={bot.name} checked={speakers.includes(bot.slug)}
              onCheckedChange={(on) => setSpeakers(bots.map(({ slug }) => slug).filter((slug) => (slug === bot.slug ? on === true : speakers.includes(slug))))} />
            {bot.name}
          </label>
        ))}
      </fieldset>
      <Field label={t('Rounds')}>
        <Select value={String(rounds)} onValueChange={(value) => setRounds(Number(value))}>
          <SelectTrigger size="sm" aria-label={t('Rounds')}><SelectValue /></SelectTrigger>
          <SelectContent>{Array.from({ length: maxRounds }, (_, i) => <SelectItem key={i} value={String(i + 1)}>{t`${i + 1} rounds`}</SelectItem>)}</SelectContent>
        </Select>
      </Field>
      <Field label={t('Who writes the conclusion')}>
        <Select value={concluder} onValueChange={setConcluder}>
          <SelectTrigger size="sm" aria-label={t('Who writes the conclusion')}><SelectValue /></SelectTrigger>
          <SelectContent>{bots.map((bot) => <SelectItem key={bot.slug} value={bot.slug}>{bot.name}</SelectItem>)}</SelectContent>
        </Select>
      </Field>
      <p role="status" className="text-xs text-muted-foreground">{t`This costs ${speakers.length * rounds + 1} replies in all.`}</p>
    </FormDialog>
  )
}
