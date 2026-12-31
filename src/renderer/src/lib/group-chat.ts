import { call, on, type AccessMode, type Usage } from './ipc'

export type GroupAccess = 'read' | 'own'
export type GroupRules = { rounds: number; access: GroupAccess; autoMemory: boolean }
/** What a room sets itself; a missing rule follows the defaults. */
export type GroupRuleChoice = { [K in keyof GroupRules]?: GroupRules[K] | null }
export type GroupRoom = { id: number; title: string; members: string[]; rules: GroupRuleChoice; updatedAt: number; running?: boolean }
export type GroupMessage = {
  id: number
  roomId: number
  /** Null is the user. */
  bot: string | null
  name: string
  kind: 'message' | 'topic' | 'reply' | 'conclusion'
  round: number
  rounds: number
  content: string
  tools: string[]
  agentId: string | null
  model: string | null
  permissionMode: AccessMode | null
  status: 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'
  error: string | null
  durationMs: number | null
  usage: Usage | null
  /** The bots that have it in their memory. */
  remembered: string[]
  itemId: number | null
  createdAt: number
}
export type GroupStep = { bot: string; act: 'reply' | 'discuss' | 'conclude'; round: number; rounds: number }
export type GroupState = { room: GroupRoom; messages: GroupMessage[]; running: boolean; discussing: boolean; queue: GroupStep[]; rules: GroupRules }
export type GroupList = { rooms: GroupRoom[]; defaults: GroupRules; maxRounds: number }

const ask = <T>(cmd: string, input: Record<string, unknown> = {}): Promise<T> => call<T>('group_chat', { cmd, input })

export const groupChat = {
  list: () => ask<GroupList>('list'),
  get: (id: number) => ask<GroupState>('get', { id }),
  partial: (id: number) => ask<{ id: number; content: string; tools: string[] } | null>('partial', { id }),
  save: (room: { id?: number; title: string; members: string[]; rules: GroupRuleChoice }) => ask<GroupRoom>('save', room),
  remove: (id: number) => ask<null>('delete', { id }),
  setDefaults: (rules: GroupRules) => ask<GroupRules>('defaults', { rules }),
  send: (id: number, text: string) => ask<null>('send', { id, text }),
  discuss: (id: number, input: { topic: string; rounds: number; bots: string[]; concluder: string }) => ask<null>('discuss', { id, ...input }),
  conclude: (id: number, bot: string) => ask<null>('conclude', { id, bot }),
  stop: (id: number) => ask<null>('stop', { id }),
  remember: (id: number, bots: string[]) => ask<string[]>('remember', { id, bots }),
  handOver: (id: number, bot: string) => ask<{ item: number; title: string }>('hand-over', { id, bot }),
  onChanged: (handler: (event: { roomId: number }) => void) => on('group:changed', handler),
  onChunk: (handler: (event: { roomId: number; messageId: number }) => void) => on('group:chunk', handler)
}

export const EVERYONE = '모두'
const WORD = /[a-z0-9_-]/

/** Who a text calls, in its order. The core decides with the same rules (`group_chat.rs`); this shows it before sending. */
export function mentions(text: string, members: { slug: string; name: string }[]): string[] {
  const all = members.map(({ slug }) => slug)
  const names: [string, string[]][] = [[EVERYONE, all], ['all', all]]
  for (const { slug, name } of members) names.push([name.trim().toLowerCase(), [slug]], [slug.toLowerCase(), [slug]])
  names.sort(([a], [b]) => b.length - a.length)
  const lower = text.toLowerCase()
  const called: string[] = []
  for (let at = lower.indexOf('@'); at >= 0; at = lower.indexOf('@', at + 1)) {
    if (at > 0 && /[a-z0-9_.-]/.test(lower[at - 1])) continue
    const rest = lower.slice(at + 1)
    const found = names.find(([name]) => name && rest.startsWith(name) && !(WORD.test(name.at(-1)!) && WORD.test(rest[name.length] ?? '')))
    for (const slug of found?.[1] ?? []) if (!called.includes(slug)) called.push(slug)
  }
  return called
}

/** The @ word being typed right before the caret, or null. */
export function typedMention(text: string, caret: number): { from: number; word: string } | null {
  const found = /(?:^|[\s(])@([^\s@]*)$/.exec(text.slice(0, caret))
  return found ? { from: caret - found[1].length - 1, word: found[1].toLowerCase() } : null
}
