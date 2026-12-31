import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { errorText } from '@/lib/ipc'
import { t } from '@/lib/i18n'
import { ErrorNote } from '../shell/common'

export function Decision({ question, options, answer }: {
  question: string; options?: string[]; answer: (value: string) => Promise<unknown>
}) {
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const choose = async (choice: string) => {
    if (busy || !choice.trim()) return
    setBusy(true)
    try {
      await answer(choice)
    } catch (e) {
      setError(errorText(e))
    } finally { setBusy(false) }
  }
  return <div className="grid gap-2 p-2 text-xs">
    <strong className="break-words">{question}</strong>
    <div className="flex flex-wrap gap-1">
      {options?.map((option) => <Button variant="outline" key={option} size="xs" className="h-auto max-w-full whitespace-normal break-all"
        disabled={busy} onClick={() => void choose(option)}>{option}</Button>)}
    </div>
    <form className="flex flex-wrap gap-1" onSubmit={(e) => { e.preventDefault(); void choose(value) }}>
      <Input aria-label={t('Your answer')} className="min-w-24 flex-1" value={value} onChange={(e) => setValue(e.target.value)} />
      <Button size="sm" type="submit" disabled={busy || !value.trim()}>{t('Answer')}</Button>
    </form>
    {error && <ErrorNote>{error}</ErrorNote>}
  </div>
}
