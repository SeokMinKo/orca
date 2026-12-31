import { emit } from '@tauri-apps/api/event'
import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ActionRunResult, BrowserAction, ExtractPickEvent, PendingRecoveryPatch, PlaybackState, RecorderState } from '@/lib/browser'
import type { AgentSettings } from '@/lib/ipc'
import { button, fill, mount, press, type } from '@/test-fixture'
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

const failed: PlaybackState = {
  ...idlePlay, status: 'failed', runId: 'run-9', actionId: 'act-1', actionName: 'daily-report', stepCount: 5, currentStep: 2,
  resumable: true, reason: 'not_found', error: 'Step 3 failed (not_found)'
}
const finished = (more: Partial<ActionRunResult> = {}): ActionRunResult => ({
  status: 'completed', runId: 'run-9', actionId: 'act-1', actionName: 'daily-report', mode: 'hybrid', durationMs: 900, stepCount: 5, completedSteps: 5,
  healedSteps: 0, outputs: { total: '142.50' }, aiCalls: 0,
  untrusted_web_content: { untrusted: true, source_url: origin, source_title: '', notice: '', truncated: false, outputs: null },
  meta: { actionId: 'act-1', actionName: 'daily-report', mode: 'hybrid', durationMs: 900, stepCount: 5, completedSteps: 5, healedSteps: 0, sourceUrl: origin, sourceTitle: '' },
  ...more
})
const patch: PendingRecoveryPatch = {
  id: 'patch-1', createdAt: 1, runId: 'run-9', summary: '공지 모달을 닫습니다', diffSummary: '+1 click, ~1 anchor', stepsAdded: 1, stepsUpdated: 1, aiCalls: 3,
  proposedSteps: [{ kind: 'click', anchor: { text: '닫기' }, optional: true }]
}
type Ipc = Awaited<ReturnType<typeof setup>>['ipc']
const over = (ipc: Ipc, answers: Record<string, (args: Record<string, unknown>) => unknown>) => {
  const old = ipc.getMockImplementation()!
  ipc.mockImplementation((name, raw) => (answers[name] ? answers[name](raw as Record<string, unknown>) : old(name, raw)) as never)
}
const sent = (ipc: Ipc, command: string) => ipc.mock.calls.filter(([name]) => name === command).map(([, args]) => args)
const plays = (state: PlaybackState) => act(async () => emit('browser:playback-state', state))
const ends = async (result: ActionRunResult) => {
  await plays({ ...failed, status: 'completed', reason: null, error: null, aiCalls: result.aiCalls, autonomousUsed: result.autonomousUsed })
  await act(async () => emit('browser:action-run-completed', result))
}
const bar = () => document.querySelector<HTMLElement>('[aria-label="액션 재생 상태"]')!

it('names what a run does outside the browser before the user allows it', async () => {
  const { ipc } = await setup()
  await plays({ ...failed, status: 'takeover_required', reason: 'desktop_confirmation', error: 'Excel: "저장" 누르기' })
  expect(bar().textContent).toContain('Excel: "저장" 누르기')
  expect(sent(ipc, 'browser_action_resume')).toStrictEqual([])
  expect(bar().textContent).not.toContain('이어가기')
  await press('허용하고 실행', bar())
  await press('이 스텝 건너뛰기', bar())
  expect(sent(ipc, 'browser_action_resume')).toStrictEqual(['retry', 'skip'].map((mode) => ({ runId: 'run-9', mode })))
})

it('offers all four ways on from a failed step, and none from a run that cannot go on', async () => {
  const { ipc } = await setup()
  for (const label of ['재시도', 'AI로 여기서부터 이어가기', '이 스텝 건너뛰기', '중단']) {
    await plays(failed)
    await press(label, bar())
  }
  expect(sent(ipc, 'browser_action_resume')).toStrictEqual(['retry', 'ai_resume', 'skip', 'abort'].map((mode) => ({ runId: 'run-9', mode })))
  await plays({ ...failed, resumable: false })
  expect(bar().textContent).not.toContain('이어가기')
  await plays({ ...failed, status: 'takeover_required', stoppedOnVault: true })
  await press('AI로 여기서부터 이어가기', bar())
  expect(sent(ipc, 'browser_action_resume').at(-1)).toStrictEqual({ runId: 'run-9', mode: 'ai_resume' })
})

it('shows what the AI does while it goes on, and stops it at any time', async () => {
  const { ipc } = await setup()
  let end = (_: unknown) => {}
  over(ipc, { browser_action_resume: () => new Promise((resolve) => { end = resolve }) })
  await plays(failed)
  await press('AI로 여기서부터 이어가기', bar())
  await plays({ ...failed, status: 'running', reason: null, error: null, autonomousUsed: true, aiCalls: 3, aiProvider: 'claude', lastAiAction: 'click: 닫기' })
  expect(bar().textContent).toMatch(/AI 행동 3회 · claude[\s\S]*click: 닫기/)
  await press('액션 중단', bar())
  expect(sent(ipc, 'browser_action_cancel')).toHaveLength(1)
  await act(async () => end({ status: 'cancelled' }))
})

it('shows what a hardened recording learned and takes it back with one click', async () => {
  const { ipc } = await setup()
  over(ipc, { browser_action_get: () => ({ id: 'act-1', troubleshootingGuide: [
    { id: 'old', symptom: '다른 증상', cause: 'c', resolution: 'r', guidance: 'g', updatedAt: 1, sourceRunId: 'run-1' },
    { id: 'new', symptom: '공지 모달이 뜸', cause: '점검 공지', resolution: '닫기 클릭', guidance: '모달을 먼저 닫기', updatedAt: 2, sourceRunId: 'run-9' }
  ] }) })
  await ends(finished())
  expect(bar().textContent).toContain('AI 0회 / $0')
  expect(bar().textContent).toContain('142.50')
  await ends(finished({ aiCalls: 3, autonomousUsed: true,
    aiTrace: [{ stepIndex: 2, turn: 1, action: 'dismiss_popup', targetSummary: '<img src=x>', outcome: 'ok', url: origin, latencyMs: 5 }],
    recovery: { applied: true, mode: 'auto', newVersion: 2, backupVersionId: 'ver-1', summary: '공지 모달을 닫습니다', diffSummary: '+1 click', stepsAdded: 1, stepsUpdated: 2,
      pendingReview: false, guideEntryAdded: true } }))
  expect(bar().textContent).toContain('3회 AI 자율 이어가기')
  expect(bar().querySelector('img')).toBeNull()
  await press('회귀 보강 완료 (v2 · 변경 내역/가이드 보기 · 1클릭 되돌리기)')
  for (const text of ['+1 click', '추가 1 · 갱신 2', '공지 모달이 뜸', '모달을 먼저 닫기']) await shows(text, bar())
  expect(bar().textContent).not.toContain('다른 증상')
  await press('1클릭 되돌리기')
  expect(sent(ipc, 'browser_action_rollback')).toStrictEqual([{ id: 'act-1', versionId: 'ver-1' }])
  await shows('이전 버전으로 되돌렸습니다', bar())
})

it('never applies a patch over a hard boundary and asks before a sensitive one', async () => {
  const { ipc } = await setup()
  let waiting: PendingRecoveryPatch | null = null
  over(ipc, { browser_action_get: () => ({ id: 'act-1', pendingRecoveryPatch: waiting }), browser_action_dismiss_patch: () => { waiting = null; return {} } })
  const review = async (runId: string, blockedReasons: string[]) => {
    waiting = { ...patch, runId, blockedReasons }
    await plays({ ...failed, runId, status: 'completed', reason: null, error: null })
    await act(async () => emit('browser:action-run-completed', finished({ runId, recovery: { applied: false, mode: 'auto', summary: patch.summary, diffSummary: patch.diffSummary,
      stepsAdded: 1, stepsUpdated: 1, blockedReasons, pendingReview: true, guideEntryAdded: false } })))
    await until('patch', () => bar().querySelector('[aria-label="보강 제안"]'))
  }
  for (const [index, reason] of ['origin_expansion_blocked', 'vault_step_modification_blocked', 'secret_leak_blocked', 'dangerous_scheme_blocked', 'password_field_blocked', 'something_new'].entries()) {
    await review('run-h' + index, [reason, 'sensitive_action_blocked'])
    expect(button('변경 적용').disabled).toBe(true)
    expect(document.querySelector('[aria-label="민감한 동작 확인"]')).toBeNull()
  }
  await press('무시/닫기')
  expect(sent(ipc, 'browser_action_dismiss_patch')).toStrictEqual([{ id: 'act-1' }])
  await review('run-s', ['sensitive_action_blocked'])
  expect(button('변경 적용').disabled).toBe(true)
  await press('민감한 동작 확인')
  await press('변경 적용')
  await review('run-m', [])
  await press('변경 적용')
  expect(sent(ipc, 'browser_action_apply_patch')).toStrictEqual([
    { id: 'act-1', patchId: 'patch-1', confirmSensitive: true }, { id: 'act-1', patchId: 'patch-1', confirmSensitive: undefined }
  ])
})

it('takes back single recorded steps, shows the viewport and saves a Korean name as it is', async () => {
  const { ipc } = await setup()
  const steps: RecorderState['steps'] = [
    { kind: 'navigate', url: origin }, { kind: 'scroll', dy: 400 }, { kind: 'reload' }, { kind: 'back' }, { kind: 'forward' },
    { kind: 'file_input', anchor: { css: '#f' }, paths: ['a.txt'] }, { kind: 'key', key: 'Enter', multiline: true }
  ]
  const recording: RecorderState = { ...idleRec, status: 'recording', steps, stepCount: 7, allowedOrigins: [origin], recordedViewport: { width: 1280, height: 800 } }
  over(ipc, {
    browser_record_delete_step: () => ({ ...recording, steps: steps.slice(1), stepCount: 6 }),
    browser_record_undo_step: () => ({ ...recording, steps: steps.slice(1, 6), stepCount: 5 })
  })
  await act(async () => emit('browser:recorder-state', recording))
  await shows('1280×800')
  await press('녹화 스텝 미리보기')
  const list = document.querySelector('[aria-label="기록된 스텝 목록"]')!
  for (const label of ['스크롤', '새로고침', '뒤로', '앞으로', '파일 첨부', '키 입력']) expect(list.textContent).toContain(label)
  expect(list.querySelectorAll('li svg').length).toBeGreaterThanOrEqual(7)
  await press('스텝 1 삭제')
  expect(sent(ipc, 'browser_record_delete_step')).toStrictEqual([{ index: 0 }])
  await shows('6 steps')
  await press('마지막 스텝 되돌리기')
  expect(sent(ipc, 'browser_record_undo_step')).toHaveLength(1)
  await shows('5 steps')
  await press('중지·저장')
  expect(button('저장 및 스킬 등록').disabled).toBe(true)
  const name = '네이버 메일 확인 '.repeat(5).trim()
  await fill('액션 표시 이름', name)
  await press('저장 및 스킬 등록')
  const [{ save }] = sent(ipc, 'browser_record_stop') as [{ save: { name: string; displayName: string } }]
  expect(save.displayName).toBe(name)
  // The core takes at most 80 bytes to make a slug from.
  expect(save.name).not.toBe('')
  expect(name.startsWith(save.name)).toBe(true)
  expect(new TextEncoder().encode(save.name).length).toBeLessThanOrEqual(80)
})

it('runs a saved action from the toolbar, whose menu covers no page and follows the list', async () => {
  const { ipc } = await setup()
  let names = ['아침 보고']
  over(ipc, { browser_actions_list: () => names.map((displayName, id) => ({ id: 'act-' + id, name: 'a' + id, displayName, steps: [{ kind: 'reload' }] })), browser_action_run: () => finished() })
  await act(async () => emit('browser:actions-changed', {}))
  names = ['아침 보고', '저녁 보고']
  await act(async () => emit('browser:actions-changed', {}))
  await type('Enter', {}, button('저장된 액션 실행'))
  const menu = await until('menu', () => document.querySelector('[role=menu]'))
  const items = [...menu.querySelectorAll<HTMLElement>('[role=menuitem]')]
  expect(items.map((item) => item.textContent)).toEqual(['아침 보고1 steps', '저녁 보고1 steps'])
  await act(async () => items[1].click())
  expect(sent(ipc, 'browser_action_run')).toStrictEqual([{ idOrName: 'act-1', overrides: undefined }])
  await until('closed', () => !document.querySelector('[role=menu]'))
  await plays({ ...failed, status: 'running' })
  expect(button('저장된 액션 실행').disabled).toBe(true)
})
