import { describe, expect, it } from 'vitest'
import { decodeBase64, encodeBase64, TerminalFeed } from './terminal-feed'

function setup() {
  const drawn: string[] = []
  const acks: number[] = []
  const pending: (() => void)[] = []
  const feed = new TerminalFeed(
    {
      write: (bytes, done) => {
        drawn.push(new TextDecoder().decode(bytes))
        pending.push(done)
      },
      exited: (exit) => drawn.push(`exit ${exit.code}`)
    },
    (bytes) => acks.push(bytes)
  )
  return { drawn, acks, feed, flush: () => pending.splice(0).forEach((done) => done()) }
}

describe('TerminalFeed', () => {
  it('draws the backlog once and then only newer output', () => {
    const { drawn, acks, feed, flush } = setup()
    feed.data({ end: 3, data: btoa('abc') })
    feed.data({ end: 6, data: btoa('def') })
    feed.attach({ backlog: btoa('abc'), end: 3, exit: null })
    feed.data({ end: 8, data: btoa('gh') })
    expect(drawn).toEqual(['abc', 'def', 'gh'])
    flush()
    expect(acks).toEqual([3, 2])
  })

  it('ignores replies to old queries until the backlog is drawn', () => {
    const { feed, flush } = setup()
    feed.attach({ backlog: btoa('\x1b[c'), end: 3, exit: null })
    expect(feed.live).toBe(false)
    flush()
    expect(feed.live).toBe(true)
  })

  it('shows an exit that happened before it was opened', () => {
    const { drawn, feed } = setup()
    feed.attach({ backlog: btoa('bye'), end: 3, exit: { code: 2, signal: null } })
    expect(drawn).toEqual(['bye', 'exit 2'])
  })

  it('round-trips bytes', () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 256)
    expect(decodeBase64(encodeBase64(bytes))).toEqual(bytes)
  })
})
