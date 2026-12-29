import { emit } from '@tauri-apps/api/event'
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { BrowserAction, ExtractPickEvent, PlaybackState, RecorderState } from '@/lib/browser'
import type { AgentSettings } from '@/lib/ipc'
import { button, fill, mount, press } from '@/test-fixture'
import { shows, until } from '@/test-setup'
import SidecarBrowser from './SidecarBrowser'

const origin = 'https://example.com'
const page = { open: true, url: origin + '/login', title: 'Login', loading: false, canGoBack: false, canGoForward: false, pickerEnabled: false, blockedReason: null, annotationCount: 0, rpcReady: true, zoomFactor: 1 }

const idleRec: RecorderState = {
  status: 'idle',
  pickingExtract: false,
  steps: [],
  stepCount: 0,
  allowedOrigins: [],
  lastStepPreview: null,
  warnings: []
}

const idlePlay: PlaybackState = {
  status: 'idle',
  runId: null,
  actionId: null,
  actionName: null,
  mode: null,
  currentStep: 0,
  stepCount: 0,
  stepDescription: null,
  healedSteps: 0,
  reason: null,
  error: null
}

const agentSettings: AgentSettings[] = [
  {
    agentId: 'claude',
    name: 'Claude Code',
    custom: false,
    supportsEffort: true,
    supportedEfforts: [{ value: 'low', description: 'low' }, { value: 'high', description: 'high' }],
    modelArgument: '--model',
    effortArgument: '--effort',
    model: 'opus',
    effort: 'high'
  }
]

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function setup() {
  let rec: RecorderState = { ...idleRec }
  let savedAction: BrowserAction | null = null
  const ipc = vi.fn((name: string, raw: unknown) => {
    const args = raw as Record<string, unknown>
    switch (name) {
      case 'browser_status': return page
      case 'browser_preferences': return { bookmarks_bar_visible: false, chat_panel_width: 320, default_chat_agent: null, zoom_by_origin: {} }
      case 'browser_preferences_save': return
      case 'browser_annotations_list': return { untrusted_web_content: { content: { annotations: [] } } }
      case 'browser_bookmarks_list': return []
      case 'browser_vault_match': return []
      case 'browser_record_state': return rec
      case 'browser_action_status': return idlePlay
      case 'browser_record_start':
        rec = {
          status: 'recording',
          pickingExtract: false,
          steps: [{ kind: 'navigate', url: origin + '/login' }],
          stepCount: 1,
          allowedOrigins: [origin],
          lastStepPreview: 'Open ' + origin + '/login',
          warnings: []
        }
        return rec
      case 'browser_record_pause':
        rec = { ...rec, status: 'paused', pickingExtract: false }
        return rec
      case 'browser_record_resume':
        rec = { ...rec, status: 'recording' }
        return rec
      case 'browser_record_add_extract':
        if (args.step) {
          rec = {
            ...rec,
            pickingExtract: false,
            steps: [...rec.steps, args.step as RecorderState['steps'][number]],
            stepCount: rec.steps.length + 1,
            lastStepPreview: 'Read total from “#summary-total”'
          }
        } else {
          rec = { ...rec, pickingExtract: Boolean(args.pick) }
        }
        return rec
      case 'browser_record_stop': {
        const save = args.save as { name: string; displayName?: string; description?: string; mode?: BrowserAction['mode'] }
        savedAction = {
          id: 'act-1',
          skillId: 'ba-1',
          name: save.name,
          displayName: save.displayName ?? save.name,
          description: save.description ?? '',
          allowedOrigins: rec.allowedOrigins,
          steps: rec.steps,
          mode: save.mode ?? 'hybrid',
          agentId: null,
          model: null,
          effort: null,
          postAction: null,
          lastRun: null,
          createdAt: 1,
          updatedAt: 1
        }
        rec = { ...idleRec }
        return { action: savedAction, warnings: [], state: rec }
      }
      case 'browser_action_save':
        return { ...savedAction, ...(args.input as Record<string, unknown>) }
      case 'browser_record_discard':
        rec = { ...idleRec }
        return rec
      case 'browser_action_resume':
        return { status: 'completed', outputs: {} }
      case 'browser_action_cancel':
        return { ...idlePlay, status: 'cancelled', reason: 'cancelled' }
      case 'agent_settings_list':
        return agentSettings
      case 'models_list':
        return { models: [{ model: 'sonnet', source: 'builtin' }], warnings: [] }
      case 'agents_list':
        return [{ id: 'claude', name: 'Claude Code', path: '/bin/claude' }]
      case 'bots_list':
        return []
    }
  })
  await mount(<SidecarBrowser />, ipc)
  await until('recorder toolbar ready', () => document.querySelector('[aria-label="녹화 시작"]'))
  return { ipc }
}

it('controls recording lifecycle, live step preview with vault:// masking, extract picker dialog, and stop-save', async () => {
  const { ipc } = await setup()
  await press('녹화 시작')
  expect(ipc).toHaveBeenCalledWith('browser_record_start', { url: undefined })
  await shows('1 steps')

  // Live recorder state push adds a masked vault_login step and warning
  await act(async () => {
    await emit('browser:recorder-state', {
      status: 'recording',
      pickingExtract: false,
      steps: [
        { kind: 'navigate', url: origin + '/login' },
        { kind: 'vault_login', vaultRef: 'vault://work', expectedOrigin: origin }
      ],
      stepCount: 2,
      allowedOrigins: [origin],
      lastStepPreview: 'Sign in to ' + origin + ' with vault://work (done by the app itself)',
      warnings: ['Sensitive OTP or payment field was skipped during recording']
    })
  })
  await shows('2 steps')
  await press('녹화 스텝 미리보기')
  const list = document.querySelector('[aria-label="기록된 스텝 목록"]')!
  expect(list.textContent).toContain('vault://work')
  expect(document.body.textContent).toContain('Sensitive OTP')

  // Pause & Resume
  await press('녹화 일시정지')
  expect(ipc).toHaveBeenCalledWith('browser_record_pause', {})
  await press('녹화 재개')
  expect(ipc).toHaveBeenCalledWith('browser_record_resume', {})

  // Shadow DOM Extract Picker -> extract-picked event -> Extract Step Dialog
  await press('값 추출')
  expect(ipc).toHaveBeenCalledWith('browser_record_add_extract', { step: undefined, pick: true })
  const pickEvent: ExtractPickEvent = {
    anchor: { css: '#summary-total', testId: 'summary-total', text: 'Total: $142.50' },
    mode: 'single_text',
    suggestedKey: 'summary_total'
  }
  await act(async () => emit('browser:extract-picked', pickEvent))
  await shows('값 추출 스텝 추가')
  await fill('출력 키', 'total')
  await fill('추출 방식', 'regex')
  await fill('정규식 패턴', 'Total:\\s*\\$([0-9.]+)')
  await press('추출 스텝 저장')
  expect(ipc).toHaveBeenCalledWith('browser_record_add_extract', {
    step: {
      kind: 'extract',
      key: 'total',
      anchor: pickEvent.anchor,
      mode: 'regex',
      regex: 'Total:\\s*\\$([0-9.]+)'
    },
    pick: undefined
  })

  // Stop & Save dialog with optional Agent/Model/Effort override
  await press('중지·저장')
  await shows('녹화 중지 및 브라우저 스킬 저장')
  await fill('액션 표시 이름', '일일 리포트')
  await fill('액션 슬러그', 'daily-report')
  await fill('액션 설명', 'Extracts summary total')
  await fill('녹화 실행 모드', 'hybrid')
  await fill('녹화 연결 Agent', 'claude')
  await fill('Recording model', 'sonnet')
  await fill('Recording effort', 'low')
  await press('저장 및 스킬 등록')
  expect(ipc).toHaveBeenCalledWith('browser_record_stop', {
    save: { name: 'daily-report', displayName: '일일 리포트', description: 'Extracts summary total', mode: 'hybrid' }
  })
  expect(ipc).toHaveBeenCalledWith('browser_action_save', expect.objectContaining({
    input: expect.objectContaining({
      id: 'act-1',
      name: 'daily-report',
      agentId: 'claude',
      model: 'sonnet',
      effort: 'low'
    })
  }))
  await until('returned to idle', () => document.querySelector('[aria-label="녹화 시작"]'))

  // Discard recording path
  await press('녹화 시작')
  await press('녹화 취소')
  expect(ipc).toHaveBeenCalledWith('browser_record_discard', {})
})

it('shows explicit takeover controls without auto-bypass on 2FA/CAPTCHA/loop-guard and handles blocked state', async () => {
  const { ipc } = await setup()
  await act(async () => {
    await emit('browser:playback-state', {
      status: 'takeover_required',
      runId: 'run-42',
      actionId: 'act-1',
      actionName: 'daily-report',
      mode: 'hybrid',
      currentStep: 1,
      stepCount: 4,
      stepDescription: 'Sign in with vault://work',
      healedSteps: 0,
      reason: 'two_factor_detected',
      error: null
    } satisfies PlaybackState)
  })
  await shows('수동 개입 필요 (Takeover)')
  await shows('two_factor_detected')
  expect(ipc.mock.calls.filter(([name]) => name === 'browser_action_resume')).toHaveLength(0)

  const resumed = () => ipc.mock.calls.filter(([name]) => name === 'browser_action_resume').map(([, args]) => args)
  await press('액션 재개')
  await press('건너뛰고 계속')
  await press('스텝 다시 시도')
  expect(resumed()).toStrictEqual([
    { runId: 'run-42', skip: undefined }, { runId: 'run-42', skip: true }, { runId: 'run-42', skip: false }
  ])

  await press('액션 중단')
  expect(ipc).toHaveBeenCalledWith('browser_action_cancel', {})

  // Blocked cross-origin redirect banner can be dismissed
  await act(async () => {
    await emit('browser:playback-state', {
      status: 'blocked',
      runId: 'run-43',
      actionId: 'act-1',
      actionName: 'daily-report',
      mode: 'hybrid',
      currentStep: 0,
      stepCount: 2,
      stepDescription: null,
      healedSteps: 0,
      reason: 'cross_origin_redirect',
      error: 'Page moved outside allowed origins'
    } satisfies PlaybackState)
  })
  await shows('cross_origin_redirect')
  await press('재생 상태 닫기')
  expect(document.querySelector('[aria-label="액션 재생 상태"]')).toBeNull()
})

it('resumes after a manual login without asking for the login step again', async () => {
  const { ipc } = await setup()
  const paused = { ...idlePlay, status: 'takeover_required', runId: 'run-7', actionName: 'daily-report', stepCount: 3, currentStep: 1, reason: 'captcha_detected' } as const
  await act(async () => emit('browser:playback-state', paused))
  expect(document.body.textContent).not.toContain('로그인 스텝을 건너뛰고')
  await act(async () => emit('browser:playback-state', { ...paused, stoppedOnVault: true }))
  await shows('로그인 스텝을 건너뛰고 다음 스텝부터 진행합니다')
  await press('액션 재개')
  const [[, args]] = ipc.mock.calls.filter(([name]) => name === 'browser_action_resume')
  expect(args).toStrictEqual({ runId: 'run-7', skip: undefined })
})

it('clears the pending page-chat resize debounce timer on unmount', async () => {
  const { ipc } = await setup()
  await press('Page chat')
  const handle = document.querySelector<HTMLElement>('[aria-label="Resize page chat"]')!
  vi.useFakeTimers()
  await act(async () => {
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
  })
  // Unmount before the 150ms debounce fires by triggering React cleanup via empty body mount replacement
  await mount(<div />, () => null)
  const savesBefore = ipc.mock.calls.filter(([name]) => name === 'browser_preferences_save').length
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250)
  })
  const savesAfter = ipc.mock.calls.filter(([name]) => name === 'browser_preferences_save').length
  expect(savesAfter).toBe(savesBefore)
  expect(button).toBeTypeOf('function')
})
