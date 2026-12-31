import { useEffect } from 'react'
import { browser, type BrowserChatAgentPref, type BrowserPrefs } from '@/lib/browser'
import { call, type Agent, type Bot } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'

type Preferences = Omit<BrowserPrefs, 'zoom_by_origin'>
let writing = Promise.resolve()
const changes = new EventTarget()

export function usePreferences() {
  const prefs = useLoad('browser-prefs', browser.preferences)
  useEffect(() => {
    changes.addEventListener('change', prefs.reload)
    return () => changes.removeEventListener('change', prefs.reload)
  }, [prefs.reload])
  function save(patch: Partial<Preferences>) {
    const commit = async () => {
      const { bookmarks_bar_visible, chat_panel_width, default_chat_agent } = await browser.preferences()
      await browser.savePreferences({ bookmarks_bar_visible, chat_panel_width, default_chat_agent, ...patch })
      changes.dispatchEvent(new Event('change'))
    }
    writing = writing.then(commit, commit)
    return writing
  }
  return { ...prefs, save }
}

export function agentKey(agent?: BrowserChatAgentPref | null) {
  return agent ? agent.kind + ':' + agent.id : ''
}

export function usePageAgents() {
  const providers = useLoad('page-agents', () => call<Agent[]>('agents_list'))
  const bots = useLoad('page-bots', () => call<Bot[]>('bots_list'))
  const cli = (providers.data ?? []).map(({ id, name, path, error }) => ({
    pref: { kind: 'cli', id } as const, name, disabled: !path || !!error, bot: null
  }))
  const profiles = (bots.data ?? []).map(bot => ({
    pref: { kind: 'bot', id: bot.slug } as const, name: bot.name, disabled: false, bot
  }))
  return { cli, profiles, all: [...cli, ...profiles], error: providers.error || bots.error }
}

export function PageAgentSelect({ agents, value, select }: {
  agents: ReturnType<typeof usePageAgents>
  value: string
  select: (agent: BrowserChatAgentPref | null) => void
}) {
  return <select aria-label={t('Page agent')} className="h-7 min-w-0 flex-1 rounded-md border border-input bg-background px-2 text-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/60"
    value={value} onChange={e => select(agents.all.find(a => agentKey(a.pref) === e.target.value)?.pref ?? null)}>
    <option value="">{t('Choose an agent')}</option>
    {([['CLI providers', agents.cli], ['Bots', agents.profiles]] as const).map(([label, list]) =>
      <optgroup key={label} label={label}>{list.map(({ pref, name, disabled }) =>
        <option key={pref.id} disabled={disabled} value={agentKey(pref)}>{name}{disabled ? t(' (unavailable)') : ''}</option>)}</optgroup>)}
  </select>
}
