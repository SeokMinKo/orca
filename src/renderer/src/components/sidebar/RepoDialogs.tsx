import { HookReview } from './HookReview'
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { thisComputer } from '@/lib/keyboard/shortcut-platform'
import { baseName } from '@/lib/format'
import { call, errorText, type Repo, type Worktree } from '@/lib/ipc'
import { useLoad } from '@/lib/use-load'
import { goTo, preferredAgent, refreshRepos, updateSettings, useApp } from '@/store/app-store'
import { Textarea } from '@/components/ui/textarea'
import { t } from '@/lib/i18n'
import { AgentPicker, ModePicker } from '../chat/AgentPicker'
import { Field, FormDialog } from '../shell/common'

const close = (): void => useApp.setState({ dialog: null })

function useSubmit(): {
  busy: boolean
  error: string | null
  run: (work: () => Promise<void>) => Promise<void>
} {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, run }
}

function AddRepo() {
  const [path, setPath] = useState('')
  const { busy, error, run } = useSubmit()
  return (
    <FormDialog
      title={t('Add repository')}
      description={t`Choose a Git repository on ${thisComputer()}. Its files stay where they are.`}
      submit={busy ? t('Adding') : t('Add')}
      busy={busy}
      disabled={!path.trim()}
      error={error}
      onClose={close}
      onSubmit={() =>
        run(async () => {
          const id = await call<number>('repo_add', { path })
          await refreshRepos()
          const repo = useApp.getState().repos?.find((r) => r.id === id)
          if (repo?.worktrees[0]) {
            goTo({ page: 'workspaces', workspace: repo.worktrees[0].path })
          }
          close()
        })
      }
    >
      <Field
        label={t('Folder')}
        action={
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() =>
              run(async () => {
                const picked = await call<string | null>('repo_pick')
                if (picked) {
                  setPath(picked)
                }
              })
            }
          >
            {t('Browse')}
          </Button>
        }
      >
        <Input
          autoFocus
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="~/projects/app"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          className="font-mono text-xs"
        />
      </Field>
    </FormDialog>
  )
}

function AddWorktree({ repo }: { repo: Repo }) {
  const main = repo.worktrees[0]
  const [branch, setBranch] = useState('')
  const [base, setBase] = useState(main?.branch ?? 'HEAD')
  const [path, setPath] = useState('')
  const [prompt, setPrompt] = useState('')
  const agentId = useApp((state) => preferredAgent(state.agents, state.settings.agentId)?.id ?? '')
  const [mode, setMode] = useState(useApp.getState().settings.mode)
  const branches = useLoad(`branches:${repo.id}`, () => call<string[]>('git_branches', { workspace: main.path }))
  const { busy, error, run } = useSubmit()
  return (
    <FormDialog
      title={t`New worktree in ${repo.name}`}
      description={t('A separate folder with its own branch, so work here does not touch your other checkouts.')}
      submit={busy ? t('Creating') : t('Create')}
      busy={busy}
      disabled={!branch.trim() || !base.trim()}
      error={error}
      onClose={close}
      onSubmit={() =>
        run(async () => {
          const created = await call<string>('worktree_add', { repoId: repo.id, branch, base, path: path || null })
          await refreshRepos()
          if (prompt.trim()) {
            updateSettings({ mode })
            useApp.setState({ ask: { kind: 'worktree', scope: created, prompt: prompt.trim() } })
          }
          goTo({ page: 'workspaces', workspace: created, ...(prompt.trim() && { tab: 'chat' }) })
          close()
          toast.success(t`Worktree ${branch.trim()} created`)
        })
      }
    >
      <HookReview repo={repo} />
      <Field label={t('New branch')}>
        <Input
          autoFocus
          value={branch}
          onChange={(e) => setBranch(e.target.value)}
          placeholder="feature/login"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
      </Field>
      <Field label={t('Start from')} hint={t('A branch, tag or commit')}>
        <Input
          value={base}
          onChange={(e) => setBase(e.target.value)}
          list="worktree-bases"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
        />
        <datalist id="worktree-bases">
          {branches.data?.map((name) => <option key={name} value={name} />)}
        </datalist>
      </Field>
      <Field label={t('Folder')} hint={t('Left empty, OrcaLite makes one in its own data folder')}>
        <Input
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder={t('Automatic')}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          className="font-mono text-xs"
        />
      </Field>
      <Field label={t('First instruction')} hint={t('Optional. The agent starts on it as soon as the worktree is ready.')}>
        <Textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      </Field>
      {prompt.trim() ? (
        <div className="flex flex-wrap gap-2">
          <AgentPicker value={agentId} onChange={(id) => updateSettings({ agentId: id })} />
          <ModePicker value={mode} onChange={setMode} />
        </div>
      ) : null}
    </FormDialog>
  )
}

function RemoveWorktree({ repo, tree }: { repo: Repo; tree: Worktree }) {
  const [force, setForce] = useState(false)
  const [deleteBranch, setDeleteBranch] = useState(false)
  const { busy, error, run } = useSubmit()
  return (
    <FormDialog
      title={t`Remove ${tree.branch ?? baseName(tree.path)}?`}
      description={
        <>
          {t('Deletes the folder')} <span className="font-mono text-xs break-all">{tree.path}</span> {t('with its chats and terminals.')}
        </>
      }
      submit={busy ? t('Removing') : force ? t('Force remove') : t('Remove')}
      destructive
      busy={busy}
      disabled={tree.changes > 0 && !force}
      error={error}
      onClose={close}
      onSubmit={() =>
        run(async () => {
          try {
            await call('worktree_remove', { repoId: repo.id, path: tree.path, force, deleteBranch })
          } finally {
            await refreshRepos()
          }
          close()
        })
      }
    >
      <HookReview repo={repo} path={tree.path} />
      {error && !tree.changes && (
        <label className="flex gap-2 text-sm">
          <Checkbox checked={force} onCheckedChange={(v) => setForce(v === true)} />
          {t('Force remove even if archive fails. Uncommitted edits will be lost.')}
        </label>
      )}
      {tree.changes > 0 ? (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={force} onCheckedChange={(v) => setForce(v === true)} />
          {t`Discard ${tree.changes} uncommitted ${tree.changes === 1 ? 'change' : 'changes'} and force removal even if archive fails`}
        </label>
      ) : null}
      {tree.branch ? (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={deleteBranch} onCheckedChange={(v) => setDeleteBranch(v === true)} />
          {t`Also delete the branch ${tree.branch}`}
        </label>
      ) : null}
    </FormDialog>
  )
}

function RemoveRepo({ repo }: { repo: Repo }) {
  const { busy, error, run } = useSubmit()
  return (
    <FormDialog
      title={t`Remove ${repo.name} from OrcaLite?`}
      description={t('The repository and its worktrees stay on disk. Its open terminals close.')}
      submit={t('Remove')}
      busy={busy}
      error={error}
      onClose={close}
      onSubmit={() =>
        run(async () => {
          await call('repo_remove', { id: repo.id })
          await refreshRepos()
          close()
        })
      }
    />
  )
}

export function RepoDialogs() {
  const dialog = useApp((state) => state.dialog)
  switch (dialog?.kind) {
    case 'add-repo':
      return <AddRepo />
    case 'add-worktree':
      return <AddWorktree repo={dialog.repo} />
    case 'remove-worktree':
      return <RemoveWorktree repo={dialog.repo} tree={dialog.tree} />
    case 'remove-repo':
      return <RemoveRepo repo={dialog.repo} />
    default:
      return null
  }
}
