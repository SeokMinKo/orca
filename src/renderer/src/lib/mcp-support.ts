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
