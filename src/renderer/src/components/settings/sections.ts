import { Activity, Bell, Bot, Globe, KeyRound, Monitor, Palette, PanelBottom, type LucideIcon } from 'lucide-react'
import type { SettingsSection } from '@/store/app-store'
import { t } from '@/lib/i18n'

/** `words` are what else people type to find a section. */
export const SETTINGS_SECTIONS: { section: SettingsSection; label: string; icon: LucideIcon; words: string }[] = [
  { section: 'appearance', label: t('Appearance'), icon: Palette, words: 'theme font language startup 모양 테마 언어' },
  { section: 'status', label: t('Status bar'), icon: PanelBottom, words: 'status line 상태' },
  { section: 'agents', label: t('Agents'), icon: Bot, words: 'cli claude codex model command 에이전트 모델 명령' },
  { section: 'accounts', label: t('Accounts'), icon: KeyRound, words: 'login cooldown 계정 로그인' },
  { section: 'browser', label: t('Browser & Vault'), icon: Globe, words: 'password recording 브라우저 비밀번호 녹화' },
  { section: 'events', label: t('Notifications'), icon: Bell, words: 'hooks events 알림' },
  { section: 'computer', label: t('Computer Use'), icon: Monitor, words: 'permissions 컴퓨터' },
  { section: 'diagnostics', label: t('Diagnostics'), icon: Activity, words: 'memory log update 진단 업데이트' }
]
