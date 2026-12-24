import './assets/main.css'
import './assets/markdown-preview.css'
import { createRoot } from 'react-dom/client'
import { bootstrap, useApp } from './store/app-store'
import { call, errorText, log } from './lib/ipc'
import { installBodyOverlayAttributes } from './lib/overlay-interaction/body-overlay-attributes'
import { listenToTerminals } from './lib/terminal-feed'
import { applyTheme } from './lib/theme'

function installErrorLog(): void {
  window.addEventListener('error', (event) => {
    log('error', 'page_error', {
      message: event.message,
      source: event.filename,
      line: event.lineno,
      stack: (event.error as Error | undefined)?.stack ?? null
    })
  })
  window.addEventListener('unhandledrejection', (event) => {
    log('error', 'page_rejection', { reason: errorText(event.reason) })
  })
  document.addEventListener('securitypolicyviolation', (event) => {
    log('error', 'csp_violation', { directive: event.effectiveDirective, blocked: event.blockedURI })
  })
  for (const level of ['error', 'warn'] as const) {
    const print = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
      print(...args)
      log(level, `console_${level}`, { message: args.map(errorText).join(' ').slice(0, 4000) })
    }
  }
}

const isSidecar = new URLSearchParams(location.search).get('window') === 'sidecar'

/** Two frames after React commits, the first one is on screen; a covered window may never get them. */
function reportReady(): void {
  if ('__ORCA_LITE_HIDDEN' in window) {
    call('ui_ready', { painted: false }).catch((error) => log('error', 'snapshot_failed', { reason: errorText(error) }))
    return
  }
  const send = (painted: boolean): void => {
    clearTimeout(fallback)
    call('ui_ready', { painted }).catch((error) => log('warn', 'ui_ready_failed', { reason: errorText(error) }))
  }
  const fallback = setTimeout(() => send(false), 1500)
  requestAnimationFrame(() => requestAnimationFrame(() => send(true)))
}

installErrorLog()
installBodyOverlayAttributes()
if (!isSidecar) {
  listenToTerminals()
}

const root = createRoot(document.getElementById('root')!, {
  onUncaughtError: (error) => log('error', 'render_error', { reason: errorText(error) }),
  onCaughtError: (error) => log('error', 'render_error', { reason: errorText(error) })
})

// Each window loads only its own page.
const page = isSidecar
  ? import('./components/sidecar/SidecarWindowApp').then((module) => module.SidecarWindowApp)
  : import('./App').then((module) => module.App)

Promise.all([page, bootstrap(!isSidecar)])
  .then(([Page]) => {
    let stopTheme = applyTheme(useApp.getState().settings.theme)
    useApp.subscribe((state, previous) => {
      if (state.settings.theme !== previous.settings.theme) {
        stopTheme()
        stopTheme = applyTheme(state.settings.theme)
      }
    })
    root.render(<Page onReady={reportReady} />)
  })
  .catch((error) => {
    applyTheme('system')
    root.render(
      <p role="alert" className="p-10 text-sm text-destructive">
        OrcaLite could not start: {errorText(error)}
      </p>
    )
  })
