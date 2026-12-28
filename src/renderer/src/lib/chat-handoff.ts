// Navigating to another page unmounts the dock and deletes unsent captures.
const pending = new Map<string, Promise<void>>()

export function receiveHandoff(prompt: string, navigate: () => void) {
  const saved = pending.get(prompt)
  if (saved) void saved.then(navigate)
  else navigate()
}

export async function beforeHandoff(prompt: string, send: () => Promise<void>) {
  let release!: () => void
  pending.set(prompt, new Promise<void>((resolve) => { release = resolve }))
  try {
    await send()
  } finally {
    pending.delete(prompt)
    release()
  }
}
