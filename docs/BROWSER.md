# Browser integration contract

Use `browser` from `src/renderer/src/lib/browser.ts` in the main window. Subscribe to `browser:state` before querying status so a CLI open can select the dock. The child starts hidden. Pass the dock's viewport rectangle in CSS pixels and the current device pixel ratio, then set visibility. Update bounds on resize or scale changes. Hide it while a host overlay is active and use the last PNG as a placeholder. Call `browser.hide()` when the tab, the dock or the page changes; it keeps the document, session, pins, recording and replay. Show the same child again by setting its bounds and visibility. Only the close button calls `browser.close()`, after asking while a recording or a replay runs. A close destroys the child, session annotations, refs, token and endpoint. `browser.open()` without a URL then restores the last page.

## Main window commands

| Command | Payload | Result |
| --- | --- | --- |
| `browser_open` | `{url?}` with an HTTP or HTTPS address, or omit it to keep the open page or restore the last one | BrowserState |
| `browser_navigate` | `{url}` | BrowserState |
| `browser_status`, `browser_back`, `browser_forward`, `browser_reload`, `browser_close` | none | BrowserState |
| `browser_hide`, `browser_show` | none, or the bounds to show at | BrowserState, without touching the page |
| `browser_stop` | none | BrowserState |
| `browser_find` | `{query,direction?,clear?}` | `{query,total,current}` |
| `browser_open_external` | `{url?}` | void |
| `browser_dialog_respond`, `browser_download_respond` | `{id,accepted,promptText?}`, `{id,allow}` | void |
| `browser_notice_clear` | none | void |
| `browser_set_bounds` | `{x,y,width,height,scaleFactor}` | void |
| `browser_set_visible` | `{visible}` | void |
| `browser_snapshot` | `{maxElements?}` from 1 to 200, default 100 | wrapped `{elements}` |
| `browser_screenshot` | none | `{pngBase64}` without a data URI prefix, up to 12 MiB decoded |
| `browser_click`, `browser_type`, `browser_scroll` | `{target}`, `{target,text,clear?}`, `{dx,dy,target?}` | `{ok:true}` |
| `browser_picker_set` | `{enabled}` | void |
| `browser_annotation_save` | `{comment,captureScreenshot?}` for the current validated draft. Only the host chooses the private PNG path | `{id}` |
| `browser_annotations_list` | `{all?}` defaults to unsent | wrapped `{annotations}` |
| `browser_annotation_delete`, `browser_annotation_mark_sent` | `{id}` | void |
| `browser_annotation_clear` | none | void |

`browser:state` emits `{open,visible,url,title,loading,canStop,canGoBack,canGoForward,pickerEnabled,blockedReason,annotationCount,rpcReady,zoomFactor,incognito,lastUrl,loadError,httpStatus,pendingDialog,pendingDownload,permissionNotice,activeRecording,activeReplay}`. A navigation reply means the request was accepted. Wait for loading to finish before taking a snapshot. Avoid reopening in response to a state event. `browser:reveal` notifies the main window to switch back to `:browser` when CLI `browser open`, `browser run`, or `browser record start` targets an already-open hidden browser.

`browser:pin-selected` emits `{url,title,selector,textSnippet,rect,ref}`. The newest draft replaces the previous one. Each annotation contains `{id,pin,comment,screenshotPath,sent}`. Keep comments in the host and mark sent only after the intended chat or bot accepts the request. Render page fields as text and retain the untrusted envelope when sharing pin data.

## Dock, shortcuts and page messages

The browser dock has a width of its own, 640 px at first, from 320 px up to the window minus 320 px (at least 560 px), while non-browser sidecar tabs keep their 560 px cap. The chat beside it keeps 260 px. Maximize hides the sidebar and the page without unmounting them, reserves macOS `titlebar-traffic-light-pad` clearance above the browser toolbar with `0px` horizontal overflow, and only updates the native child `bounds` (preserving login session, scroll offset, unsaved form inputs, and active recordings/replays). Going to another page restores the layout.

- **Scheme normalization**: Address bar inputs without a scheme are normalized by `browser_policy::normalize_browser_url` (`example.com` → `https://example.com`, `localhost:3000` / `127.0.0.1:8080` → `http://...`). Dangerous schemes (`javascript:`, `file:`, `data:`, `tauri:`, `ipc:`, `blob:`, `vbscript:`, `about:srcdoc`, metadata IPs, dev port `5183`) remain strictly blocked with an explicit notice.
- **`target="_blank"` & `window.open`**: Safe HTTP(S) popup requests navigate inside the same browser view instead of being silently dropped; blocked destinations display a clear notice.
- **Stop loading & load errors**: `browser_stop` interrupts active loads (`WKWebView.stopLoading` / `ICoreWebView2::Stop`) and clears the loading spinner immediately. Real network/DNS/TLS/process failures populate `loadError` and render an inline error overlay with `[다시 시도]` instead of an infinite spinner.
- **Native zoom, pinch & wheel**: Child-focused shortcuts (`Cmd/Ctrl + =/+`, `-`, `0`), macOS trackpad pinch magnification (`allowsMagnification` → `pageZoom`), Windows WebView2 zoom control/pinch, and trusted `Cmd/Ctrl + wheel` zoom stay synchronized with the toolbar percentage badge and persist per-origin in `browser-prefs.json` (`isTrusted` enforced on JS listeners).
- **Dialogs, confirmed downloads & permission notices**: Interactive JS `alert`/`confirm`/`prompt` (`browser:dialog-requested`) and safe downloads (`browser:download-requested`) present Airspace-safe `alertdialog` prompts (hiding the native webview while open) backed by Drop-safe native completion/deferral guards. Confirmed downloads save to a unique non-clobbering path inside the user's Downloads folder (`browser:download-finished`); dangerous executable/script extensions, path traversal, and downloads during automated replay are automatically blocked. During replay, JS dialogs are auto-handled non-blockingly (`browser:dialog-auto-handled`). Denied site permissions (camera, microphone, geolocation, notifications) emit `browser:permission-denied` and render a dismissible notice.
- **macOS < 14 notice**: On macOS versions earlier than 14 (`incognito: true`), WebKit uses an ephemeral data store and the browser shows a clear notice that sessions and cookies are not persisted.

| Keys (`Cmd` on macOS, `Ctrl` elsewhere) | Action |
| --- | --- |
| `L`, `R`, `[`, `]` | address, reload, back, forward |
| `F` | find in the page (`browser_find`); Enter and Shift+Enter move, Esc clears the marks, zero conflict with Chat `FindBar` |
| `Shift+M` | maximize or restore |
| `=` / `+`, `-`, `0` | zoom in, zoom out, reset zoom (works both host-focused and child-focused) |

The host handles them while the focus or the last click is in the browser; the chats beside the page keep their own `F`. With the page focused they arrive as `browser:shortcut` (`NSEvent` local monitor on macOS, `AcceleratorKeyPressed` on Windows). Ignore the ones with `handled: true` and all `zoom_*`, which `browser:zoom-key` covers.

## Browser preferences, page chat and credentials

Use the typed methods in `src/renderer/src/lib/browser.ts`. Command arguments use camelCase. Nested preferences, bookmark records and vault entries use snake_case. Timestamps are Unix milliseconds.

| Main-window command | Arguments | Result |
| --- | --- | --- |
| `browser_preferences`, `browser_preferences_save` | none, or `{prefs}` containing `default_chat_agent`, `chat_panel_width`, `bookmarks_bar_visible` and optionally `browser_dock_width` | preferences including `zoom_by_origin`, or void on save |
| `browser_set_zoom` | `{factor}` in 0.5–2.0, with 1 for reset | `{zoomFactor}` plus `browser:state` |
| `browser_bookmarks_list` | `{folder?,url?}` | ordered bookmarks |
| `browser_bookmark_save` | `{id?,title,url,folder?,position?}` with zero-based position and existing ID for edits | saved bookmark |
| `browser_bookmark_remove`, `browser_bookmark_open` | `{id}` | void, or BrowserState |
| `browser_page_context` | `{maxChars?}` from 1 to 32000, default 8000 | wrapped `{text,annotations}` for this page, excluding sent pins and screenshot paths |
| `browser_page_context_summary` | `{maxChars?}` | what a question would take along: title, address, characters, truncation, selection and pin |
| `browser_chat_send` | `{threadId,message,includeContext,maxChars?,options?}`, see [skills in a message](agent-profiles.md#skills-in-a-message) | message ID |
| `browser_vault_list`, `browser_vault_match` | `{origin?}` for list, `{origin}` for match | metadata array |
| `browser_vault_add`, `browser_vault_update` | `{entry,password}` or `{id,entry,password?}` | metadata only |
| `browser_vault_remove` | `{id}` | void |
| `browser_login_offer_respond` | see `src/renderer/src/lib/browser.ts` | the answer to "save this login?" |
| `browser_vault_never`, `browser_vault_never_set` | `{origin}`, `{origin,never}` | whether this site is never asked about |
| `browser_vault_fill_login` | `{credentialRef,expectedOrigin}` or `{credentialId,expectedOrigin}` | login result below |

Choose from `agents_list` (installed providers have a path) and `bots_list` (saved bot slugs). The persisted choice is `{kind:"cli"|"bot",id,model?}`. For CLI agents use a registered workspace path with `thread_create({kind:"worktree",scope,agentId,mode})`. For bots use `kind:"bot"`, the slug as scope and the bot's agent and mode. Keep the thread ID per choice. Use `thread_messages({id})` and the existing agent events. Sending with context acquires the wrapped excerpt in Rust and passes it to the regular chat service without granting approval. Bot configuration and the thread's AccessMode still govern the turn. Model preferences do not override a provider's active account or a bot's model chain.

After a sign-in with a login the vault does not have, or with another password for one it has, the browser asks whether to save it. The page script only tells the host, over a channel whose token the page cannot read. The password stays in the Rust process for at most three minutes and never reaches the main window, a log or a recording. "Never for this site" is kept in `data_dir/browser-vault-never.json`. A login form that sends to another site of the same service keeps that site as `action_origin`.

Vault input contains `name`, `origin`, `username` and optional `username_selector`, `password_selector`, `submit_selector`. Keep the password separate and clear the input after submission. Omitted or empty update passwords retain the current secret. Use a pipe with `vault add --password-stdin` (one terminal newline removed, 2400 UTF-8 bytes maximum). CLI vault administration uses the same private index and OS store even while the browser is closed. Never record the value, the management command payload or an injection script.

## Phase 10B playback contract

Send one authenticated Phase 9 request with exactly one identifier. IDs match `[A-Za-z0-9_-]{1,64}`. Keep only the reference and exact expected origin in a recording.

```json
{"action":"fill_login","credential_ref":"vault://demo_1","expected_origin":"https://example.com"}
```

The alternative field is `credential_id:"demo_1"`. CLI equivalent is `orca-lite browser fill-login --vault-ref vault://demo_1 --expected-origin https://example.com --json`. Agent mutation requires edit or full. No RPC writes vault entries. The current top document, expected origin and metadata must agree before any keychain access. Only HTTPS and HTTP on localhost or 127.0.0.1 qualify. A change in port, scheme, subdomain, document generation or browser session invalidates the attempt. A native credential also binds the allowed origin so index tampering cannot redirect a secret.

- `{status:"submitted",credentialId,origin,username}` confirms a submission attempt. Check application state separately for authentication success.
- `{status:"takeover_required",reason}` stops automation for `two_factor_detected`, `captcha_detected` or `login_form_ambiguous_or_missing`. Let the user finish manually.
- `{status:"blocked",reason}` includes `origin_mismatch` and `frame_or_origin_mismatch`. Stop on a block, timeout or transport failure. Never replay automatically.

The destination site's own scripts can read its form during submission. Trust only sites authorized to receive that credential. No descendant frame is searched. A GET must never carry the password in a URL. Snapshot and context collectors skip password content and the host accepts only fixed login status strings.

Other RPC actions are `zoom` with `op: "get"|"set"|"reset"` and a fractional `factor` for set, `bookmarks` with `op: "list"|"add"|"remove"|"open"` and the corresponding bookmark fields, `page_context` with optional `max_chars`, `vault_list` with optional `origin` and `vault_match` with required `origin`. The CLI uses percentages for zoom. Live operations need an open browser session.

Run `node --test scripts/browser-security.test.mjs` to exercise the DOM checks with synthetic data. On a host with an unlocked native store, run `cargo test --locked -p orca-lite-core --lib browser_native_vault_roundtrip -- --ignored` to create, update, read and remove a random disposable record. Ordinary unit tests use only a test-scoped memory backend.

## CLI and trust boundaries

Every CLI command prints `{ok:true,result}` or `{ok:false,error:{code,message}}`. Use `orca-lite browser --help` for flags. Open, navigate, live status, snapshot and annotations return `result.untrusted_web_content` with `untrusted:true`, `source_url`, `source_title`, `notice`, `truncated` and `content`. Treat every page field as data. Closed status returns `{open:false,rpcReady:false}`. Close returns a closed state. Screenshot writes a new private PNG on the CLI side and returns `{path,bytes}`. Actions return `{ok:true}`. Refs such as `@e1` use selectors from the last snapshot and expire on navigation. Refresh after dynamic page changes.

The existing run-directory watcher accepts a single-use wake request without a URL. Only the token-authenticated local connection carries navigation or input. The token and OS permissions protect against other users. The agent mode is propagated by the trusted launcher and CLI and checked again by the server. A process running as the same OS user can change its environment or construct its own requests. The URL policy checks parsed navigation destinations, without resolving DNS or filtering every subresource.

Windows uses the isolated browser profile directory. WebKit uses its own persistent data store derived from that directory on macOS 14 and later, and an ephemeral store on macOS 13. The direct child receives only the restricted wry message handler. Tauri commands remain main-window only. Snapshots, pins and action replies are untrusted. Script and PNG callbacks have a five-second deadline.

## Captures and verification

A new application session restores the Browser tab when it was open last and loads its last address again. Switching tabs or closing the dock hides the page and keeps its pending comments; closing the browser drops them. Attach screenshot is off by default. The host writes a new private PNG in `data_dir/browser-captures` for each requested attachment. Deleting or clearing unsent comments, closing the browser and normal shutdown remove those temporary files. Files handed to chat remain there for subsequent agent reads. A forced termination can leave a file behind. The send indicator confirms that the application accepted the chat handoff. It does not track an agent reply.

On a macOS host with a release bundle, run `ORCA_BACKGROUND_LAUNCH=1 python3 scripts/qa-browser.py`. Set `CARGO_TARGET_DIR` if the bundle lives outside the default target directory. Scene 21 uses a hidden, disposable profile. The CLI exercises a loopback page, while the host renderer selects the picker and saves a comment with a screenshot. The script checks the resulting pin and private files, then closes the browser and measures idle sockets. Chat handoff and failure handling run in `SidecarBrowser.test.tsx` without contacting a real bot. Run `cargo test -p orca-lite-core --test browser` on a host allowing local sockets.

Run `ORCA_BACKGROUND_LAUNCH=1 python3 scripts/qa-browser-phase10a.py` against the rebuilt macOS release. Scene 22 uses a hidden disposable profile with its own temporary macOS keychain. The probe uses two loopback origins and a local echo CLI, switches between that provider and a saved bot, checks the stored chat envelope and compares the actual child bounds with the chat column. A random credential lives in the OS keychain for the test. The probe checks for exactly one authenticated POST, exercises blocked origins and manual takeover, scans the profile and command output for the marker, then removes the credential and checks for idle sockets. It never prints the marker. The toolbar shortcut check dispatches host keyboard events. Verify physical keyboard input with the child focused separately on each platform.

Run `python3 scripts/qa-item520-e2e.py --report report.json` against the same release for the composer. Stand-ins named like the agent CLIs record their arguments and input. The probe checks the saved model and effort of every agent across restarts, refused values, the shared skill list, and scene 23, which chooses and asks in a worktree, page and bot chat about a card, diff, file, terminal, web page and item list.

In the Browser tab, use the star to toggle the current bookmark. The pencil beside a saved page edits its folder and one-based position. Page chat keeps drafts and threads per agent and workspace while the tab is open. The page goes along with every message until **Include page context** is turned off, which then holds for all agents until the app restarts. The line above the button shows its title, site, size and whether a selection or pin is included, and warns about an empty page. CLI threads start with read access and a saved bot with its own; the access, the model, the effort and `@` skills can be chosen below the question. An agent without permission controls of its own asks before it runs in Ask. Use Settings → Browser & Vault to choose a default agent or manage credentials.

## Phase 10B action recording, hybrid replay, extraction, and Action List

Phase 10B adds structured browser action recording, three-mode playback (`hybrid`, `deterministic`, `agent`), Shadow DOM value extraction, first-class `@` browser skill synchronization, a Settings Action List UI, and CLI pipeline execution.

### Recording and password protection

Use `녹화 시작` in the `:browser` toolbar (under More browser tools in a narrow dock) and the controls in the recording bar (`일시정지`/`재개`, `값 추출`, `중지·저장`, `취소`) or the `browser_record_*` commands (`browser_record_start`, `browser_record_pause`, `browser_record_resume`, `browser_record_stop`, `browser_record_state`, `browser_record_add_extract`, `browser_record_discard`).

- **Semantic multi-anchors**: Recorded DOM steps store multiple resilient anchors (`css`, `ariaLabel`, `role`, `text`, `labelText`, `name`, `testId`, `urlPattern`) so minor DOM edits still resolve deterministically.
- **Zero-byte password masking**: Typing into `input[type="password"]` (including fields converted after focus or injected dynamically) or invoking Vault auto-login never writes plaintext passwords to recordings, logs, memory, or exports. The recorder replaces password entries with a `vault_login` step referencing only `vault://<credential_id>` (or `vault://unassigned` until bound) and `expectedOrigin`. Sensitive OTP and payment fields are skipped.
- **Shadow DOM extract picker**: During recording, toggling `값 추출` activates the Phase 9 Shadow DOM picker to emit `browser:extract-picked` and add structured `extract` steps (`single_text`, `single_attr`, `list`, `table`, `regex`, `agent_json`).

- **Page questions**: A `confirm` or `prompt` answered while recording becomes a `dialog` step. A replay gives that answer only to the same question; numbers in it may differ. Any other question is declined, as before.
- **Typed logins**: A login saved during a recording replaces `vault://unassigned` in its `vault_login` step. A login that stays unassigned stops the replay with `vault_unassigned`.
- **What cannot be recorded**: frames of another origin and closed shadow roots.

### Playback modes, loop guards, and manual takeover

Actions persist privately (`0600`) in `data_dir/browser-actions.json` and run via `browser_action_run`, `browser_action_resume`, `browser_action_cancel`, and `browser_action_status` (events: `browser:recorder-state`, `browser:extract-picked`, `browser:playback-state`, `browser:actions-changed`).

- **`hybrid` (default)**: Runs deterministically at $0 LLM cost first, using multi-anchor matching and Rust Vault Blind Auto-Fill (`fill_login`). Only when a step fails due to UI drift does the configured Agent (inheriting `agent_defaults` or using per-action Model/Effort overrides) inspect a sanitized `untrusted_web_content` snapshot to propose a single repair selector/ref.
- **`deterministic`**: Pure local replay with zero LLM calls (`agent_json` extraction is disallowed).
- **`agent`**: The configured Agent guides each DOM step using the recorded sequence as a procedure while Vault logins remain exclusively in Rust Blind Auto-Fill (zero credential bytes ever reach an Agent).
- **Usable pages**: A page that never stops loading, as with adverts or long polls, counts as ready once its document is usable for two seconds. A sign-in may pass through other sites; nothing is done there until it is back on an allowed origin. When an earlier session is still signed in, the login steps are skipped.
- **Loop guards**: Self-healing enforces strict caps (`MAX_HEAL_RETRIES_PER_STEP = 2`, `MAX_TOTAL_HEAL_ATTEMPTS = 4`) plus `(step, url, selector)` visited-state deduplication. Exceeding the guard pauses immediately with `takeover_required` (`loop_guard_exceeded`).
- **Safety stops**: `two_factor_detected`, `captcha_detected`, `login_form_ambiguous_or_missing`, and `loop_guard_exceeded` pause execution with `takeover_required` and offer explicit `재개` (Resume), `건너뛰고 계속` (Skip), `다시 시도` (Retry) or `중단` (Cancel) controls without auto-bypass. `재개` omits `skip`, so the core goes on after a login the user finished and repeats any other step. Origin violations (`origin_mismatch`, `cross_origin_redirect`, `frame_or_origin_mismatch`, `navigation_blocked`) and `password_field` targets stop immediately as `blocked`.

### Value extraction, `@` browser skills, Post-Action, and Settings Action List

- **Untrusted outputs boundary**: Every extracted `outputs` map is always wrapped in `untrusted_web_content` (`untrusted: true`, `source_url`, `source_title`, `notice`, `truncated`, `outputs`). When an agent invokes `orca-lite browser run` (`ORCA_LITE_AGENT=1`), top-level `outputs` is stripped so agents only see the untrusted envelope.
- **First-class `@` browser skill sync**: Saving, renaming, duplicating, importing, or deleting an action atomically updates `user-skills.json` (`source: "browser_action"`) and emits `browser:actions-changed`. Both `@` skill popovers (`SkillPicker`) and `Skills` (`SkillsPage`) subscribe to `browser:actions-changed` so renames from either Skills (`user_skill_rename`) or Settings (`browser_action_rename`) stay immediately synchronized while preserving immutable `id`, `skillId`, and `vault://` bindings. Sending a chat turn with `@<action-name>` executes the action and passes its `untrusted_web_content` outputs to the active Agent turn.
- **Settings → Browser & Vault (Action List)**: Provides search, inline Rename, description/mode/allowed-origins/Agent + Model·Effort editing (`agent_defaults` inheritance vs action override), full Step Detail Editor (multi-anchors, step reorder/add/delete, Vault `vault://` dropdown, extract columns), Post-Action configuration (`agent_prompt` with `{{outputs}}` and/or follow-up `automationId`), Test Run with live `outputs` JSON preview, CLI command copy, and strict JSON Export/Import (`format: "orca-lite-browser-action"`, `version: 1`, `deny_unknown_fields`, 0B secrets).
- **CLI pipeline**:
  - `orca-lite browser run <action_id_or_name> [--agent <id>] [--model <m>] [--effort <e>] [--mode hybrid|deterministic|agent] [--json]`
  - `orca-lite browser actions list|status|cancel` and `orca-lite browser actions resume <run_id> [--skip]`
  - `orca-lite browser record start [--url <url>]`, `pause`, `resume`, `status`, `extract '<step-json>'`, `stop [--name <slug> --title <t> --description <d> --mode <m>]`, `discard`

Run `ORCA_BACKGROUND_LAUNCH=1 python3 scripts/qa-wave-a-e2e.py --report report.json` against a rebuilt macOS release to verify Scene 24 end-to-end (live recording, $0 deterministic replay, hybrid self-healing, loop guard, 2FA/CAPTCHA takeover, cross-origin block, `@` browser skill rename & chat handoff, CLI JSON pipeline, Settings Action List Export/Import, UTF-8/UTF-16 0B secret audit, and Track A2 Automation Visual Schedule Builder Rust/UI parity).

## Phase 11A reliability hardening (Replay · Vault · Page Chat · Scene 27)

- **Adaptive polling & page health during replay**: Deterministic DOM steps (`click`, `type`, `select`, `check`, `key`, `extract`) and Vault steps (`vault_login`, `vault_fill`) poll adaptively up to `step.timeoutMs` (default `10000` ms, validated `100..=60000`) and advance as soon as delayed DOM elements or SPA login modals appear. `click` executes `el.click()` before reporting status (`click_failed` on exception). Network load failures (`load_failed`), navigation timeouts (`navigation_timeout`), and HTTP `4xx`/`5xx` main-frame responses (`http_error`) fail replay cleanly instead of reporting `completed`.
- **Main-frame-only `blockedReason`**: macOS `WKNavigationDelegate` (`isMainFrame`) and Windows WebView2 (`add_FrameNavigationStarting` via `NavigationStartingEventHandler`) isolate subframe policies so benign embedded `data:`/`blob:`/`about:srcdoc` iframes never set main-frame `blockedReason` or abort replay with `navigation_blocked`, while dangerous subframe protocols (`javascript:`, `file:`, `tauri:`, `ipc:`, metadata IPs) are still silently cancelled.
- **Vault SPA & React 17+ hardening**: `browser_login.js` fills username/password even when the submit button starts `:disabled` and waits up to 3 s for it to enable before submitting; detects React 17+ root-delegated `preventDefault()` on `window` bubble phase while still blocking plain un-prevented GET forms with 0B password leakage in URLs; and ignores passive reCAPTCHA v3 `.grecaptcha-badge` / `size=invisible` elements while still pausing on interactive CAPTCHA challenges.
- **Page Chat context**: `"Include page context"` defaults to **ON** (`browserPageContext: true`) and retains the user's toggle across consecutive sends. `browser_page_context_summary` displays a pre-send badge (title, host, character count, truncation, selection, active pin) and warns on empty/canvas/error pages. `browser_page_context` retries once on `"Browser page changed"` during SPA navigation and prioritizes: (1) dragged text selection, (2) active unsaved pin (`activePin`), (3) viewport-visible text ahead of offscreen boilerplate, and (4) compact structure (headings, tables, `http`/`https` links), always wrapped in `untrusted_web_content` with 0B Vault password exposure.
- **Live E2E verification (Scene 27)**: Run `ORCA_BACKGROUND_LAUNCH=1 python3 scripts/qa-phase11a-e2e.py --report report.json` against the rebuilt signed macOS release to verify all 5 Phase 11A axes (maximize/restore + traffic-light clearance + >560px dock + non-destructive resize, tab/Settings hide lifecycle + close confirmation + App Restart cookie/`localStorage`/`last_url` persistence + CLI reveal, scheme normalization + `target="_blank"` + Stop/load-error + Find + dialogs + confirmed/blocked downloads + native zoom/magnify, takeover resume + 1.5s delayed modal/DOM + disabled button/React 17+/v3 badge/`data:` iframe/GET block/HTTP 500, and Page Chat default-ON/prioritized context + UTF-8/UTF-16 0B secret audit).

## Phase 11B: Resume-from-Failure Autonomous Loop, Closed-Loop Self-Hardening, Recording & 2-Step Vault Extensions, and Scene 28

Phase 11B extends browser action playback from single-selector repair to a full **`Observe → Act (1 action) → Verify`** autonomous continuation loop paired with **Closed-Loop Self-Hardening**, recording/2-step Vault extensions, `:browser` Quick Run, Chat Takeover delivery, and real-provider verification.

### Resume-from-Failure Autonomous Loop (`Observe → Act → Verify`)

- **Visible-first observation snapshot (`observe`)**: Replaces raw DOM-head slicing with viewport-prioritized interactive ranking (`inModal && inViewport` → `inViewport` → `nearViewport` → offscreen), filtering out hidden/zero-area/`aria-hidden` elements, reporting open modals (with close button selector/ref), visible alerts/errors, viewport body summary, scroll coordinates, and a scroll-aware FNV-1a `domFingerprint`. Sensitive and password fields emit `state.sensitive: true` with **0B password values**; temporary viewport screenshots (`ai-obs-*.png`, `0600`, RAII-deleted on drop) are automatically skipped whenever `hasPasswordField === true`. All page data is redacted and wrapped inside `<untrusted_web_content>...</untrusted_web_content>`.
- **Expanded autonomous action protocol (`AutonomousAction`, `deny_unknown_fields`)**: Supports `click`, `type`, `select`, `press_key` (allowlisted safe keys), `scroll`, `wait`, `navigate` (strictly within `allowedOrigins`), `dismiss_popup`, `skip_step`, `resume_recorded(fromStepIndex)` (returns immediately to `$0` deterministic playback), `extract`, `complete`, and `request_takeover`.
- **Resuming from any stopped point (`browser_action_resume`)**: Both `takeover_required` and `failed` (`resumable: true`) runs can be resumed with `mode`:
  - `'retry'` (`재시도`): retries the failed step deterministically.
  - `'ai_resume'` (`AI로 여기서부터 이어가기`): starts the autonomous `Observe → Act → Verify` loop right from the stopped step (even for `deterministic` actions).
  - `'skip'` (`이 스텝 건너뛰기`): skips the failed step and continues deterministically.
  - `'abort'` (`중단`): cancels cleanly, clears `activeReplay`, and never mutates the saved recording.
  - `takeover_required` keeps the Phase 11A `재개` behavior (omitting `skip` skips completed Vault login) and adds `AI로 여기서부터 이어가기`. While the AI runs, the replay bar displays action count, provider, and last action with `중단` active.
- **Strict safety guardrails**: `AutonomousLoopGuard` enforces per-step (`default 8`, hard max `12`) and per-run (`default 20`, hard max `30`) turn caps plus `(url, dom_fingerprint, action)` repeat and `A → B → A → B` cycle detection (`loop_guard_exceeded`). Vault logins remain strictly inside Rust Blind Auto-Fill (0B secrets to LLMs). Irreversible payment, checkout, purchase, transfer, account-deletion, and final-submit actions (EN + KO) force `takeover_required` (`sensitive_action_confirmation`) before execution.
- **Real & offline AI provider integration (`agents::ask_browser_ai`)**: Invokes the configured CLI provider (`claude` with `--no-session-persistence` and `--tools ""` when text-only or `--tools Read --add-dir <captures>` when a screenshot is attached; falls back to installed built-in CLIs if absent). Supports `ORCA_LITE_BROWSER_AI_CMD` for deterministic offline/CI verification.

### Closed-Loop Self-Hardening (`RecoveryPatch`, `troubleshootingGuide`, Backups & 1-Click Rollback)

- **Strict Success Gate**: Recovery patches are synthesized and applied **only** after an autonomous run completes end-to-end. Failed, cancelled, blocked, or paused runs never mutate `browser-actions.json` or `browser-action-backups.json`.
- **Structured patch synthesis & persistence (`0600`, `deny_unknown_fields`, 0B secrets)**:
  - Verified autonomous recovery actions (e.g., optional popup-dismiss click, scroll, updated multi-anchor selector) are safely spliced at the failed step while preserving original `vault_login` / `vault_fill` steps and trailing `extract` steps verbatim, allowing Run 2+ to execute deterministically at **$0 (`aiCalls === 0`)**.
  - Failure symptom, cause, resolution, and execution guidance accumulate in `troubleshootingGuide` (automatically injected into future AI recovery prompts and editable in Settings → Browser & Vault → `보강·가이드`), alongside `recoveryHistory` audit entries.
  - Pre-patch snapshots are saved privately (`0600`) in `data_dir/browser-action-backups.json` (up to `MAX_BACKUPS_PER_ACTION = 10` per action). Applied runs display **`회귀 보강 완료 (vN · 변경 내역/가이드 보기 · 1클릭 되돌리기)`** with instant lossless rollback (`browser_action_rollback`).
- **Hard safety validator (`validate_recovery_patch`)**: Enforced on **both** auto-apply and manual-apply paths:
  - Hard-blocked (`origin_expansion_blocked`, `vault_step_modification_blocked`, `secret_leak_blocked`, `dangerous_scheme_blocked`, `password_field_blocked`, `invalid_step_blocked`): auto-apply is blocked, secret/scheme-tainted patches are never written to disk, and manual apply unconditionally rejects them (UI disables `변경 적용`).
  - Sensitive actions (`sensitive_action_blocked`): blocked on auto-apply; manual apply requires explicit user confirmation (`confirmSensitive: true` / checkbox).
  - Per-action `recoveryMode`: `'auto'` (default ON for safe patches with 1-click rollback) or `'manual'` (queues `pendingRecoveryPatch` for explicit user review via `browser_action_apply_patch` / `browser_action_dismiss_patch`).

### Recording Extensions, 2-Step Vault Login, Quick Run & Chat Delivery

- **Recording extensions**: Records coalesced `scroll` (≥ 40 px), special keys (`Tab`, `Escape`, `ArrowUp/Down/Left/Right`), multiline `<textarea>` / `contenteditable` `Enter` (`multiline: true`, no form submit), `reload`, SPA `back`/`forward`, `file_input` (blocking credential/traversal paths), live single-step delete (`browser_record_delete_step`) and undo (`browser_record_undo_step`), and `recordedViewport`. Non-ASCII / Korean display names (e.g. `"네이버 메일 확인"`) automatically generate collision-free safe ASCII `@` slugs (`neibeo-meil-hwakin`) while preserving the original display name.
- **2-step Vault login & post-submit verification**: `browser_login.js` handles multi-step logins (Screen 1 email/username → `다음`/`Next` → up to 10 s async wait for Screen 2 password input → Blind Auto-Fill → `role="button"` or Enter submit), still stopping immediately on 2FA/CAPTCHA or origin mismatch with 0B password exposure. Post-submit `login_outcome` detects visible login error alerts when the page remains on the login URL (`login_failed`).
- **Step expectations (`StepExpectation`)**: Any action step accepts optional `expect: { urlContains?, selector?, textContains?, timeoutMs? }` verified after execution (`expectation_failed` on timeout).
- **`:browser` Quick Run & Chat `@브라우저스킬` Takeover delivery**: Toolbar `저장된 액션 실행` lists saved actions in an Airspace-safe dropdown menu. When a `@브라우저스킬` chat turn pauses on Takeover/failure and later finishes via manual resume, `browser:action-run-completed` carries `chatContext` and `lib/action-results.ts` renders the extracted values once per `runId` inside the originating chat as XSS-escaped plain text marked as untrusted web content.
- **New Tauri & CLI commands**:
  - Tauri (main-window only): `browser_record_delete_step`, `browser_record_undo_step`, `browser_action_versions`, `browser_action_rollback`, `browser_action_apply_patch`, `browser_action_dismiss_patch`, `browser_action_update_guide`, `browser_action_set_recovery_mode`.
  - CLI: `orca-lite browser actions resume <run_id> [--skip] [--mode retry|ai_resume|skip|abort] [--agent <id>] [--model <m>]`, `actions versions|rollback|recovery-mode|patch-apply|patch-dismiss`, and `record undo|delete-step <index>`.
- **Live E2E verification (Scene 28, `qa::PHASE11B`)**:
  - Offline mock (all 5 axes): `ORCA_BACKGROUND_LAUNCH=1 python3 scripts/qa-phase11b-e2e.py --app <OrcaLite.app> --provider mock --report report.json`
  - Real host CLI provider (Axis 1 complex mutated SPA self-hardening closed loop + Run 2 `$0` deterministic replay + 1-click rollback + 0B secret scan): `ORCA_BACKGROUND_LAUNCH=1 python3 scripts/qa-phase11b-e2e.py --app <OrcaLite.app> --provider real --provider-agent claude --report report-real.json`

## Phase 11B Frozen Contract Summary

- **Latest QA Scene number**: **Scene 28 (`qa::PHASE11B`)** in `src-tauri/src/qa.rs`, `src-tauri/src/lib.rs`, and `scripts/qa-scenes.js`.
- **`BrowserState` (`browser:state` & `browser_status`)**:
  ```ts
  {
    open: boolean, visible?: boolean, url: string, title: string,
    loading: boolean, canStop?: boolean, canGoBack: boolean, canGoForward: boolean,
    pickerEnabled: boolean, blockedReason: string | null, annotationCount: number,
    rpcReady: boolean, zoomFactor: number, incognito?: boolean, lastUrl?: string | null,
    loadError?: { code: number, domain: string, message: string, url: string } | null,
    httpStatus?: number | null,
    pendingDialog?: { id: string, kind: 'alert' | 'confirm' | 'prompt', message: string, defaultText: string | null, origin: string } | null,
    pendingDownload?: { id: string, filename: string, url: string, origin: string, totalBytes: number | null } | null,
    permissionNotice?: { kind: string, origin: string, message: string } | null,
    activeRecording?: boolean, activeReplay?: boolean
  }
  ```
- **`PageContext` & `PageContextSummary` (`browser_page_context` / `browser_page_context_summary`)**:
  - `PageContext`: `{ untrusted_web_content: { untrusted: true, source_url, source_title, notice, truncated, content: { text, annotations, activePin?, selection?, summary?: PageContextSummary } } }`
  - `PageContextSummary`: `{ url, title, charCount, truncated, hasSelection, hasActivePin, annotationCount, viewportChars?, totalBodyChars?, headingsCount?, tableCount?, linkCount?, emptyBody, emptyReason }`
- **`ActionStep.timeoutMs` & `ActionStep.expect`**: Optional adaptive polling deadline (`100..=60000` ms, default `10000`) and post-step `StepExpectation` (`urlContains`/`selector`/`textContains`/`timeoutMs`).
- **`browser_action_resume` & `PlaybackState` / `ActionRunResult`**:
  - `browser_action_resume({ runId, skip?, mode?, agent?, model? })`: supports both `takeover_required` and `failed` (`resumable: true`) runs (`mode`: `'retry' | 'ai_resume' | 'skip' | 'abort'`).
  - `ActionRunResult` carries `resumable`, `autonomousUsed`, `aiCalls`, `aiProvider`, `aiLatencyMs`, `aiTrace`, `recovery` (`RecoveryResult`), and `chatContext` (`ChatRunContext`).
- **Maximize & non-destructive lifecycle API**:
  - Renderer store (`src/renderer/src/store/app-store.ts`): `browserMaximized`, `browserWidth`, `browserFills`, `setBrowserMaximized`, `toggleBrowserMaximized`, `setBrowserWidth`, `maxBrowserWidth`.
  - Native child bounds & visibility (`src/renderer/src/lib/browser.ts`): `browser.hide()`, `browser.show(bounds?, scaleFactor?)`, `browser.setBounds(bounds, scaleFactor)` (up to `16384×16384` / 40M px², never destroys the child), and `browser:reveal` event to focus `:browser` when CLI `browser open`/`browser run` targets a hidden session.
