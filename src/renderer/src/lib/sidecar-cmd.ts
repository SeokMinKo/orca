import {
  call,
  on,
  type PasteResult,
  type ShellKind,
  type SidecarCmdActivityEvent,
  type SidecarCmdExecResult,
  type SidecarCmdExecStatus,
  type SidecarCmdPendingApproval,
  type SidecarCmdScrollback,
  type SidecarCmdStatus
} from './ipc'

export type {
  PasteResult,
  ShellKind,
  SidecarCmdActivityEvent,
  SidecarCmdExecResult,
  SidecarCmdExecStatus,
  SidecarCmdPendingApproval,
  SidecarCmdScrollback,
  SidecarCmdStatus
}

export type SidecarCmdOpenOptions = {
  cwd?: string | null
  cols?: number
  rows?: number
}

export type SidecarCmdExecInput = {
  command: string
  cwd?: string | null
  timeoutMs?: number | null
  reason?: string | null
  threadId?: number | null
  bot?: string | null
  workspace?: string | null
}

/** Lightweight IPC client for the Sidecar `:cmd` PTY session and AI execution bridge. */
export const sidecarCmd = {
  open: (options: SidecarCmdOpenOptions = {}) =>
    call<SidecarCmdStatus>('sidecar_cmd_open', {
      cwd: options.cwd ?? null,
      cols: options.cols ?? null,
      rows: options.rows ?? null
    }),
  status: () => call<SidecarCmdStatus>('sidecar_cmd_status'),
  write: (data: string) => call('sidecar_cmd_write', { data }),
  resize: (cols: number, rows: number) => call('sidecar_cmd_resize', { cols, rows }),
  close: () => call<SidecarCmdStatus>('sidecar_cmd_close'),
  scrollback: () => call<SidecarCmdScrollback>('sidecar_cmd_scrollback'),
  paste: (text: string, cwd?: string | null) =>
    call<PasteResult>('sidecar_cmd_paste', { text, cwd: cwd ?? null }),
  exec: (input: SidecarCmdExecInput) =>
    call<SidecarCmdExecResult>('sidecar_cmd_exec', {
      command: input.command,
      cwd: input.cwd ?? null,
      timeoutMs: input.timeoutMs ?? null,
      reason: input.reason ?? null,
      threadId: input.threadId ?? null,
      bot: input.bot ?? null,
      workspace: input.workspace ?? null
    }),
  approve: (requestId: string) => call('sidecar_cmd_approve', { requestId }),
  reject: (requestId: string) => call('sidecar_cmd_reject', { requestId }),
  pendingApprovals: () => call<SidecarCmdPendingApproval[]>('sidecar_cmd_pending_approvals'),

  onData: (handler: (payload: { sessionId: number; data: string; seq: number }) => void) =>
    on('sidecar_cmd:data', handler),
  onExit: (handler: (payload: { sessionId: number; exitCode: number; signal: number | null }) => void) =>
    on('sidecar_cmd:exit', handler),
  onState: (handler: (payload: SidecarCmdStatus) => void) =>
    on('sidecar_cmd:state', handler),
  onActivity: (handler: (payload: SidecarCmdActivityEvent) => void) =>
    on('sidecar_cmd:activity', handler),
  onReveal: (handler: (payload: { reason: string; command: string | null; requestId: string | null }) => void) =>
    on('sidecar_cmd:reveal', handler),
  onApprovalNeeded: (handler: (payload: SidecarCmdPendingApproval) => void) =>
    on('sidecar_cmd:approval-needed', handler),
  onApprovalResolved: (
    handler: (payload: { requestId: string; status: 'approved' | 'rejected' | 'timed_out' | 'cancelled' }) => void
  ) => on('sidecar_cmd:approval-resolved', handler)
}
