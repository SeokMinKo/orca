import { useEffect } from 'react'
import { updateSettings, useApp } from '@/store/app-store'
import { errorText, log, type SidecarCmdPendingApproval } from './ipc'
import { sidecarCmd } from './sidecar-cmd'

export const setCmdApprovals = (cmdApprovals: SidecarCmdPendingApproval[]): void => useApp.setState({ cmdApprovals })

function showCmd(): void {
  const { sidecarOpen, sidecarTab } = useApp.getState().settings
  if (!sidecarOpen || sidecarTab !== ':cmd') updateSettings({ sidecarOpen: true, sidecarTab: ':cmd' })
}

/** Follows what agents do in the terminal of the sidecar, and brings it to the front whatever else is open. */
export function useSidecarCmdEvents(): void {
  useEffect(() => {
    // An event is newer than the answer to the question asked below.
    let known = false
    const stops = [
      sidecarCmd.onReveal(showCmd),
      sidecarCmd.onApprovalNeeded((request) => {
        known = true
        setCmdApprovals([...useApp.getState().cmdApprovals.filter(({ requestId }) => requestId !== request.requestId), request])
        showCmd()
      }),
      sidecarCmd.onApprovalResolved(({ requestId, status }) => {
        known = true
        log('info', 'sidecar_cmd_resolved', { request: requestId, status })
        setCmdApprovals(useApp.getState().cmdApprovals.filter((request) => request.requestId !== requestId))
      }),
      sidecarCmd.onState(({ pendingApprovals, alive }) => {
        known = true
        setCmdApprovals(pendingApprovals)
        if (!alive) useApp.setState({ cmdRun: null })
      }),
      sidecarCmd.onActivity(({ kind, requestId, command }) => {
        if (kind === 'exec_started') useApp.setState({ cmdRun: { requestId, command } })
        else if (useApp.getState().cmdRun?.requestId === requestId) useApp.setState({ cmdRun: null })
      })
    ]
    sidecarCmd.pendingApprovals().then((waiting) => {
      if (known || !waiting?.length) return
      setCmdApprovals(waiting)
      showCmd()
    }, (error) => log('warn', 'sidecar_cmd_approvals_unread', { reason: errorText(error) }))
    return () => {
      known = true
      stops.forEach((stop) => stop())
    }
  }, [])
}
