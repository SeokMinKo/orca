import { useEffect } from 'react'
import { toast } from 'sonner'
import { goTo, openBot, useApp } from '@/store/app-store'
import { call, errorText, log, on, report, type Interruption } from './ipc'

let generation = 0
const load = async (): Promise<void> => {
  try {
    const current = ++generation
    const interrupted = (await call<Interruption[] | null>('interrupted_list')) ?? []
    if (current === generation) useApp.setState({ interrupted })
  } catch (error) {
    log('warn', 'interrupted_not_read', { reason: errorText(error) })
  }
}

/** Keeps the list of cut-off replies current. It only reads: going on is up to the user. */
export function useInterrupted(): void {
  useEffect(() => {
    const stop = on('interrupted://changed', () => void load())
    void load()
    return () => { generation++; stop() }
  }, [])
}

/** One decision per reply, however fast the clicks; the core decides between windows. */
async function decide(id: number, ask: () => Promise<{ taken: boolean }>, failure: string): Promise<void> {
  if (useApp.getState().deciding.includes(id)) {
    return
  }
  useApp.setState(({ deciding }) => ({ deciding: [...deciding, id] }))
  try {
    const { taken } = await ask()
    useApp.setState(({ interrupted }) => ({ interrupted: interrupted.filter((work) => work.id !== id) }))
    if (!taken) {
      toast.info('이미 처리된 작업입니다')
    }
  } catch (error) {
    report(failure, error)
  } finally {
    await load()
    useApp.setState(({ deciding }) => ({ deciding: deciding.filter((other) => other !== id) }))
  }
}

export const resumeWork = (id: number): Promise<void> =>
  decide(id, async () => ({ taken: (await call<{ started: boolean }>('interrupted_resume', { id })).started }), '작업을 재개하지 못했습니다')

export const dismissWork = (id: number): Promise<void> =>
  decide(id, async () => ({ taken: (await call<{ dismissed: boolean }>('interrupted_dismiss', { id })).dismissed }), '작업을 무시하지 못했습니다')

export function openWork({ kind, scope, threadId }: Interruption): void {
  useApp.setState({ openChat: { workspace: scope, id: threadId } })
  if (kind === 'bot') {
    openBot(scope, 'chat')
  } else {
    goTo({ page: 'workspaces', tab: 'chat', workspace: scope })
  }
}
