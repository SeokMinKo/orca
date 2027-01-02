# FIFO waiting and Codex steering

Approved under Item 577, orcalite-steer-577-v1.

- A normal chat submission joins the end of that chat's queue when a turn is active or another request is waiting. Requests start one at a time, in submission order. A completion in one chat cannot drain another chat's queue.
- A steering action targets the active reply observed by the composer, plus the chosen queue entry when applicable. Only a live Codex app-server turn can accept it. The request uses the Codex thread ID and expected turn ID. A new turn never inherits a request aimed at the previous one.
- A definite rejection leaves the input recoverable in its prior position. If delivery might have happened, hold the entry for user review instead of automatically replaying it. Remove a queued entry only when a new reply starts atomically with that removal or when Codex acknowledges delivery and the app records it. Preserve the text when startup fails.
- The composer keeps its ordinary Enter and Shift+Enter behavior. Ctrl+Enter steers an active turn and sends normally when idle. An IME-owned event never submits. Waiting, sending, rejected, and uncertain states must reflect the backend.
- Chat or reply IDs and outcome categories can appear in diagnostic logs. Request text, attached context, provider reply text, and raw errors from steering must not appear in those logs.

## Acceptance cases

1. Start A in chat one. Submit B and C normally while A runs. Start D in chat two. Observe B then C as independent replies after A. D's completion does not change that order.
2. With B and C waiting behind A, select Steer for C. A's Codex turn receives C and acknowledges the same turn ID. B starts next as an independent reply. Ctrl+Enter follows the same route for a new input.
3. Repeat a click, change chats while a request is in flight, end A before delivery, reject a steering request, and drop its response. Observe at most one delivery, preserve the relevant input on failure, and require a manual decision for ambiguous delivery.
4. Run ordinary Enter, Shift+Enter, Ctrl+Enter and Korean IME composition during both idle and active states. Check the applied backend intent and preserved draft text.

## Verification

Use a synthetic stdio peer to exercise request correlation and completion races, and isolated database tests to exercise durable FIFO transitions. Render the hidden app with synthetic chats to check the composer. Live verification requires a separately approved execution profile with a dedicated Codex account, workspace and data directory. With a long-running synthetic turn A, record the Codex thread and turn IDs, steer C while A is active, and compare the receipt to A before confirming B starts as a fresh turn. Collect IDs, states and order only.

## Design references

The Orchestrator queried `designbookmark_motion` in the AI and Buttons categories. Both calls returned `execution_failed`. The Orchestrator then verified these cards in the official gallery.

- Keep Enter and Shift+Enter separate, using the existing composer. DesignBookmark Motion, AI gallery, **Prompt box**.
- Separate pending from accepted. Display acceptance after the backend acknowledges the action. Use the existing visual language and respect reduced motion. DesignBookmark Motion, Buttons gallery, **Loading to success**.

## Isolated and live checks

- The desktop composer in worktree and bot chats uses the FIFO. A Codex version without a working App Server may use the same CLI's ordinary transport if no turn start was sent. Its active reply has no steering target.
- Steering uses the request and its captured context with the active reply's agent and access. Browser actions that run before a new turn execute through the ordinary queue. After an app interruption, the existing recovery panel keeps waiting text for a user decision.
- Synthetic renderer probe for the separate QA environment. Build the same candidate with the app and CLI next to each other, then run `python3 -B scripts/qa-chat-steer.py --bundle-bin <bundle>/Contents/MacOS`. Scene 30 runs the hidden WebKit window at its default viewport. It needs write access to its new, direct `/private/tmp/orca-lite-qa-*` profile. The probe installs a fake Codex in that profile and validates the native snapshot, visible queue order, input events and the peer's exact start and steer order. Its PNG, IDs and synthetic database stay in that profile.
- Live Codex verification requires an independently authorized application execution with a fresh profile, a dedicated Codex login, and provider network permission. Start a controlled long turn A and queue B, C and D during it. Steer C from the queue and E with Ctrl+Enter. Match the original local reply ID and `codexTurnId` in `codex_turn_steerable` and both accepted `chat_steer_result` events. Check A's reply for both synthetic markers. After A finishes, verify distinct Codex turn IDs for B and D in that order and an empty waiting list. Repeat with another chat open and with a Korean IME candidate confirmation.

## Scene 30 readiness and snapshot acceptance

- Keep the draft editable while chat history and agent detection load. Disable submission and explain what is loading. Enter pressed during loading keeps the draft and starts no turn. After readiness, a new explicit submission sends the retained draft once.
- Scene 30 waits until Codex is selected, the composer shows the committed text, and the matching submit control is enabled. It dispatches the initial Ctrl+Enter once outside the wait predicate.
- Positive scenes finish when the app captures its hidden WebKit snapshot to stdout and exits. Scene 30 requires a successful exit, complete decodable PNG, its completion event, the synthetic provider start, steer, and finish order, matching acceptance events for turn A, and three completed replies in a single chat with an empty queue.
- During a running reply, the lock label identifies the agent, access, and model settings. The composer can queue additional requests.

## R2 boundary cases

- Accepting a steer creates a user message linked to the exact local assistant reply that received it. An Ask decision ignores only later user messages linked to that reply. A newer turn, an unrelated reply or message, a different chat, agent or session, and an existing decision still block approval and rejection. Historical rows without a verifiable link continue to block a stale decision.
- A draft keeps the sidecar attachment and its inclusion choice under the same draft key. A new attachment starts included for its own draft. Switching drafts or moving the new-chat draft to its saved chat preserves its choice. An excluded attachment contributes neither its content nor a live browser read to ordinary send, FIFO send or Steer.
- A waiting request reserves the effective agent and access at submission. If current routing differs at startup, hold the request visibly for review and preserve its text. Remove never changes the authorization on other waiting rows. Copy the held request, remove its waiting row, and submit the copied text from the composer to confirm the current settings. Check the stored route in the same transaction as consuming the waiting row and starting the reply so a bypass or concurrent settings update cannot change the privilege of that send.
- Approval execution and interrupted resumption keep their existing transports. They can accept ordinary waiting requests. Steer requires a reported live App Server target; unsupported actions preserve the draft or waiting row. Approval decisions and resumption are not proof of steer support.
- Scene 30's hidden window must produce a native PNG before either steer, with the three waiting rows and enabled Steer buttons visible together. The fixture observes click, form-submit and keydown events and reads the request IDs the composer generates in those handlers. A waiting-row click reads the existing row's request ID. The collector independently matches those IDs to the native queue receipts. The collector must correlate those inputs with backend queue lifecycle IDs, both acknowledgements and subsequent FIFO starts. Missing, duplicate, reordered, misbound or modified evidence fails the probe. Only the disposable fixture records DOM metadata, and it does not record key text, request or attachment contents. Both the waiting and final native PNGs must decode and must differ. The collector writes them as waiting.png and viewport.png and keeps the original completion assertions.

## Upgrade from renderer-managed waiting

The backend owns submission and dispatch. Waiting rows from the old renderer are available in their original chat for review. The renderer cannot establish whether a row was already sent before shutdown, so opening the chat does not replay old rows. Review can restore the text and attachment choice in the composer. Submission uses the current chat's settings.
