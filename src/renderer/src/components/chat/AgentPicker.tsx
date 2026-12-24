import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import type { AccessMode } from '@/lib/ipc'
import { installedAgents, useApp } from '@/store/app-store'

type Size = 'xs' | 'sm' | 'default'

export function AgentPicker({
  value,
  onChange,
  size = 'xs',
  label = 'Agent',
  disabled
}: {
  value: string
  onChange: (id: string) => void
  size?: Size
  label?: string
  disabled?: boolean
}) {
  const agents = useApp((state) => state.agents)
  const installed = installedAgents(agents)
  const known = installed.some((agent) => agent.id === value)
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger size={size} aria-label={label}>
        <SelectValue placeholder="Choose an agent" />
      </SelectTrigger>
      <SelectContent>
        {installed.map((agent) => (
          <SelectItem key={agent.id} value={agent.id}>
            {agent.name}
          </SelectItem>
        ))}
        {value && !known ? (
          <SelectItem value={value} disabled>
            {agents?.find((agent) => agent.id === value)?.name ?? value} (not installed)
          </SelectItem>
        ) : null}
      </SelectContent>
    </Select>
  )
}

export function ModePicker({
  value,
  onChange,
  size = 'xs',
  disabled
}: {
  value: AccessMode
  onChange: (mode: AccessMode) => void
  size?: Size
  disabled?: boolean
}) {
  return (
    <Select value={value} onValueChange={(mode) => onChange(mode as AccessMode)} disabled={disabled}>
      <SelectTrigger size={size} aria-label="Access">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="read" description="The agent reads and answers">
          Read only
        </SelectItem>
        <SelectItem value="ask" description="Review a plan before allowing edits">Ask</SelectItem>
        <SelectItem value="edit" description="The agent may also change files">
          Workspace Edit
        </SelectItem>
      </SelectContent>
    </Select>
  )
}
