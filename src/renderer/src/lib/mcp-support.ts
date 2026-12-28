import type { Agent, McpSupport } from './ipc'

export const takes = (support: McpSupport, transport: string): boolean =>
  transport === 'stdio' ? support.stdio : transport === 'http' ? support.http : transport === 'sse' ? support.sse : false

type Server = { name: string; transport: string; allowTools: boolean }

/** What each of these agents would do without if it got these servers. The core says the same when a turn starts. */
export function mcpGaps(servers: Server[], agentIds: string[], agents: Agent[] | null): string[] {
  return [...new Set(agentIds)].flatMap((id) => {
    const agent = agents?.find((a) => a.id === id)
    if (!agent) {
      return []
    }
    const lost = servers.filter((server) => !takes(agent.mcp, server.transport))
    const asks = agent.mcp.allowTools ? [] : servers.filter((server) => server.allowTools && takes(agent.mcp, server.transport))
    return [
      ...lost.map((server) => `${agent.name} cannot use ${server.name} (${server.transport}).`),
      ...asks.map((server) => `${agent.name} decides by itself which tools of ${server.name} may run.`)
    ]
  })
}

/** Tools OpenCode brings itself whose names could be those of a server and its tool. */
const OPENCODE_OWN = ['apply_patch', 'plan_enter', 'plan_exit']

/** OpenCode names a tool `<server>_<tool>`, so only the names of the servers tell it from one of its own. */
export const fromMcp = (tool: string, agentId: string, servers: string[]): boolean =>
  tool.startsWith('mcp__') || (agentId === 'opencode' && !OPENCODE_OWN.includes(tool)
    && servers.some((server) => tool.startsWith(`${server}_`) && tool.length > server.length + 1))
