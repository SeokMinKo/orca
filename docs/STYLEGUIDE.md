# OrcaLite UI Style Guide

OrcaLite keeps the Orca design system. Token values live in `src/renderer/src/assets/main.css` (canonical); this file documents _roles and rules_, not values.

The identity is **monochrome and quiet**: neutral grays carry the chrome, color is reserved for state (selection, destructive, git decorations). The app mostly hosts other tools (terminals, CodeMirror, Markdown), so its own UI should recede and frame. When in doubt:

- Reach for **muted/accent/border** before color.
- Reach for **CSS variables** before hardcoded hex.
- Match the nearest primitive in `src/renderer/src/components/ui/` before writing custom CSS.

## Tokens

- A new token goes in `main.css` in both `:root` and `.dark`, is exposed in `@theme inline`, then used.
- Need a tint? `color-mix(in srgb, var(--token) N%, var(--background))` against an existing token, never a new hex, so light and dark stay in step.
- Tokens pair a **surface** with a **foreground** that meets contrast on it. Use them together.

| Role | Use it for | Don't use it for |
| --- | --- | --- |
| `background` | App canvas, default text on `foreground` | Cards, popovers, sidebar |
| `card` | Panels lifted off the canvas | The canvas itself |
| `popover` | Floating menus | Inline UI |
| `primary` | The single affirmative action in a flow | Decoration, hover, secondary actions |
| `secondary` | Lower-emphasis sibling of a primary | The affirmative action |
| `muted` | Captions, placeholders, disabled chrome | Body copy |
| `accent` | Hover and active fills of ghost buttons and rows | Solid filled buttons |
| `destructive` | Delete, irreversible actions, errors | Cancel |
| `border` / `input` / `ring` | Hairlines / field fills / focus outlines | Persistent decoration (`ring`) |
| `worktree-sidebar*`, `sidebar*` | The left column and pane lists | Other panels |
| `editor-surface` | The code editor | App chrome |
| `chat-*` | The conversation and its composer | Other panels |
| `--git-decoration-*`, `--diff-*` | Git status and diffs only | Any other state |

## Shell

- Every page is a `Frame`: the 40px rail, that page's own sidebar, and one rounded content card on `--shell-frame`.
- The 36px header row (`ContentHeader`, `.titlebar-left`) drags the window. Keep controls out of the traffic-light gutter (`.titlebar-traffic-light-pad`).
- Tabs are pills (`PillTab`: `rounded-md`, `h-pill`) with no underline, inside a labeled `role="tablist"`.
- Sidebar rows use `SideRow`; the current one carries `aria-current`.
- Command palette selection must not rely on flat `bg-accent`, which nearly vanishes on light surfaces.

## Typography, radius and elevation

- Sans is `Geist`. Mono is `var(--font-mono)` for paths, code and anything literal.
- Common sizes: 14px body and buttons, 13px sidebar rows, 12px sub-text and paths, 11px (`text-2xs`) metadata.
- Settings use `text-settings-heading` for section titles and `text-settings-detail` for help.
- Radii derive from `--radius`. Match the existing primitive; don't introduce a new one.
- Three elevations: `border` hairline, `shadow-xs` for outline buttons, `shadow-floating` for popups. Toasts use `shadow-notice`.

## Components

- Never reimplement headless behavior; extend the wrapper. Keep `data-slot` on roots and pass the caller's `className` last through `cn()`.
- **Buttons:** `default` once per flow; `secondary` or `outline` beside it; `ghost`/`ghost-muted` for icon buttons; `destructive` never for Cancel.
- **Icon buttons** go through `IconButton`, which gives them both a tooltip and an accessible name.
- **Dialogs** go through `FormDialog`: Enter submits, Esc cancels, errors stay inline, and a destructive choice says what is lost.
- **Fields** go through `Field`. Hints and extra buttons stay outside the label, so the control's name is only its label.
- **Icons:** `lucide-react` only, default stroke, color inherited from text. Loading is `<LoadingSpinner />`.
- **Scrollbars:** `.scrollbar-sleek`, `.scrollbar-editor` or `.worktree-sidebar-scrollbar`; don't write a fourth.

## UX rules

- **Copy must not overclaim.** Never imply the app did something without real result data. Be concise and specific; no "please", "simply" or "just".
- **Match feedback to duration:** under 100 ms none; under 1 s disabled only; under 3 s a label swap; longer, a stage or a spinner. A control must not resize mid-action.
- **Keep the way back quiet:** Cancel and Close are ghost buttons without color.
- Errors that need a decision are inline and retryable; toasts are for transient results.
- An empty state names the action that fills it.
- Unsaved text is never dropped silently.
- Respect reduced motion: `motion-reduce:` for movement, a still-but-working state for spinners.
