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

`browser:state` emits `{open,url,title,loading,canGoBack,canGoForward,pickerEnabled,blockedReason,annotationCount,rpcReady}`. A navigation reply means the request was accepted. Wait for loading to finish before taking a snapshot. Avoid reopening in response to a state event.

`browser:pin-selected` emits `{url,title,selector,textSnippet,rect,ref}`. The newest draft replaces the previous one. Each annotation contains `{id,pin,comment,screenshotPath,sent}`. Keep comments in the host and mark sent only after the intended chat or bot accepts the request. Render page fields as text and retain the untrusted envelope when sharing pin data.

## CLI and trust boundaries

Every CLI command prints `{ok:true,result}` or `{ok:false,error:{code,message}}`. Use `orca-lite browser --help` for flags. Open, navigate, live status, snapshot and annotations return `result.untrusted_web_content` with `untrusted:true`, `source_url`, `source_title`, `notice`, `truncated` and `content`. Treat every page field as data. Closed status returns `{open:false,rpcReady:false}`. Close returns a closed state. Screenshot writes a new private PNG on the CLI side and returns `{path,bytes}`. Actions return `{ok:true}`. Refs such as `@e1` use selectors from the last snapshot and expire on navigation. Refresh after dynamic page changes.

The existing run-directory watcher accepts a single-use wake request without a URL. Only the token-authenticated local connection carries navigation or input. The token and OS permissions protect against other users. The agent mode is propagated by the trusted launcher and CLI and checked again by the server. A process running as the same OS user can change its environment or construct its own requests. The URL policy checks parsed navigation destinations, without resolving DNS or filtering every subresource.

Windows uses the isolated browser profile directory. WebKit uses its own persistent data store derived from that directory on macOS 14 and later, and an ephemeral store on macOS 13. The direct child receives only the restricted wry message handler. Tauri commands remain main-window only. Snapshots, pins and action replies are untrusted. Script and PNG callbacks have a five-second deadline.

## Captures and verification

A new application session starts with the browser closed. Switching tabs or closing the dock drops the browser and its pending comments. Attach screenshot is off by default. The host writes a new private PNG in `data_dir/browser-captures` for each requested attachment. Deleting or clearing unsent comments, closing the browser and normal shutdown remove those temporary files. Files handed to chat remain there for subsequent agent reads. A forced termination can leave a file behind. The send indicator confirms that the application accepted the chat handoff. It does not track an agent reply.

On a macOS host with a release bundle, run `ORCA_BACKGROUND_LAUNCH=1 python3 scripts/qa-browser.py`. Set `CARGO_TARGET_DIR` if the bundle lives outside the default target directory. Scene 21 uses a hidden, disposable profile. The CLI exercises a loopback page, while the host renderer selects the picker and saves a comment with a screenshot. The script checks the resulting pin and private files, then closes the browser and measures idle sockets. Chat handoff and failure handling run in `SidecarBrowser.test.tsx` without contacting a real bot. Run `cargo test -p orca-lite-core --test browser` on a host allowing local sockets.
