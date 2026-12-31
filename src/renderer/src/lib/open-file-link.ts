import { toast } from 'sonner'
import { chatFolder, goTo, useApp } from '@/store/app-store'
import { insideOf, type FileLink } from './file-links'
import { report } from './ipc'
import { local } from './local'
import { activePlace } from './status-line'
import { t } from './i18n'

/** Shows a file an agent named in the editor, or for a bot without a worktree in the file manager. */
export function openFileLink({ path, line, column }: FileLink): void {
  const { open, slug } = activePlace(useApp.getState())
  if (!open) {
    if (slug !== null) {
      local.revealPath(path, chatFolder('bot', slug)).then(({ ok, reason }) => {
        if (!ok) toast.error(t('Could not open the file'), { description: reason ?? path })
      }, (error) => report(t('Could not open the file'), error))
    }
    return
  }
  const workspace = open.tree.path
  const inside = insideOf(workspace, path)
  if (inside === null) {
    toast.error(t('This file is outside the worktree'), { description: path })
    return
  }
  useApp.setState({ openFile: { workspace, path: inside, line, column } })
  goTo({ page: 'workspaces', tab: 'files', workspace })
}
