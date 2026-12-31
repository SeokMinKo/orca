import type { FallbackTrace, Limit } from './ipc'
import { t } from './i18n'

const REASONS: Record<string, string> = {
  cooldown: t('cooling down'),
  rate_limit: t('usage limit reached'),
  overloaded: t('provider overloaded'),
  provider_error: t('provider error'),
  auth_error: t('signed out'),
  cli_unavailable: t('not installed')
}

/** Why an agent was passed over. A reason of a newer core shows as it is. */
export const reasonText = (code: string): string => REASONS[code] ?? code.replaceAll('_', ' ')

export function waitText(ms: number): string {
  const minutes = Math.ceil(ms / 60_000)
  if (ms < 60_000) {
    return `${Math.max(1, Math.ceil(ms / 1000))} s`
  }
  const [days, hours, rest] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60), minutes % 60]
  return [days && `${days} d`, hours && `${hours} h`, !days && rest && `${rest} min`].filter(Boolean).join(' ')
}

/** The shortest wait when every agent was cooling down, counted from the reply. Null: another failure. */
export function shortestWait(trace: FallbackTrace | null | undefined): number | null {
  const waits = trace?.actual ? [] : (trace?.attempts ?? []).map((attempt) => (attempt.category === 'cooldown' ? attempt.remainingMs : undefined))
  return waits.length > 0 && waits.every((ms) => ms !== undefined) ? Math.min(...waits as number[]) : null
}

/** What an agent does without, for people. */
export function limitText({ code, agentId, server, transport, message }: Limit, name = agentId): string {
  switch (code) {
    case 'no_sandbox':
      return `${name} has no sandbox: read-only access is an instruction in its prompt, and its chats start anew each time.`
    case 'transport_unsupported':
      return `${name} cannot use ${server} (${transport}).`
    case 'session_mcp_unsupported':
      return t`${name} takes no MCP servers from OrcaLite. It may load those of its own settings.`
    case 'allow_tools_unsupported':
      return `${name} decides by itself which tools of ${server} may run.`
    case 'server_missing':
      return `${server} is not in the MCP list or an approved .mcp.json, so ${name} goes without it.`
    default:
      // These say how to get the server back, which depends on the chat.
      return `${name}: ${message.replace(`${agentId}: `, '')}`
  }
}
