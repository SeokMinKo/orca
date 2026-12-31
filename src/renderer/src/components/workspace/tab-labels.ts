import { Files, GitCompare, MessageSquare, SquareTerminal, type LucideIcon } from 'lucide-react'
import type { Tab } from '@/store/app-store'
import { t } from '@/lib/i18n'

export const TAB_LABELS: { tab: Tab; label: string; icon: LucideIcon }[] = [
  { tab: 'chat', label: t('Chat'), icon: MessageSquare },
  { tab: 'terminal', label: t('Terminal'), icon: SquareTerminal },
  { tab: 'files', label: t('Files'), icon: Files },
  { tab: 'changes', label: t('Changes'), icon: GitCompare }
]
