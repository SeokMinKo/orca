import '@/assets/chat-find.css'
import { memo } from 'react'
import { highlight, type Highlight } from '@/lib/textHighlight'

/** Text with the matches of a search in it. */
export const Marked = memo(function Marked({ text, find }: { text: string; find?: Highlight }) {
  return highlight(text, find)
})
