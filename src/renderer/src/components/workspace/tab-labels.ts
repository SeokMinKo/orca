import { Files, GitCompare, MessageSquare, SquareTerminal, type LucideIcon } from 'lucide-react'
import type { Tab } from '@/store/app-store'

export const TAB_LABELS: { tab: Tab; label: string; icon: LucideIcon }[] = [
  { tab: 'chat', label: 'Chat', icon: MessageSquare },
  { tab: 'terminal', label: 'Terminal', icon: SquareTerminal },
  { tab: 'files', label: 'Files', icon: Files },
  { tab: 'changes', label: 'Changes', icon: GitCompare }
]
