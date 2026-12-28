# OrcaLite sidecar plugins

A sidecar is a local package that appears in the Dock and the independent sidecar window. The same folder or ZIP can supply macOS and Windows runners. You can install, inspect, approve, disable, reorder, and remove packages under **Settings → Appearance → Sidecar plugins**.

## Develop and distribute a package

Put `sidecar.json` at the root of a folder or ZIP. Keep the files your manifest names in that folder.

```text
service-status/
  sidecar.json
  refresh.sh
  refresh.ps1
  panel/                 # Custom panels only
    index.html
    style.css
    app.js
```

Start with [the cards example](../examples/sidecar-cards-v2/) or [the panel example](../examples/sidecar-panel-v2/). The generated templates use the destination folder's name as their ID.

```sh
orca-lite sidecar init ./service-status --template cards
orca-lite sidecar validate ./service-status
orca-lite sidecar pack ./service-status --out ./service-status.zip
orca-lite sidecar validate ./service-status.zip
orca-lite sidecar install ./service-status.zip
orca-lite sidecar trust service-status
orca-lite sidecar trust service-status --approve HASH_FROM_PREVIOUS_COMMAND
orca-lite sidecar refresh service-status
orca-lite sidecar list
orca-lite sidecar disable service-status
orca-lite sidecar enable service-status
orca-lite sidecar reorder service-status briefing-sample
orca-lite sidecar uninstall service-status
```

Use `--template panel` for a custom panel. `install` also accepts a folder. `remove` is an alias of `uninstall`. Reordering puts the named IDs first, followed by the others in their prior order. To distribute an update, share the new folder or ZIP. The user can remove the existing installation and import the replacement, then review its new hash. Removal deletes the installed files, data, and approval, so export any data you need first.

## Manifest v2

[The JSON Schema](../schemas/sidecar-manifest.v2.schema.json) describes the manifest and includes the cards data format under `#/$defs/cards`. `validate` checks assets and paths in addition to the manifest and reports warnings, file counts and the package hash.

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Use `2`. An omitted version or `1` uses the original manifest and cards format. |
| `id`, `title` | A unique ID (1–48 lowercase ASCII letters, digits and hyphens, starting with a letter or digit) and the tab title. |
| `version`, `minAppVersion` | Package and minimum application versions in SemVer format. |
| `description`, `author`, `icon` | Metadata shown in Settings. Use a supported icon name such as `gauge`, `layout-dashboard`, `book-open`, or an emoji. |
| `mode`, `dataFile`, `panel` | `cards`, `markdown`, `html`, or `panel`. `dataFile` names the relative output path. For `panel`, specify a local HTML entry point. |
| `enabled`, `order`, `defaultVisible` | `enabled` defaults to true. Lower `order` appears first. `defaultVisible` marks the preferred tab when no saved selection applies. |
| `refresh`, `refreshCommand`, `refreshIntervalSec` | One refresh runner, either structured or in the original shell-line form. Omitting the interval or setting it to 0 makes refresh manual. A schedule has a minimum ten-second interval. |
| `botSlug` | A local bot to receive questions. With no bot specified, questions go through the active worktree chat or the app's current chat destination. |
| `actions` | Up to 16 declared actions. Each has an `id`, `label`, `kind` and optional `icon`. Its payload is a `url`, `prompt`, or `run` runner, according to its kind. A runner may set `timeoutSec`. |
| `permissions` | `exec`, `network`, `envAllow`, `askBot`, `openUrl`, and `actions`. The last field lists the permitted action IDs. Permissions default to off or empty. |
| `sample` | Adds a sample-data indicator. |

Version 1 packages such as `briefing-sample` work with their original manifests. Version 1 `html` is sanitized static markup and runs under an empty iframe sandbox.

### Runners on macOS and Windows

Both `refresh` and an action's `run` accept a single runner or separate `macos` and `windows` entries.

```json
{
  "macos": { "shell": "system", "command": "sh refresh.sh" },
  "windows": { "shell": "powershell", "command": "& ./refresh.ps1" }
}
```

`System` selects the system shell (sh on macOS and cmd on Windows). `PowerShell` runs the command under PowerShell. `Direct` passes `args` directly to an executable without a shell. A direct command can name a program in PATH, an absolute executable, or a package-relative path beginning with `./`. All runners start in the package directory. Write output to `ORCA_LITE_SIDECAR_DATA_FILE`. Refresh uses a 60-second timeout, and native actions use their declared timeout or the default. The process tree is governed by the runner's timeout.

### Approval and package boundaries

- Installation starts without approval. Approve the full SHA-256 shown after reviewing permissions and files. Changes to the manifest, scripts, HTML, CSS, or other package assets require a new approval. A CLI approval also refreshes any open desktop views. The generated data file and its designated temporary outputs are excluded from the hash. Hidden files are omitted from distribution.
- Commands such as install, remove, enable, disable and approval are restricted to the user by the CLI. Agent and sender environments are rejected by `only_the_user` when they try to grant trust or install executable packages.
- Packages accept confined relative paths and reject Zip-Slip, symlinks, platform-reserved paths and oversized input. Validation limits include a 10 MiB uncompressed total, 1,024 entries, and 16 directory levels. An executable or panel asset cannot use the writable data-file exemption.
- Native commands run as the user. They receive a small base environment and the names explicitly included in `envAllow`. `network` records a native command's declared use during review. The OS permissions of an approved native process govern its access.
- Disabling removes the plug-in tab and stops future scheduled refreshes and package file watches. An in-progress native command still follows its process timeout.

## Tier 1 · Cards v2

`dataFile` contains a JSON object with `sections`, and optional `summary`, `updatedAt`, `isSample`, `search`, `filters`, `metrics`, and `actions`. Set `search: true` for text search across card contents and table rows. Set `filters: true` for chips generated from card `tags`. Each section has a title and card items. Add `collapsed` to make the section foldable and set its initial state. Add `table` with named columns and arrays of scalar row values, and `metrics` with labels, scalar values, and optional units, trends and status tones. Card `fields` show key/value details and accept either `label` or `key`. Both cards and the whole document can list manifest action IDs.

| Kind | Required permission | Result |
| --- | --- | --- |
| `open_url` | `openUrl` and the action ID | Opens a validated HTTP or HTTPS link in the system browser. |
| `ask_bot` | `askBot` and the action ID | Sends a non-empty prompt of up to 8 KiB to the connected chat. |
| `run_action` | `exec` and the action ID | Revalidates the approved tree and runs the manifest's named runner. The output and errors are shown alongside the action. |

Existing v1 card fields, including `url` and `promptForBot`, keep their legacy behavior. Their v2 equivalents require the associated permission.

## Tier 2 · Interactive panels

Use `mode: "panel"` and `panel: "panel/index.html"`. Reference CSS and JavaScript beside the entry HTML using local relative paths. The loader bundles them into a self-contained document and stamps a strict content policy before any package code runs. Use data URLs for images and fonts. The iframe uses an opaque origin, a script-only sandbox and a no-referrer policy. The host's `frame-src 'none'` stays in force, and the document restricts network connections, nested frames, objects and form submissions. Tauri's asset nonce permits the bundled scripts under the host CSP. Attach event handlers with `addEventListener` in a bundled script.

The app creates a frame only for the active approved tab and discards it on tab switches, disablement, closure or package changes. Local bridge calls go to the parent with `postMessage`. The parent accepts messages only from the current frame window and the `orca-sidecar-panel/v1` protocol.

```js
const protocol = 'orca-sidecar-panel/v1'
parent.postMessage({ protocol, id: 1, method: 'getContext', params: {} }, '*')
```

Use a unique integer or a short string as `id` and an object for `params`. A response is `{ protocol, id, ok: true, result }` or `{ protocol, id, ok: false, error: { code, message } }`. Check `event.source === parent`, the protocol and the pending ID before using an answer. Payloads are limited to 16 KiB and only the listed parameters are accepted.

| Method | Parameters | Result |
| --- | --- | --- |
| `getContext` (`getData` alias) | `{}` | `{ sidecar, theme, data, permissions, actions }`. Metadata and action descriptors are read-only copies. `data` is null until the first successful collection. |
| `refresh` | `{}` | Runs the approved refresh under the existing lock. Requires `exec`. Fetch context again to read new data. |
| `askBot` | `{ prompt }` | Sends a non-empty UTF-8 prompt up to 8 KiB. Requires `askBot`. |
| `openExternal` | `{ url }` | Opens an HTTP or HTTPS URL. Requires `openUrl`. |
| `invokeAction` | `{ id }` | Runs a manifest-declared action from the approved package and returns its result. Its ID and kind must be allowed by `permissions`. |

See [the panel client](../examples/sidecar-panel-v2/panel/app.js) for request IDs, replies, rendering and the action buttons. While developing, test pre-approval blocking and reapproval by editing a bundled file after approving it. Verify that switching tabs or disabling the plug-in removes the frame and prevents any further calls from it.
