import { keptMap } from './kept'

/** The chat last open in each place (worktree:<path> or bot:<slug>). */
export const openedChats = keptMap<number | 'new'>('chat-open')
