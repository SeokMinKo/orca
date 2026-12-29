# Browser integration contract

Use `browser` from `src/renderer/src/lib/browser.ts` in the main window. Subscribe to `browser:state` before querying status so a CLI open can select the dock. The child starts hidden. Pass the dock's viewport rectangle in CSS pixels and the current device pixel ratio, then set visibility. Update bounds on resize or scale changes. Hide it while a host overlay is active and use the last PNG as a placeholder. Close on tab removal or deactivation. A close destroys the child, session annotations, refs, token and endpoint.

## Main window commands

| Command | Payload | Result |
| --- | --- | --- |
| `browser_open` | `{url?}` with an absolute HTTP or HTTPS URL, or omit it for an empty tab | BrowserState |
| `browser_navigate` | `{url}` | BrowserState |
| `browser_status`, `browser_back`, `browser_forward`, `browser_reload`, `browser_close` | none | BrowserState |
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

`browser:state` emits `{open,url,title,loading,canGoBack,canGoForward,pickerEnabled,blockedReason,annotationCount,rpcReady,zoomFactor}`. A navigation reply means the request was accepted. Wait for loading to finish before taking a snapshot. Avoid reopening in response to a state event.

`browser:pin-selected` emits `{url,title,selector,textSnippet,rect,ref}`. The newest draft replaces the previous one. Each annotation contains `{id,pin,comment,screenshotPath,sent}`. Keep comments in the host and mark sent only after the intended chat or bot accepts the request. Render page fields as text and retain the untrusted envelope when sharing pin data.

## Browser preferences, page chat and credentials

Use the typed methods in `src/renderer/src/lib/browser.ts`. Command arguments use camelCase. Nested preferences, bookmark records and vault entries use snake_case. Timestamps are Unix milliseconds.

| Main-window command | Arguments | Result |
| --- | --- | --- |
| `browser_preferences`, `browser_preferences_save` | none, or `{prefs}` containing `default_chat_agent`, `chat_panel_width` and `bookmarks_bar_visible` | preferences including `zoom_by_origin`, or void on save |
| `browser_set_zoom` | `{factor}` in 0.5–2.0, with 1 for reset | `{zoomFactor}` plus `browser:state` |
| `browser_bookmarks_list` | `{folder?,url?}` | ordered bookmarks |
| `browser_bookmark_save` | `{id?,title,url,folder?,position?}` with zero-based position and existing ID for edits | saved bookmark |
| `browser_bookmark_remove`, `browser_bookmark_open` | `{id}` | void, or BrowserState |
| `browser_page_context` | `{maxChars?}` from 1 to 32000, default 8000 | wrapped `{text,annotations}` for this page, excluding sent pins and screenshot paths |
| `browser_chat_send` | `{threadId,message,includeContext,maxChars?,options?}`, see [skills in a message](agent-profiles.md#skills-in-a-message) | message ID |
| `browser_vault_list`, `browser_vault_match` | `{origin?}` for list, `{origin}` for match | metadata array |
| `browser_vault_add`, `browser_vault_update` | `{entry,password}` or `{id,entry,password?}` | metadata only |
| `browser_vault_remove` | `{id}` | void |
| `browser_vault_fill_login` | `{credentialRef,expectedOrigin}` or `{credentialId,expectedOrigin}` | login result below |

Choose from `agents_list` (installed providers have a path) and `bots_list` (saved bot slugs). The persisted choice is `{kind:"cli"|"bot",id,model?}`. For CLI agents use a registered workspace path with `thread_create({kind:"worktree",scope,agentId,mode})`. For bots use `kind:"bot"`, the slug as scope and the bot's agent and mode. Keep the thread ID per choice. Use `thread_messages({id})` and the existing agent events. Sending with context acquires the wrapped excerpt in Rust and passes it to the regular chat service without granting approval. Bot configuration and the thread's AccessMode still govern the turn. Model preferences do not override a provider's active account or a bot's model chain.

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

A new application session starts with the browser closed. Switching tabs or closing the dock drops the browser and its pending comments. Attach screenshot is off by default. The host writes a new private PNG in `data_dir/browser-captures` for each requested attachment. Deleting or clearing unsent comments, closing the browser and normal shutdown remove those temporary files. Files handed to chat remain there for subsequent agent reads. A forced termination can leave a file behind. The send indicator confirms that the application accepted the chat handoff. It does not track an agent reply.

On a macOS host with a release bundle, run `ORCA_BACKGROUND_LAUNCH=1 python3 scripts/qa-browser.py`. Set `CARGO_TARGET_DIR` if the bundle lives outside the default target directory. Scene 21 uses a hidden, disposable profile. The CLI exercises a loopback page, while the host renderer selects the picker and saves a comment with a screenshot. The script checks the resulting pin and private files, then closes the browser and measures idle sockets. Chat handoff and failure handling run in `SidecarBrowser.test.tsx` without contacting a real bot. Run `cargo test -p orca-lite-core --test browser` on a host allowing local sockets.

Run `ORCA_BACKGROUND_LAUNCH=1 python3 scripts/qa-browser-phase10a.py` against the rebuilt macOS release. Scene 22 uses a hidden disposable profile with its own temporary macOS keychain. The probe uses two loopback origins and a local echo CLI, switches between that provider and a saved bot, checks the stored chat envelope and compares the actual child bounds with the chat column. A random credential lives in the OS keychain for the test. The probe checks for exactly one authenticated POST, exercises blocked origins and manual takeover, scans the profile and command output for the marker, then removes the credential and checks for idle sockets. It never prints the marker. The toolbar shortcut check dispatches host keyboard events. Verify physical keyboard input with the child focused separately on each platform.

Run `python3 scripts/qa-item520-e2e.py --report report.json` against the same release for the composer. Stand-ins named like the agent CLIs record their arguments and input. The probe checks the saved model and effort of every agent across restarts, refused values, the shared skill list, and scene 23, which chooses and asks in a worktree, page and bot chat about a card, diff, file, terminal, web page and item list.

In the Browser tab, use the star to toggle the current bookmark. The pencil beside a saved page edits its folder and one-based position. Page chat keeps drafts and threads per agent and workspace while the tab is open. Attaching the page is opt-in for each message. CLI threads start with read access and a saved bot with its own; the access, the model, the effort and `@` skills can be chosen below the question. An agent without permission controls of its own asks before it runs in Ask. Use Settings → Browser & Vault to choose a default agent or manage credentials.
