import { lazy, Suspense } from 'react'
import { ListTree, MessagesSquare } from 'lucide-react'
import { formatShortcut } from '@/lib/keyboard/shortcut-platform'
import { railShown, toggleRail, useApp, type RailTab } from '@/store/app-store'
import { IconButton } from '../shell/IconButton'

const ChatNavigator = lazy(() => import('./ChatNavigator'))
const SideChatPanel = lazy(() => import('./SideChatPanel'))

export const RAIL_TABS: { tab: RailTab; label: string; keys: string; icon: typeof ListTree }[] = [
  { tab: ':navigator', label: '네비게이터', keys: 'CmdOrCtrl+Shift+O', icon: ListTree },
  { tab: ':side-chat', label: '사이드 챗', keys: 'CmdOrCtrl+Shift+S', icon: MessagesSquare }
]

/** What the one rail on the right shows for the chat, in the dock or beside the page of the browser. */
export function RailPanel({ tab }: { tab: RailTab }) {
  return <Suspense fallback={null}>{tab === ':navigator' ? <ChatNavigator /> : <SideChatPanel />}</Suspense>
}

/** For the header of a chat. */
export function RailButtons() {
  const shown = useApp((state) => RAIL_TABS.find(({ tab }) => railShown(state, tab))?.tab)
  return RAIL_TABS.map(({ tab, label, keys, icon: Icon }) => (
    <IconButton key={tab} label={`${label}  ${formatShortcut(keys)}`} side="bottom" aria-pressed={shown === tab}
      className="aria-pressed:bg-accent aria-pressed:text-accent-foreground" onClick={() => toggleRail(tab)}>
      <Icon />
    </IconButton>
  ))
}
