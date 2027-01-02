import { Check, Copy } from 'lucide-react'
import { createContext, useContext, useLayoutEffect, useRef, useState, type ComponentPropsWithoutRef } from 'react'
import { createPortal } from 'react-dom'
import type { ExtraProps } from 'react-markdown'
import { t } from '@/lib/i18n'
import { log } from '@/lib/ipc'
import { Button } from '../ui/button'
import type { CodeSource, CodeSources } from './markdownCodeSource'

export const ChatCodeSources = createContext<CodeSources | undefined>(undefined)

type CopyOutcome = 'copied' | 'unavailable' | 'denied' | 'failed'
type CopyPhase = 'idle' | 'pending' | 'copied' | 'failed'

const label: Record<CopyPhase, string> = {
  idle: t('Copy'),
  pending: t('Copying'),
  copied: t('Copied'),
  failed: t('Failed · Retry')
}

async function writeCode(text: string): Promise<CopyOutcome> {
  try {
    const clipboard = navigator.clipboard
    if (typeof clipboard?.writeText !== 'function') return 'unavailable'
    await clipboard.writeText(text)
    return 'copied'
  } catch (error) {
    return error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError')
      ? 'denied'
      : 'failed'
  }
}

function CopyCodeButton({ source }: { source: CodeSource }) {
  const [result, setResult] = useState<{ version: symbol; phase: CopyPhase }>()
  const attempt = useRef(0)
  const reset = useRef<number | undefined>(undefined)
  const { version, text } = source
  const phase = result?.version === version ? result.phase : 'idle'

  useLayoutEffect(() => () => {
    attempt.current++
    window.clearTimeout(reset.current)
  }, [version])

  const copy = async () => {
    const current = ++attempt.current
    window.clearTimeout(reset.current)
    setResult({ version, phase: 'pending' })
    const write = writeCode(text)
    log('info', 'chat_code_copy', { phase: 'requested' })
    const outcome = await write
    const currentAttempt = current === attempt.current
    log(outcome === 'copied' ? 'info' : 'warn', 'chat_code_copy', { outcome, current: currentAttempt })
    if (!currentAttempt) return
    setResult({ version, phase: outcome === 'copied' ? 'copied' : 'failed' })
    if (outcome === 'copied') {
      reset.current = window.setTimeout(() => {
        if (current === attempt.current) setResult(undefined)
      }, 2000)
    }
  }

  const notice = phase === 'copied' ? t('Code copied.')
    : phase === 'failed' ? t('Could not copy code. You can try again.') : ''

  return <>
    <Button type="button" variant="ghost-muted" size="sm"
      className="select-none motion-reduce:transition-none after:content-[attr(data-copy-label)]"
      aria-label={phase === 'failed' ? t('Retry copying code') : t('Copy code')}
      aria-busy={phase === 'pending'}
      data-copy-code={phase} data-copy-label={label[phase]} onClick={copy}>
      {phase === 'copied' ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
    </Button>
    {createPortal(<span className="sr-only" role="status">{notice}</span>, document.body)}
  </>
}

export function ChatCodeBlock({ node, children, ...props }: ComponentPropsWithoutRef<'pre'> & ExtraProps) {
  const blocks = useContext(ChatCodeSources)
  const start = node?.position?.start.offset
  const source = start === undefined ? undefined : blocks?.get(start)
  const code = <pre {...props}>{children}</pre>
  if (!source) return code
  return (
    <section className="chat-code-block">
      <div className="flex justify-end px-2 pt-1">
        <CopyCodeButton source={source} />
      </div>
      {code}
    </section>
  )
}
