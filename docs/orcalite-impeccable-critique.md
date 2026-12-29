# OrcaLite Final UI Critique & Polish Report (`Impeccable` v4.13.22)

- **Branch**: `rust-lite-impeccable-polish` (base `rust-lite` HEAD `29cbac381586ac5e7d44364281620149583120a7`)
- **Design Standard**: `Impeccable` v4.13.22 (`pbakaus/impeccable` — `craft-floor.md`, `critique-rubric.md`, `polish.md`, `audit.md`, **Operate Mode**) + `docs/STYLEGUIDE.md`
- **Visual Audit Harness**: Live macOS WKWebView Scene 26 (`qa::IMPECCABLE`, `scripts/qa-impeccable-e2e.py` + `scripts/qa-scenes.js`) capturing **32 full-resolution real PNG screenshots** (16 surfaces × Light & Dark across `900px`, `1280px`, and `1440px` viewports) plus live computed-style DOM accessibility, layout, contrast, focus-ring, `tabular-nums`, Airspace, nested-card, and chrome-emoji telemetry.
- **Verification Status**: All measurements below are confirmed from live host macOS WKWebView verification on the built release bundle (`OrcaLite.app`): strict Scene 26 (`qa-impeccable-e2e.py`, **12/12 assertions PASS** including `vertical_overlap_zero`, **32/32 valid non-blank PNGs**), `qa-launch.py`, `qa-sidecar.py`, prior E2E suites (Scenes 22–25 + `qa-browser`), `contrast.test.ts`, Vitest (`50/50` files, `1,140/1,140` tests), `verify-lite-guardrails.mjs` (`489` files, `0` problems), `node --test` (`732/732`), Rust workspace tests (`355/355` core, `cli`, `daemon`, full `orca-lite --lib` **`59 passed; 0 failed; 1 ignored`**), macOS `cargo clippy` (`0` warnings), and Windows `check-windows-types.sh` (`0` warnings).

---

## 1. Executive Summary

Across Phases 1–6 (Phase 10A, Phase 10B, Wave A, Wave B, and existing core workspace views), OrcaLite accumulated four major UI surface groups:

1. **Chat Main & Local Bots**: Main workspace chat, bot chat/items/orchestration, composer `Agent` / `Access` / `Model & Effort` / `Skills` controls, `@` skill popover, 0px horizontal overflow discipline.
2. **Conversation UX & Sidecar**: In-chat `FindBar`, cross-chat `ChatSearch`, `ChatNavigator` turn outline & persisted pins, unified right docking rail (`네비게이터` ↔ `사이드 챗` ↔ `:browser 페이지 Chat`), `SidecarAskBar` + `ContextChip` preview.
3. **Built-in `:browser`**: Top toolbar (URL, Zoom, Bookmarks bar, Vault, Recorder controls, Element Pin), docked Page Chat, native WKWebView child Airspace non-overlap contract.
4. **Settings & Automations**: Agent Model/Effort defaults, Browser Vault & Action List editor, Automations visual Schedule Builder with natural-language summary and next-3-run preview.

Under **Operate Mode** (precision, restraint, quiet monochrome chrome, crisp keyboard/WCAG AA ergonomics, zero decorative ornament), the audit identified concrete mechanical and structural defects in code + live renders, plus the three Wave B adjacent polish items. All defects were resolved with **zero new npm or Cargo dependencies**, preserving `package.json`, `package-lock.json`, `Cargo.lock`, the `≤ 30 MB` release bundle target, and the lightweight `SidecarWindowApp` lazy boundary (`3.46 kB` JS / `69.39 kB` CSS).

---

## 2. Before → After Quantitative Matrix

| Metric / Gate | Before Polish (Baseline / CP1 Audit) | Post-CP2 Live Scene 26 | Final Confirmed Live Scene 26 (`qa-impeccable-e2e.py` Strict Mode) | Target |
|---|---|---|---|---|
| **Horizontal overflow (`900px`/`1280px`/`1440px`, Light & Dark)** | `0px` (but cramped 3-col & unguarded dock) | **`0px`** across all **32/32** captures | **`0px`** across all **32/32** captures (`overflow_x_px: 0`) | `0px` |
| **`SidecarDock` `overflow-x: hidden`** | Missing on `<aside aria-label="Sidecar">` | **`true`** (all docked captures) | **`true`** (all docked captures; static guardrail + mutation tested) | `true` |
| **`900px` 3-col central `<main>` width** | `268px` (chat + dock), `212px` (`:browser`) | **`376px`** (Light `376px`, Dark `376px`); `:browser` `260px` | **`376px`** (Light `376px`, Dark `376px`; `>= 360px` floor enforced) | `>= 360px` |
| **Raw Unicode emoji / pictograph icons in UI chrome** | **1** (`Orchestration.tsx:234` `'✓ Keep open'`) | **`0`** across all 32 captures | **`0`** (`raw_chrome_emoji.count: 0`; `<Check>` SVG + guardrail ban) | `0` |
| **Nested bordered cards in `<main>`** | **3–4 levels** (`Schedules`/`ScheduleBuilder`, `BrowserActionSettings`, `SidecarPluginSettings`) | **`0`** (`nested_cards_max: 0` across all 32 captures) | **`0`** (`nested_cards_max: 0` across all 32 captures) | `0` |
| **One-sided accent bars on rounded boxes** | `0` | **`0`** | **`0`** | `0` |
| **Eyebrow / kicker labels above headings** | `0` | **`0`** | **`0`** | `0` |
| **WCAG AA text & placeholder contrast** | Code audit min **`2.47:1`** (`text-muted-foreground/60`); `--chat-hint` `3.03–3.07:1`; `--destructive` on tint `4.08:1` | `1,535` live DOM elements checked; **`13` failures** (min `3.04:1`) across 5 remaining token/placeholder pairs | **`2,003` live DOM elements checked, `0` failures, `min_ratio: 4.57:1`** (and exact sRGB token pairs `>= 4.87:1` in `contrast.test.ts`) | `0` failures, `>= 4.5:1` |
| **Focus-visible rings (incl. native `<select>`)** | **48** native `<select>` missing focus ring; Light `--ring` `2.37–2.58:1` | **`448 / 448` pass** (`0` failures) | **`448 / 448` pass** (`0` failures; Light `--ring` `4.74:1` bg / `4.35:1` sidebar, Dark `4.18:1` / `3.03:1`) | `0` failures, `>= 3.0:1` |
| **`tabular-nums` on numeric counters, diffs, versions, cron** | 12+ surfaces missing `tabular-nums` | `84` checked, **`12` missing** (`DiffView` `<td>`, `ScheduleBuilder` cron badge, `SettingsPage` version badge) | **`84 / 84` pass, `0` missing** (`tabular_nums_ok: true`) | `0` missing |
| **SideChat `confirm` picker lock & popover cleanliness** | Agent/Mode/Model/Snapshot/Quotes unlocked during `confirm`; open/closing popovers overlapped in `ux-sidechat-confirm-1280` | All 4 pickers `disabled=true` (Light & Dark), **visual bug**: 2 ghost `SelectContent` popovers overlapped during `confirm` | **`sidechat_confirm_pickers_locked: true` + `0` ghost popovers visually verified** (`AgentPicker`/`ModePicker`/`ModelPicker` auto-close on lock + Scene 25/26 unmount settle) | Locked + `0` ghost popovers |
| **`ItemBoard` `900px` card wrapping & bottom padding** | `Needs you` action buttons clipped out of column | Wrapped cleanly, bottom card edge clipped ~6px by internal scroll lane | **Natural full-height expansion with comfortable `12px` (`pb-3`) bottom padding** (`auto-rows-[minmax(max-content,1fr)]`, `flex-col` list without nested scroll trap, `pb-6` board) | Full card + clean bottom inset |
| **Native `:browser` Airspace overlap count** | `0` | **`0`** (`1440px` & `900px`, Light & Dark) | **`0`** (`airspace_overlap_count: 0`) | `0` |
| **Markdown `<pre>` / sibling `<footer>` vertical overlap** | R1 Blind QA caught **`7–8px` overlap** on initial `1440px` WKWebView render (`M-1`: `RenderGrid` + classic `15–17px` `<pre>` horizontal scrollbar) | Present on `chat-main-1440` before R2/R2b fix | **`0`** (`vertical_overlap_zero` enforced in Scene 26; `flex-col` message list & `<article>`, `.markdown-body { display: flow-root }`, `overflow-y: hidden` + sleek `8px` `<pre>` scrollbar, and synchronous `Markdown.tsx` `useLayoutEffect` `data-hscroll="1"` → `overflow-x: scroll` reflow before first paint) | `0` (`vertical_overlap_zero`) |
| **Console / runtime errors during full 32-shot E2E** | `0` | **`0`** | **`0`** (`console_error_count: 0`) | `0` |

---

## 3. `craft-floor` Checklist Verification

| Craft-Floor Dimension | Audit Finding (Before) | Remediation (CP2 + CP3) | Verification Evidence |
|---|---|---|---|
| **Contrast (Text & Placeholders ≥ 4.5:1)** | 6 CSS/class failures in CP1 (`2.47:1`–`4.08:1`) plus 5 live WKWebView offenders caught post-CP2 (`3.04:1`–`4.35:1`) | Token & rule fixes across `main.css`, `chat-find.css`, `SidecarAskBar.tsx`, `GitPane.tsx`, and removal of `/80`, `/70`, `/60` muted opacity drops (see Table 3.1) | Live Scene 26 **`2,003` elements checked, `0` failures, `min_ratio: 4.57:1`**; `contrast.test.ts` (4/4 pass) |
| **Contrast (Focus Rings ≥ 3.0:1)** | Light `--ring`/`--worktree-sidebar-ring`/`--sidebar-ring` at `#a1a1a1` (`2.37–2.58:1`); 48 native `<select>` unstyled | Darkened light ring tokens to `#737373` (`4.74:1` bg / `4.35:1` sidebar), dark `--sidebar-ring` to `#737373` (`3.03–4.18:1`); added `@layer base` `select:focus-visible` rule | Live Scene 26 `448 / 448` pass; `contrast.test.ts`; guardrail |
| **Icons (Zero Chrome Emoji / Glyphs)** | `Orchestration.tsx:234` rendered Unicode `'✓ Keep open'` | Replaced with `<Check className="size-3.5" aria-hidden="true" />` from `lucide-react` | Live Scene 26 `0` offenders; `BANNED_CODE` static regex + mutation test |
| **Nested Cards (Always 0)** | 3-level nesting in `Schedules` + `ScheduleBuilder`; 3–4 levels in `BrowserActionSettings`; bordered `<li>` inside `Group` in `SidecarPluginSettings` | Flattened to hairline section dividers (`border-t border-border pt-3`) and single tonal preview surfaces (`bg-muted/50`) | Live Scene 26 `nested_cards_max: 0` across all 32 captures |
| **One-Sided Accent Bars** | `0` rounded-box side bars (only standard prose blockquote and unboxed tree guides) | Preserved `0` violations | Visual inspection of all 32 captures |
| **Eyebrows / Kickers Above Headings** | `0` violations | Preserved `0` violations | Full TSX audit + visual inspection |
| **Elevation Declared Once** | Redundant `shadow-xs` on bordered static cards (`ItemBoard.tsx`, `SidecarPanels.tsx`) | Removed redundant `shadow-xs` on static bordered cards; kept `border` alone | Visual inspection of Items board & Sidecar |
| **Browser Surfaces** | Missing global `::selection` & `caret-color`; rectangular `.scrollbar-sleek` thumb; hardcoded `rgba` in `.scrollbar-editor`; unstyled browser-default placeholder gray (`3.74:1`) | Added themed `::selection`, `caret-color: var(--foreground)`, `input::placeholder, textarea::placeholder`, rounded `9999px` `.scrollbar-sleek` thumb, and tokenized `.scrollbar-editor` | `main.css` + `scrollbar-sleek.css` + `contrast.test.ts` |
| **Tabular Numerals (`tabular-nums`)** | Missing on chat usage/durations, status bar, navigator/search times, Vault count, `ContextChip`, `ItemBoard`, `Schedules`, `SettingsPage` diagnostics/versions, `ScheduleBuilder` cron badge, `DiffView` code/hunk cells | Applied `tabular-nums` systematically across all numeric displays including CP3 fixes in `DiffView.tsx`, `ScheduleBuilder.tsx`, and `SettingsPage.tsx` | Live Scene 26 **`84 / 84` pass, `0` missing** (`tabular_nums_ok: true`) |
| **Spacing & Responsive Rhythm** | `900px` 3-col main squeezed to `268px`; `SidecarDock` tabs wrapped 3 rows; `ContentHeader` lacked vertical wrap padding; `ItemBoard` 900px card clipped at bottom; `<pre>` overlapped sibling `<footer>` on initial `1440px` WKWebView render | Responsive `--effective-sidebar-width: min(var(--sidebar-width), 224px)` & `--sidecar-max-width: 288px` at `<=960px`; `MIN_PAGE = 360`; single-row scrollable dock tab strip with dynamic `16px` scroll-edge fade cue; `ContentHeader` `py-1`; `ItemBoard` full-height `flex-col` list with `pb-3` / `pb-6`; `flex-col` `<article>` & message list + `.markdown-body { display: flow-root }` + `overflow-y: hidden` & sleek `8px` `<pre>` scrollbar | Live Scene 26 `narrow_900_main_width_px: 376`; `0px` overflow; `vertical_overlap_zero`; visual inspection |

### Table 3.1 — Exact Token & Live-DOM WCAG AA Contrast Repairs

| Surface / Token | Theme | Before Ratio | After Token / Rule | Computed sRGB Ratio (After) |
|---|---|---|---|---|
| Dark Diff deleted (`-`, `− 1`) on diff row / card | Dark | `3.04:1` / `3.91:1` (`#c74e39`) | `--git-decoration-deleted: #ff8f82` + `16%` `--diff-removed-background` | **`5.61:1`** (diff row) / **`8.11:1`** (card) |
| `SidecarAskBar` `textarea::placeholder` (`"Ask about what you see here"`) | Light / Dark | `3.74:1` (browser default `rgb(132,132,132)`) | `@layer base` `input::placeholder, textarea::placeholder { color: var(--muted-foreground); opacity: 1 }` + `placeholder:text-muted-foreground` | **`6.48:1`** (Light) / **`8.72:1`** (Dark) |
| Sidebar dirty badge (`"1"`) on selected worktree row (`rgb(209,209,209)`) | Light | `4.11:1` (`#895503`) | `--git-decoration-modified: #6b4100` | **`5.77:1`** (selected badge) / **`8.09:1`** (sidebar) |
| `--status-warning-text` on selected row / sidebar | Light / Dark | `3.52:1` (Light sel.) / `4.47:1` (Dark sel.) | Light `50%` mix with `--foreground`; Dark `#facc15` | **`5.29:1`** / **`7.42:1`** (Light); **`5.60:1`** / **`9.37:1`** (Dark) |
| Light Diff added (`+`) on diff row (`rgb(233,238,223)`) | Light | `4.13:1` (`#587c0c`) | `--git-decoration-added: #3a5d0c` | **`6.24:1`** (diff row) / **`7.55:1`** (card) |
| FindBar `<mark>` inactive / active highlight | Dark | `4.35:1` (`rgb(214,214,214)` on `40%` amber) | `.dark mark[data-match]`: `28%` amber + `color: #ffffff`; active: `var(--primary-foreground)` on `#facc15` | **`8.96:1`** (canvas) / **`7.55:1`** (user bubble) / **`11.71:1`** (active) |
| FindBar `<mark>` inactive / active highlight | Light | Inherited color (risked `4.20:1` inside muted text) | `color: var(--foreground)` on both inactive and active `<mark>` | **`16.53:1`** (canvas) / **`15.66:1`** (user) / **`12.93:1`** (active) |
| Composer idle hint (`--chat-hint`) | Light / Dark | `3.07:1` / `3.03:1` | `--muted-foreground: #5e5e5e` (Light); `--chat-hint-mix: 92%` (Light) / `94%` (Dark) | **`5.34:1`** (Light) / **`4.87:1`** (Dark) |
| Destructive text on `bg-destructive/10` | Light | `4.08:1` (`#e40014`) | `--destructive: #c80012` | **`5.04:1`** (Light) / **`6.23:1`** (Dark) |
| Muted labels with `/80`, `/70`, `/60` opacity drops | Light / Dark | `2.47:1`–`3.38:1` | Removed opacity drops; plain `text-muted-foreground` + guardrail ban | **`5.95:1`**–**`6.48:1`** (Light) / **`6.32:1`**–**`8.72:1`** (Dark) |
| Focus rings (`--ring`, `--worktree-sidebar-ring`, `--sidebar-ring`) | Light / Dark | `2.37:1`–`2.58:1` (Light) | `#737373` (Light & Dark `--sidebar-ring`) | **`4.35:1`**–**`4.74:1`** (Light) / **`3.03:1`**–**`4.18:1`** (Dark) |

---

## 4. `critique-rubric` Assessment

### 4.1 Cognitive Load 8-Item Checklist

Target: **≤ 1 failure** (Low cognitive load). **Result: 1 minor advisory / 7 clear passes (`1 / 8` failures — Low Cognitive Load).**

| # | Checklist Item | Status | Evidence across OrcaLite Surfaces |
|---|---|---|---|
| 1 | **Single focus** | **Pass** | Main chat, Bot tabs, Settings groups, and Automations form keep a single clear primary column (`max-w-[46rem]` chat, `max-w-[720px]` settings) with quiet monochrome chrome; right dock is single-tabbed and toggleable. |
| 2 | **Chunking (≤ 4 items per group)** | **Pass** | Settings groups, Schedule Builder frequency modes (4 pills: 간격 반복 / 매일 / 매주 / 매월), and SideChat header actions (2 icon actions) are tightly chunked. |
| 3 | **Grouping** | **Pass** | Flattening 3–4 levels of nested cards in `ScheduleBuilder` and `BrowserActionSettings` into divider-separated sections with one tonal preview surface establishes clear proximity and containment. |
| 4 | **Visual hierarchy** | **Pass** | Single primary CTA per surface (`+ New item`, `Send`, `Approve & Apply`, `Go`), muted metadata with `tabular-nums`, and crisp WCAG AA text/placeholder separation. |
| 5 | **One thing at a time** | **Pass** | Confirm approval banner explicitly locks all composer controls (Agent, Mode, Model, Skills, Snapshot, Quotes) and closes any open picker popover immediately so the user resolves the approval gate before editing the request. |
| 6 | **Minimal choices** | **Advisory (1)** | When `:browser` + Bookmarks bar + Page Chat rail are all open simultaneously at minimum window width (`900px`), the compact browser toolbar + bookmarks strip + Page Chat composer present ~6 concurrent control groups in a tight viewport (`260px` main + right browser). Usable with `0px` overflow and `0` Airspace overlaps, though users on `900px` screens benefit from closing the bookmarks bar or toggling the sidebar. |
| 7 | **Working memory** | **Pass** | `ContextChip` shows what view is attached (with expandable inline preview), `SideChatPanel` shows attached quote chips and snapshot ON/OFF state inline, and `ScheduleBuilder` shows live natural-language summary + next 3 local execution timestamps. |
| 8 | **Progressive disclosure** | **Pass** | Advanced Cron input hides behind `쉬운 설정 / 직접 Cron` toggle; `ActionEditorPanel` expands only on `편집`; tool call outputs collapse in `<details>`; `ChatNavigator` & `FindBar` appear only when invoked. |

### 4.2 Nielsen's 10 Usability Heuristics (0–4 Scale)

Target: overall mean **≥ 3.5 / 4.0**. **Result: Mean `3.70 / 4.0`** (honest scoring; no blanket 4s).

| # | Heuristic | Score (0–4) | Concrete OrcaLite Evidence |
|---|---|---|---|
| 1 | **Visibility of System Status** | **4.0** | Live streaming indicators, `Locked until this reply is done` status text, `1 / 2` `FindBar` match counts, `ContextChip` character count, `다음 3회 실행 예정` schedule preview, and `StatusBar` context/token/cost metrics with `tabular-nums`. |
| 2 | **Match Between System and Real World** | **3.5** | Schedule Builder translates Cron into plain Korean summaries (`매주 월~금 오전 9:00 실행`) and SideChat explicitly labels `독립 세션`; minor mixed English/Korean terminology across older core tabs (`Worktree chat`, `Send to Chat`, `Read only`) keeps this at 3.5 rather than 4.0. |
| 3 | **User Control and Freedom** | **4.0** | `Escape` dismisses `FindBar`, `@` skill popover, `ModelPicker`, and dialogs; `Deny` cancels confirm gates without losing typed draft/quotes; `SideChat` supports independent `중지`, `초기화`, and non-destructive `메인으로 보내기`; `Revert` protects bot edits. |
| 4 | **Consistency and Standards** | **3.5** | Unified `ContentHeader`, single-row scrollable dock tab strip matching `SidecarWindowApp`, consistent `select:focus-visible` rings across all 48 native selects, consistent `confirm` locking across `SideChatPanel` and `SidecarBrowserChat`; slight native-vs-Radix `<select>` visual divergence retained intentionally to keep `SidecarWindowApp` lightweight. |
| 5 | **Error Prevention** | **4.0** | Full access requires explicit confirmation dialog and never defaults; impossible Cron dates (`0 0 30 2 *`) block save inline; Vault enforces exact origin match and zero plaintext password leaks; `thread_delete` and `worktree_remove` refuse deletion while a side chat is running (`guard_idle`). |
| 6 | **Recognition Rather Than Recall** | **3.5** | `@` skill autocomplete with source badges, `ChatNavigator` turn outline with persisted star pins, inherited model/effort labels (`기본값 (프로바이더 기본)`), and visible tooltips with platform-appropriate shortcuts; icon-only header actions rely on hover tooltips on first encounter. |
| 7 | **Flexibility and Efficiency of Use** | **4.0** | Keyboard shortcuts (`Cmd/Ctrl+F`, `Cmd/Ctrl+Shift+F`, `Cmd/Ctrl+Shift+O`, `Cmd/Ctrl+Shift+S`, `Cmd/Ctrl+K`), `@` inline mentions, drag-selection floating quote menu, per-chat/per-side-chat agent/model/effort overrides, and direct CLI command copy (`CLI 복사`). |
| 8 | **Aesthetic and Minimalist Design** | **3.5** | Monochrome Operate-mode surface hierarchy, zero chrome emojis, zero nested bordered cards, zero decorative accent bars, crisp `900px` 3-column rhythm; dense `:browser` + bookmarks + side rail at `900px` remains slightly busy by necessity of hosting 3 panes. |
| 9 | **Help Users Recognize, Diagnose, and Recover from Errors** | **3.5** | Actionable inline `ErrorNote` with retry buttons, `CoolingNote` with countdown and `End these cooldowns`, `ScheduleBuilder` inline Cron diagnostics, and `SidecarAskBar` refusal to silently send without promised view context. |
| 10 | **Help and Documentation** | **3.5** | Concise contextual empty states (`사이드 챗`, `Browser & Vault`, `Agents`), inline security hints (`Passwords stay in the system credential store`, `Sign-in requires an exact origin match`), and structured `docs/` guides; no dedicated in-app help search overlay. |
| | **Overall Mean** | **`3.70 / 4.0`** | Exceeds `>= 3.5 / 4.0` threshold across all 10 heuristics. |

### 4.3 Persona Walkthroughs (`critique-rubric.md`)

- **Alex (Impatient Power User)**:
  - *Checked*: Keyboard-only workflows (`Cmd/Ctrl+F`, `Cmd/Ctrl+Shift+F`, `Cmd/Ctrl+Shift+O`, `Cmd/Ctrl+Shift+S`, `@` skill Tab/Enter insertion, `CLI 복사` for browser actions, zero forced onboarding).
  - *Red Flags Resolved*: `SidecarDock` tab strip no longer wraps into 3 vertical rows stealing chat height; `ModelPicker`/`AgentPicker`/`ModePicker` close immediately on lock instead of leaving stale popovers requiring extra Esc presses.
- **Jordan (Confused First-Timer)**:
  - *Checked*: Automation Visual Schedule Builder (`쉬운 설정` presets + live plain-language summary + next 3 local runs), Bot Items `Needs you` quick-answer buttons, `SideChat` empty-state explanation (`메인 대화와 섞이지 않는 별도 질문 공간입니다`).
  - *Red Flags Resolved*: Eliminated nested box-in-box visual confusion in Automations & Action List editor; raised muted hints and placeholders from `2.47–3.74:1` to `>= 4.87–6.48:1` so inline guidance is immediately legible.
- **Sam (Accessibility-Dependent User)**:
  - *Checked*: Linear keyboard Tab traversal across all native `<select>`, Radix triggers, buttons, and tabs; live WCAG AA contrast audit across 1,535+ DOM elements; ARIA labels and `role="status"` / `role="alert"` announcements; SVG icons marked `aria-hidden="true"` without raw Unicode glyphs.
  - *Red Flags Resolved*: All 48 native `<select>` controls gained visible focus rings (`448/448` pass); all 5 live contrast offenders (dark diff deleted, light `SidecarAskBar` placeholder, light sidebar dirty badge, light diff added, dark FindBar `<mark>`) raised above `4.5:1`; `Orchestration` `Keep open` replaced raw `'✓'` with `<Check aria-hidden="true" />` + `aria-pressed`.
- **Riley (Deliberate Stress Tester)**:
  - *Checked*: Long unbroken URLs in Chat, Bot Chat, and `ItemBoard` at `900px`; simultaneous 3-column squeeze; deleting a thread while its side chat is running or holding a draft; triggering `confirm` while a picker popover is open; running Light and Dark passes sequentially on the same profile (star pin persistence).
  - *Red Flags Resolved*: `0px` horizontal overflow across all 32 captures; `ItemBoard` `Needs you` wraps long URLs and preserves bottom card padding; `delete_thread_checked` & `worktree_remove` block deletion while side chat runs (`guard_idle`); `clearSideChatDraft` frees deleted thread drafts without breaking `SideChatPanel` lazy loading; `ChatNavigator` waits for saved pins before enabling toggle; `AgentPicker`/`ModePicker`/`ModelPicker` auto-close on lock.

---

## 5. Wave B Adjacent 3 Fixes — Verification Summary

| # | Adjacent Polish Item | Root Cause & Exact Fix | Verification |
|---|---|---|---|
| **1** | **Narrow `900px` (`<=960px`) 3-Column Density, `ContentHeader`, `SidecarDock` `overflow-x-hidden`, `ItemBoard` padding** | At `900px`, default `300px` left column + `320px` dock squeezed `<main>` to `268px` (`212px` with `:browser`). Fixed via `@media (max-width: 960px)` clamping `--effective-sidebar-width` to `224px` (preserving saved width) and `--sidecar-max-width` to `288px`; raised `MIN_PAGE` to `360`; added `overflow-x-hidden` & single-row scrollable `flex-nowrap overflow-x-auto` tab strip on `SidecarDock`; added `py-1` to `ContentHeader`; updated `ItemBoard` (`auto-rows-[minmax(max-content,1fr)]`, `flex-col` list with `pb-3` and board `pb-6`, removing nested scroll clipping). | Live Scene 26 `narrow_900_main_width_px: 376` (Light & Dark), `dock_overflow_x_hidden: true`, `overflow_x_px: 0`; static guardrails + mutation tests. |
| **2** | **`SideChatPanel` & `SidecarBrowserChat` `confirm` Lock Consistency + Popover Auto-Close + `clearSideChatDraft`** | During `confirm`, `AgentPicker`/`ModePicker`/`ModelPicker`/snapshot/quotes were not locked, open popovers stayed open on lock, and module-scoped `threadDrafts` leaked after `thread_delete`. Unified all controls under `skillLocked`, added controlled `open` + `useEffect` auto-close on `disabled`/`locked` in `AgentPicker`, `ModePicker`, and `ModelPicker`, and moved draft storage to `src/renderer/src/lib/sideChat.ts` (`clearSideChatDraft` called from `ChatPane.tsx` without importing `SideChatPanel.tsx`). | `SideChatPanel.test.tsx` (9/9 pass, incl. confirm lock, draft cleanup, and picker auto-close-on-lock); `SidecarBrowserTools.test.tsx`; static guardrails + mutation tests. |
| **3** | **Backend Safety Defense (`thread_delete` & `worktree_remove` running side-chat guard)** | Deleting a main thread or worktree while a side chat ran could orphan the child process or race with SQLite cascade. Added `delete_thread_checked` checking `app.agents.is_running(id)`, `app.side_chats.is_running(id)`, and `app.side_chats.guard_idle(id, \|\| app.db.delete_thread(id))`, plus `app.side_chats.is_running(t.id)` in `worktree_remove`. | Rust unit test `thread_delete_blocks_running_side_chat_and_cascades_cleanly_when_idle`; static guardrails + mutation tests; `cargo clippy --locked --workspace --all-targets -- -D warnings` (0 warnings). |

---

## 6. Post-Task Failure Guardrails & Lightweight Budget

### 6.1 Static Guardrails & Regression Coverage

Every defect category discovered during `/critique` and `/polish` is permanently locked by static rules in `scripts/verify-lite-guardrails.mjs` and verified by negative mutation tests in `scripts/verify-lite-guardrails.test.mjs`:

1. **UI Chrome Raw Emoji / Glyph Ban**: `BANNED_CODE` regex forbids Unicode emoji/pictograph/checkmark glyphs in shipped renderer component TSX.
2. **WCAG AA Contrast & Placeholder Discipline**: `BANNED_CODE` forbids `text-muted-foreground/\d` opacity reductions; `REQUIRED_CODE` enforces base `input::placeholder, textarea::placeholder` token styling, `SidecarAskBar` `placeholder:text-muted-foreground`, and dark FindBar `<mark>` contrast rules; `REGRESSIONS` locks all 4 mathematical assertions in `src/renderer/src/assets/contrast.test.ts`.
3. **Native `<select>` Focus-Visible Ring**: `REQUIRED_CODE` enforces `@layer base` `select:focus-visible` ring rule in `main.css`.
4. **Narrow `900px` 3-Column & `SidecarDock` Overflow Contract**: `REQUIRED_CODE` enforces `MIN_PAGE = 360`, `<aside aria-label="Sidecar" ... overflow-x-hidden>`, single-row `flex-nowrap overflow-x-auto` dock tabs, `@media (max-width: 960px)` responsive sidebar/dock caps, and `ContentHeader` `py-1`.
5. **Airspace Non-Overlap Contract**: Retained Phase 9 / Wave B static checks on `SidecarBrowser.tsx`, `Floating.tsx`, and `ChatPane.tsx` (`data-slot="popover-content"`).
6. **`SideChatPanel` / `SidecarBrowserChat` Confirm Lock, Picker Auto-Close & Lazy Boundary**: `REQUIRED_CODE` enforces `skillLocked` across all request controls, controlled auto-close on `disabled`/`locked` in `AgentPicker.tsx` and `ModelEffort.tsx`, `clearSideChatDraft(deleting.id)` in `ChatPane.tsx` with zero static `SideChatPanel` import, and `REGRESSIONS` locks both `SideChatPanel.test.tsx` regression tests.
7. **Rust `thread_delete` & `worktree_remove` Side-Chat Guard**: `REQUIRED_CODE` enforces `app.side_chats.is_running(id)` and `app.side_chats.guard_idle` in `delete_thread_checked`, delegation from `thread_delete`, side-chat running check in `worktree_remove`, and `REGRESSIONS.rust` locks `thread_delete_blocks_running_side_chat_and_cascades_cleanly_when_idle`.
8. **`SidecarWindowApp` Lazy Bundle & `sidecar.css` Lean Budget**: `checkSidecarStartup` graph walk blocks eager imports of `main.css`, `SidecarBrowser*`, `SideChatPanel`, `ChatNavigator`, `ChatRail`, `SkillPicker`, `ModelEffort`, `Floating`, `dialog`, `tooltip`, `sonner`, and `tailwind-merge`; `sidecar.css` rule preserves `@source not '../components/sidecar/SidecarBrowser*.tsx'` and excludes `@source '../components/chat'`.
9. **Markdown `<pre>` / `<footer>` Vertical Non-Overlap (`AC-8` / `M-1`)**: `REQUIRED_CODE` enforces `.markdown-body { display: flow-root }`, `overflow-y: hidden` on `.markdown-body pre`, and `.markdown-body pre[data-hscroll='1'] { overflow-x: scroll }` in `markdown-preview.css`, synchronous `data-hscroll` Pass-1 scrollbar reservation in `Markdown.tsx`, `flex-col` layout on `ChatPane.tsx` message lists and assistant `<article>` containers, and locks the live Scene 26 `verticalOverlaps` check in `scripts/qa-scenes.js` and `vertical_overlap_zero` assertion in `scripts/qa-impeccable-e2e.py`.

### 6.2 Lightweight Budget Compliance

- **Dependencies**: `0` new npm packages, `0` new Cargo crates (`package.json`, `package-lock.json`, `Cargo.lock` completely unchanged).
- **Production Frontend Chunks (`vite build`)**:
  - `SidecarWindowApp` JS: **`3.46 kB`**
  - `SidecarWindowApp` CSS (`sidecar.css`): **`69.39 kB`** (lean budget preserved; zero bloat from placeholder fix)
  - Lazy-loaded feature chunks preserved: `ChatNavigator` (`5.86 kB`), `SideChatPanel` (`18.59 kB`), `SidecarBrowser` (`22.00 kB`), `SidecarBrowserRecorder` (`24.94 kB`), `BrowserSettings` (`34.23 kB`).
  - Main app CSS (`App.css`): **`128.88 kB`**
- **Release Bundle & Idle RAM (`qa-launch.py` & `qa-sidecar.py` Confirmed Host Runs)**:
  - **macOS Release Bundle (`qa-launch.py`)**: **`21.2 MiB`** (`22,247,551 B` / `22.25 MB` — well under the `<= 30 MB` budget), cold start median **`329 ms`**, idle footprint **`95.0 MiB`**, `failures: []`.
  - **Sidecar Window Footprint (`qa-sidecar.py`)**: `openAtRest` **`122.2 MiB`** (`128.2 MB` ≤ `135 MB`), `closedAgain` **`95.4 MiB`**, `problems: []`.
- **Full Regression Suites Verified**:
  - Live WKWebView E2E: Scene 26 (`qa-impeccable-e2e.py`, 12/12 strict assertions incl. `vertical_overlap_zero`, 32/32 PNGs), Scene 25 (`qa-wave-b-e2e.py`), Scene 24 (`qa-wave-a-e2e.py`), Scene 23 (`qa-item520-e2e.py`), Scene 22 (`qa-browser-phase10a.py`), and `qa-browser.py`.
  - Automated unit/lint/type checks: Rust workspace (`355/355` core lib+int, `cli`, `daemon`, full `orca-lite --lib` **`59 passed; 0 failed; 1 ignored`** — and `50/50` when skipping `fs_watch::tests`), macOS `cargo clippy --locked --workspace --all-targets -- -D warnings` (`0` warnings), Windows `scripts/check-windows-types.sh` (`0` warnings), `tsc --noEmit` (`0` errors), Vitest (`50/50` files, `1,140/1,140` tests), `verify-lite-guardrails.mjs` (`489` files, `0` problems), and `node --test` (`732/732` tests across 18 suites).
