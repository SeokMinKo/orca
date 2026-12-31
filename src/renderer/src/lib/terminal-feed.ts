import { call, on, report, type Exit } from './ipc'
import { t } from './i18n'

type Attached = { backlog: string; end: number; exit: Exit | null }
type Chunk = { end: number; data: string }

export type TerminalSink = {
  write: (bytes: Uint8Array, done: () => void) => void
  exited: (exit: Exit) => void
}

export const decodeBase64 = (text: string): Uint8Array =>
  Uint8Array.from(atob(text), (char) => char.charCodeAt(0))

export function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

/** Joins a session's stored output with the live events so nothing is lost or drawn twice. */
export class TerminalFeed {
  /** False while old output replays: xterm answers queries in it, and the shell must not get those answers. */
  live = false
  private drawnTo = -1
  private waiting: Chunk[] = []

  constructor(
    private readonly sink: TerminalSink,
    private readonly ack: (bytes: number) => void
  ) {}

  attach({ backlog, end, exit }: Attached): void {
    const waiting = this.waiting
    this.waiting = []
    this.drawnTo = end
    this.sink.write(decodeBase64(backlog), () => {
      this.live = true
    })
    waiting.forEach((chunk) => this.data(chunk))
    if (exit) {
      this.sink.exited(exit)
    }
  }

  data(chunk: Chunk): void {
    if (this.drawnTo < 0) {
      this.waiting.push(chunk)
    } else if (chunk.end > this.drawnTo) {
      this.drawnTo = chunk.end
      const bytes = decodeBase64(chunk.data)
      this.sink.write(bytes, () => this.ack(bytes.length))
    }
  }
}

const feeds = new Map<number, { feed: TerminalFeed; sink: TerminalSink }>()
let stopListening: (() => void) | undefined

/** Without this the core stops reading a terminal nobody is looking at once its buffer fills. */
export function listenToTerminals(): () => void {
  const ack = (id: number, bytes: number): void => {
    call('pty_ack', { id, bytes }).catch(() => undefined)
  }
  const stopData = on('pty://data', ({ id, end, data }) => {
    const open = feeds.get(id)
    if (open) {
      open.feed.data({ end, data })
    } else {
      ack(id, (data.length / 4) * 3)
    }
  })
  const stopExit = on('pty://exit', ({ id, exit }) => feeds.get(id)?.sink.exited(exit))
  stopListening = () => {
    stopData()
    stopExit()
  }
  return () => stopListening?.()
}

export function openTerminal(id: number, sink: TerminalSink): { feed: TerminalFeed; close: () => void } {
  const feed = new TerminalFeed(sink, (bytes) => {
    call('pty_ack', { id, bytes }).catch(() => undefined)
  })
  const entry = { feed, sink }
  feeds.set(id, entry)
  call<Attached>('pty_attach', { id }).then(
    (attached) => feeds.get(id) === entry && feed.attach(attached),
    (error) => report(t('Could not open the terminal'), error)
  )
  return {
    feed,
    close: () => {
      if (feeds.get(id) === entry) {
        feeds.delete(id)
      }
    }
  }
}
