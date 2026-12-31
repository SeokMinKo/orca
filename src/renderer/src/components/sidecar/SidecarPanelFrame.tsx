import { useLayoutEffect, useRef, useState } from 'react'
import { call, log } from '@/lib/ipc'
import { botPrompt, httpAddress, PANEL_PROTOCOL, runSidecarAction, sidecarBlocked, type Sidecar, type SidecarData } from '@/lib/sidecar'
import { useLoad } from '@/lib/use-load'
import { t } from '@/lib/i18n'
import { ErrorNote } from '../shell/simple-controls'
import { SidecarBlocked } from './SidecarBlocked'

type PanelDocument = { id: string; sha256: string; protocol: string; html: string }
type Params = Record<string, string>
type PanelError = { code: string; message: string }
type Request = { protocol: string; id: string | number; method: string; params: Params }
const encoder = new TextEncoder()

const failure = (code: string, message: string): PanelError => ({ code, message })

function errorDetails(error: unknown): PanelError {
  if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' &&
      'message' in error && typeof error.message === 'string') {
    return failure(error.code, error.message)
  }
  return failure('action_failed', error instanceof Error ? error.message : String(error))
}

function boundedParams(request: Request): boolean {
  if (Object.keys(request).length !== 4 || Object.prototype.toString.call(request.params) !== '[object Object]') return false
  const fields = Object.keys(request.params)
  if (fields.length > 1 || request.method.length > 64) return false
  for (const key of fields) {
    const value = request.params[key]
    if (key.length > 32 || typeof value !== 'string' || value.length > 8192) return false
  }
  return encoder.encode(JSON.stringify(request)).byteLength <= 16_384
}

function requireParams(params: Params, key?: string): void {
  const keys = Object.keys(params)
  if (key ? keys.length !== 1 || keys[0] !== key : keys.length !== 0) {
    throw failure('invalid_params', 'Unexpected panel parameters')
  }
}

async function execute(sidecar: Sidecar, method: string, params: Params): Promise<unknown> {
  if (!sidecar.sha256 || !sidecar.permissions || !sidecar.trusted || sidecarBlocked(sidecar) || !sidecar.enabled) {
    throw failure('untrusted', t('The package needs approval'))
  }
  const request = { id: sidecar.id, sha256: sidecar.sha256 }
  const effect = (effect: { kind: 'open_url'; url: string } | { kind: 'ask_bot'; prompt: string }) =>
    call('sidecar_panel_effect', { ...request, effect })
  switch (method) {
    case 'getContext':
    case 'getData': {
      requireParams(params)
      const data = await call<SidecarData>('sidecar_context', request)
      return {
        sidecar: { id: sidecar.id, title: sidecar.title, version: sidecar.version, icon: sidecar.icon },
        theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
        data: data.mode === 'panel' ? data.data : null,
        permissions: sidecar.permissions,
        actions: sidecar.actions?.filter(({ id }) => sidecar.permissions?.actions.includes(id))
          .map(({ id, label, icon, kind }) => ({ id, label, icon, kind })) ?? []
      }
    }
    case 'refresh':
      requireParams(params)
      if (!sidecar.permissions.exec) throw failure('permission_denied', t('This package cannot refresh'))
      return call('sidecar_refresh', request)
    case 'askBot':
      requireParams(params, 'prompt')
      if (!sidecar.permissions.askBot) throw failure('permission_denied', t('This package cannot send questions'))
      if (!botPrompt(params.prompt)) throw failure('invalid_prompt', t('Enter a question of up to 8 KB'))
      return effect({ kind: 'ask_bot', prompt: params.prompt })
    case 'openExternal':
      requireParams(params, 'url')
      if (!sidecar.permissions.openUrl) throw failure('permission_denied', t('This package cannot open links'))
      if (!httpAddress(params.url)) throw failure('invalid_url', t('Use an HTTP or HTTPS URL'))
      return effect({ kind: 'open_url', url: params.url })
    case 'invokeAction': {
      requireParams(params, 'id')
      const { id } = params
      if (!sidecar.permissions.actions.includes(id)) throw failure('permission_denied', t('The action is not declared'))
      const result = await runSidecarAction(sidecar, id)
      if (result.kind === 'open_url') {
        if (!httpAddress(result.url)) throw failure('invalid_url', t('Use an HTTP or HTTPS URL'))
        await effect({ kind: 'open_url', url: result.url })
      }
      if (result.kind === 'ask_bot') {
        if (!botPrompt(result.prompt)) throw failure('invalid_prompt', t('Enter a question of up to 8 KB'))
        await effect({ kind: 'ask_bot', prompt: result.prompt })
      }
      return result
    }
    default:
      throw failure('unsupported_method', 'Unsupported panel method')
  }
}

/** Tauri replaces the marker in index.html and puts the nonce in the host CSP. srcdoc inherits it. */
export function panelSource(html: string, nonce: string | undefined): string {
  return nonce && /^[0-9]{1,39}$/.test(nonce)
    ? html.replaceAll('<script data-orca-panel-script', `<script nonce="${nonce}" data-orca-panel-script`)
    : html
}

function PanelDocumentFrame({ source, sidecar, onDenied }: {
  source: PanelDocument; sidecar: Sidecar; onDenied: (error: PanelError) => void
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const latest = useRef({ sidecar, onDenied })
  latest.current = { sidecar, onDenied }
  useLayoutEffect(() => {
    let active = true
    let running = 0
    const onMessage = async (event: MessageEvent<Request>) => {
      if (!iframeRef.current?.contentWindow || event.source !== iframeRef.current?.contentWindow || event.origin !== 'null') return
      const request = event.data
      if (!request || request.protocol !== PANEL_PROTOCOL || typeof request.method !== 'string') return
      if (!(Number.isSafeInteger(request.id) || typeof request.id === 'string' && request.id.length > 0 && request.id.length <= 64)) return
      const target = iframeRef.current?.contentWindow
      const respond = (body: object) => {
        if (active && target && iframeRef.current?.contentWindow === target) {
          target.postMessage({ protocol: PANEL_PROTOCOL, id: request.id, ...body }, '*')
        }
      }
      if (!boundedParams(request)) return respond({ ok: false, error: failure('invalid_params', 'Invalid panel payload') })
      if (running >= 8) return respond({ ok: false, error: failure('busy', 'Too many pending panel requests') })
      running++
      try {
        const result = await execute(latest.current.sidecar, request.method, request.params)
        respond({ ok: true, result })
      } catch (problem) {
        const error = errorDetails(problem)
        log('warn', 'sidecar_panel_request_denied', { id: latest.current.sidecar.id, method: request.method, code: error.code })
        respond({ ok: false, error })
        if (active && ['disabled', 'untrusted', 'changed', 'not_found', 'invalid_package'].includes(error.code)) latest.current.onDenied(error)
      } finally {
        running--
      }
    }
    window.addEventListener('message', onMessage)
    return () => {
      active = false
      window.removeEventListener('message', onMessage)
    }
  }, [])
  const nonce = document.querySelector<HTMLScriptElement>('#orca-panel-nonce')?.nonce
  const documentHtml = panelSource(source.html, nonce)
  return <iframe ref={iframeRef} title={sidecar.title} sandbox="allow-scripts" referrerPolicy="no-referrer"
    srcDoc={documentHtml} className="min-h-0 w-full flex-1 border-0 bg-background" />
}

export function SidecarPanelFrame({ sidecar, onChanged }: { sidecar: Sidecar; onChanged: () => void }) {
  const [denied, setDenied] = useState<PanelError | null>(null)
  const panel = useLoad(`sidecar-panel:${sidecar.id}:${sidecar.sha256}`, async () => {
    try {
      const source = await call<PanelDocument>('sidecar_panel', { id: sidecar.id })
      if (source.id !== sidecar.id || source.sha256 !== sidecar.sha256 || source.protocol !== PANEL_PROTOCOL) {
        throw failure('changed', t('The package changed while it was loading'))
      }
      return source
    } catch (error) {
      setDenied(errorDetails(error))
      throw error
    }
  })
  if (denied) {
    if (['untrusted', 'changed'].includes(denied.code)) {
      return <SidecarBlocked sidecar={sidecar} reason={denied.code} onChanged={() => {
        setDenied(null)
        onChanged()
        void panel.reload()
      }} />
    }
    return <ErrorNote>{denied.message}</ErrorNote>
  }
  return panel.data ? <PanelDocumentFrame key={panel.data.sha256} source={panel.data} sidecar={sidecar} onDenied={setDenied} />
    : <p role="status" className="p-3 text-xs text-muted-foreground">{t('Loading panel…')}</p>
}
