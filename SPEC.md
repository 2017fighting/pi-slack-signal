# PiSlackSignal — Technical Specification

**Project:** PiSlackSignal
**Tagline:** Notifications and decisions, not conversations.
**Status:** Draft v0.2 (design settled; implementation not started)
**License:** MIT

PiSlackSignal lets a locally running pi reach you in Slack when it needs a decision or
has finished, and lets your answer come back to the pi that asked.

**Pi stays local. Slack carries notices and decisions; it never becomes a pi bot.**
There is no slack-side agent, no remote shell, no session that starts in Slack, and no
streaming of the conversation.

---

## 1. Decisions

This section is the contract. Each row is a decision that was made deliberately, with
the reason it was made, so it is not re-litigated later.

| # | Decision | Why |
|---|---|---|
| D1 | **Standalone.** PiSlackSignal owns its relay and its pi extension. It depends on neither pi-switch nor any fork of `ask_user_question`. | pi-switch is being retired. Upstream `@juicesharp/rpiv-ask-user-question` already exposes the events this needs, so a fork is unnecessary. |
| D2 | **Integration surface is the event bus**, not a tool override: `rpiv:ask-user:prompt` / `answer` / `answer-result` / `blocked`, plus pi's own `tool_call`, `tool_result`, `agent_*`, `session_*`. | Zero changes to the question plugin; the terminal dialog stays authoritative; first-answer-wins is already implemented upstream. |
| D3 | **Previews come from `tool_call`.** The prompt event carries only `hasPreview`; `tool_call` carries the full tool input, keyed by the same `toolCallId`. | Upstream ships prompts across process boundaries without preview bodies on purpose. Joining on the id needs no patch and degrades cleanly. |
| D4 | **One Slack DM**, bot token, not an incoming webhook. | A decision is personal. Webhooks are channel-bound and cannot receive replies; a DM is the app's own inbox and needs no channel invitations. |
| D5 | **Message = read, modal = write.** The message renders the whole questionnaire (questions, options, descriptions, previews). One `Answer` button opens a modal that only collects input. There is exactly one input path and one message shape. | Slack caps `option.description` at 75 characters and cannot hold text inputs in a message, so a modal cannot carry the content; a message cannot carry the input. |
| D6 | **Delay the ask, not the settlement.** A questionnaire is posted only if it is still unanswered after `delaySeconds` (default 30). A settled notice is posted immediately. | Sitting at the terminal should produce no Slack traffic at all; walking away should produce exactly one message. `rpiv:ask-user:blocked {active:false}` makes cancellation exact. |
| D7 | **`agent_settled` is a notice, not a card.** Status + the last assistant message (truncated) + "reply in this thread to continue". No buttons. | A finished run has no authored choices; inventing them would make the bridge ask questions the agent never asked. |
| D8 | **One reply per settled notice.** The first accepted reply flips the message to "continued"; every later reply is refused. A reply is accepted only while that instance is settled/idle. | A stale notice's reply has already lost its meaning. Nothing is lost: the thread stayed readable, the instance is reachable in the terminal. |
| D9 | **Answers are edited in place, never deleted.** Slack answer, terminal answer, cancel, session end — each is a `chat.update` to the same message, keeping question text and the chosen answers. | The DM is the record of what was decided and where. Deleting is the only option that loses information and buys nothing. |
| D10 | **No `Decline` button in Slack.** A modal close just closes; the questionnaire stays open. | `cancel: true` hands the agent a run without an answer, which is the failure mode this project exists to prevent. Decline stays a terminal gesture (Esc). |
| D11 | **Every question needs an answer; "my own words" is the answer.** Per question the modal offers the authored options and a text field (`text`). Notes are not supported. | `resolveExternalAnswer` rejects a question with neither `optionIndexes` nor `text`; a note does not count as an answer. |
| D12 | **State lives in Valkey, not the relay.** db 4, `pisig:` prefix, TTLs as a safety net. | The relay stays stateless and restartable like the rest of the cluster; durability comes from the shared Valkey. |
| D13 | **Bind message lifetime to the instance connection.** Disconnect or session end edits pending messages to "session ended" and refuses further actions; the same session reconnecting restores them. | A button that looks live and does nothing is the worst mobile outcome. |
| D14 | **v1 covers two events only:** `ask_user_question` and `agent_settled`. | Error/abort/session notices are protocol-reserved but not sent. Scope discipline is what keeps this a bridge and not a bot. |
| D15 | **The existing pi-notify Slack destination is removed.** | Two channels for one event is how a notification system becomes noise. pi-notify keeps native/Gotify and anything else; cluster alerting has its own webhook and is unaffected. |
| D16 | **Mirror every session by default**, with `/signal:off` / `/signal:on` / `/signal:status` and a config default. | "Away from keyboard ⇒ signal" needs all sessions on; an escape hatch covers the repository you do not want in Slack. |
| D17 | **Shipped as a pi package from this repository, installed without a build step**, exactly the shape pi-switch uses: a workspace root whose `pi.extensions` points at the extension source, host packages as `peerDependencies`, runtime dependencies declared for pi to install. | `pi install git:github.com/2017fighting/pi-slack-signal` is the whole install; a repo that needs `npm run build` before pi can load it is a repo nobody installs twice. |
| D18 | **Environment variables win over the config file**, and having neither disables the bridge silently. | The laptop's shell already carries the token; a file is the fallback for machines where the environment cannot be set. Silence means an installed-but-unconfigured package never changes pi's behaviour. |

### Rejected options, recorded

- **Ride pi-switch's protocol as a `web` client** — shortest path today, but it couples the
  bridge to a project that is being retired and to an ingress path already behind SSO.
- **Build Slack into the pi-switch server** — merges two release trains; a Slack bug would
  take down the second window.
- **Override `ask_user_question` with a same-named tool** — duplicates ~600 lines of TUI,
  validation and the terminal dialog, and locks out the upstream package.
- **Patch upstream to ship previews in the prompt event** — legitimate and PR-worthy later,
  but it blocks v1 on an upstream release.
- **SQLite on a PVC** — correct but heavier than the shared Valkey already in the cluster.
- **In-message buttons / threaded free-text answers** — a second input path and a second
  message shape for a case (one trivial question) that the modal already handles in three taps.

---

## 2. Non-goals

- Starting, resuming or driving a pi session from Slack.
- Remote shell, arbitrary command execution, or tool approval from Slack.
- Mirroring the conversation, streaming tokens, or attaching files.
- Multi-user, workspace-wide rollout, per-channel routing.
- Answering from an RPC host (pi's VS Code/Zed dialects render their own dialogs and
  upstream refuses external answers there with `unsupported_host`).
- Replacing pi-notify's non-Slack channels.

---

## 3. Architecture

```text
        Slack workspace                         homelab cluster
   ┌──────────────────────┐              ┌──────────────────────────────┐
   │  DM with the app     │   Socket     │  pi-slack-signal relay       │
   │  (bot token)         │◀────Mode────▶│  · Socket Mode client        │
   └──────────────────────┘   (outbound) │  · message/modal state       │
                                         │  · plugin WS server  /ws     │
                                         └──────────┬───────────────────┘
                                                    │  wss (bearer)
                                       ┌────────────┴────────────┐
                                       │  Valkey  db 4  pisig:*  │
                                       └────────────▲────────────┘
                                                    │
                                    ┌───────────────┴────────────────┐
                                    │  local machine: pi + extension  │
                                    │  event bus ⇄ WS client          │
                                    └────────────────────────────────┘
```

Two processes, one shared store:

1. **The pi extension** — runs inside pi on the machine that hosts the agent. It projects
   decisions and settlements onto a WebSocket, and answers `rpiv:ask-user:answer` when the
   relay returns a Slack answer.
2. **The relay** — a small always-on service. It owns the Slack app credentials, the
   Socket Mode connection, the DM conversation and the modal, and it is the only component
   that knows a Slack message's `ts`.
3. **Valkey** — the mapping between a pi question, its Slack message and its state.

All connections are outbound from pi. Nothing on the local machine listens.

---

## 4. Pi extension

### 4.1 Events consumed

| Source | Event | Use |
|---|---|---|
| pi | `session_start` | announce the instance and its session |
| pi | `session_shutdown` | mark the session ended; messages flip to "session ended" |
| pi | `tool_call` | cache `ask_user_question` input (with previews) by `toolCallId` |
| rpiv | `rpiv:ask-user:prompt` | start the delayed mirror timer for a questionnaire |
| rpiv | `rpiv:ask-user:blocked` | `active:false` cancels a pending post and closes the Slack message |
| rpiv | `rpiv:ask-user:answer-result` | verdict for the answer the relay sent |
| pi | `tool_result` | recover the terminal answer (`details.answers`) for the in-place edit — this fires *after* `execute()` returns, i.e. after `blocked{active:false}` |
| pi | `agent_end` | remember the run's last assistant text |
| pi | `agent_settled` | post the completion notice (with `aborted`) |
| pi | `agent_start` | mark the instance busy; the reply gate closes |

Only `ctx.mode === "tui"` sessions mirror anything. In `rpc`, `print` and `json` there is
no external answer path, so the extension stays silent.

### 4.2 Asking

```text
tool_call(ask_user_question)      → cache input[toolCallId]  (previews live here)
rpiv:ask-user:prompt              → open a local questionnaire record
        │
        └─ timer(delaySeconds)
              ├─ blocked{active:false} first  → drop, never posted
              └─ timer wins                   → ask.open frame → relay posts the DM
```

The prompt payload is already normalized (`\r\n` collapsed, `multiSelect` a boolean);
previews are merged in by question/option index from the cached `tool_call` input. A
failed join degrades to "preview available in the terminal", never to a broken render.

The plugin never blocks the terminal dialog. If the relay is unreachable the question is
simply not mirrored; the dialog is unaffected.

### 4.3 Answering

```text
relay  → answer { toolCallId, answers[] }
plugin → emits rpiv:ask-user:answer with a requestId
ask_user_question settles (first answer wins, all-or-nothing)
plugin → verdict { ok } | { ok:false, code, reason }  → relay
```

A refusal is not an error in the bridge: `not_found` means the questionnaire already
closed (answered in the terminal, or cancelled), and the relay edits the Slack message to
say so instead of retrying.

Ordering matters on the terminal side: `rpiv:ask-user:blocked{active:false}` fires in the
tool's `finally`, before pi emits `tool_result`. The plugin therefore closes the Slack
questionnaire on `tool_result` (which carries the answers), not on the blocked event alone;
if no result arrives (a host that never ran the tool), `ask.closed` reports `outcome`
without answers and the message says `Answered in the terminal` with no answer list.

On success the Slack message is edited to its answered state with the chosen labels or
custom text, exactly as the terminal-answered case is.

### 4.4 Settling

`agent_end` records the last assistant text of that low-level run; `agent_settled` posts it
with `aborted` and a monotonic run sequence. Between `agent_settled` and the next
`agent_start` the instance is *settled*: the only state in which a Slack reply is accepted.

The notice carries: machine · cwd · short session id · status (`completed` / `aborted`) ·
the last assistant message truncated to `noticeChars` (default 2500) · a line telling you
that a thread reply continues the run.

### 4.5 Replying

```text
relay  → reply { settledId, text }
plugin → guard: settled? not consumed? sendUserMessage(text, { deliverAs: "followUp" })
plugin → reply.ack { ok } | reply.nack { reason }
```

The plugin does not queue. If the instance is busy or gone the reply is `nack`ed, the relay
posts an ephemeral "pi is running again — this notice has expired", and nothing is injected.
A `followUp` delivery is stated for completeness; in the settled state it starts the next
run directly.

### 4.6 Session toggle

`/signal:off` disables mirroring for the current session (a new session starts from the
config default), `/signal:on` re-enables, `/signal:status` reports connection state,
instance id, and whether the last frame was acknowledged.

---

## 5. Relay

### 5.1 Slack app

Socket Mode; no public webhook for Slack, no signing secret to verify.

| Kind | Value | Why |
|---|---|---|
| Bot scopes | `chat:write`, `im:write`, `im:history` | post and edit the DM, open it, receive replies |
| App-level token | `connections:write` | Socket Mode |
| Event subscription | `message.im` | thread replies in the DM |
| Interactivity | enabled | buttons and modal submissions |

The DM is opened with `conversations.open` on the first post, so there is no channel id to
configure and no invitation step.

Only `SLACK_USER_ID` may answer. Messages from the bot itself are ignored. The Slack user
id is the entire authorization model for inbound actions.

### 5.2 The ask message

```text
🔔 pi-slack-signal · DESKTOP-ANYGET · ~/clone/foo · 3 questions
─────────────────────────────────────────────────────────────
1. Which foundation?
   • Independent gateway — rides the bus, own relay, no fork
   • Inside pi-switch    — least code, one release train
   • Standalone + fork   — full control, heaviest

2. Which surface?
   • DM        • #pi channel        • per-machine channel

   ┌ preview for "Independent gateway" ─────────────┐
   │ (the option's markdown, in a code block)       │
   └────────────────────────────────────────────────┘

                               [ Answer in Slack ]
```

- Header block names the instance; questions are `section` blocks; option lines keep
  `label — description` in full (Slack's 75-character cap only applies to the modal).
- Previews are rendered as fenced code blocks under their question, in authored order.
- One `actions` block: `Answer` (and nothing else — no `Decline`, D10).
- Over-long content is split across sections, never cut mid-question.

### 5.3 The modal

- Title `pi-slack-signal`, submit `Send`, one `input` block per question.
- Single-select → `radio_buttons`; multi-select → `checkboxes`; option `text` and
  `description` are the labels and descriptions, each trimmed to Slack's 75 characters.
- Below the options, one optional `plain_text_input` labelled `or answer in your own words`.
  `text` overrides a single-select choice; with multi-select, upstream accepts both and it
  travels as the answer string.
- One optional `plain_text_input` at the bottom is **not** included: notes are out (D11).
- Submit is refused with per-block `response_action: errors` until every question has a
  choice or text. A blank single question reads `pick an option or write an answer`.
- A closed modal changes nothing; the question stays pending and answerable from the terminal.

### 5.4 Message states

| State | Rendering | Trigger |
|---|---|---|
| `pending` | full render + `Answer` | ask posted |
| `answered-slack` | `✅ Answered in Slack` + the answers | modal submit accepted |
| `answered-terminal` | `✅ Answered in the terminal` + the answers from `tool_result` | `blocked{active:false}` + tool result |
| `cancelled-terminal` | `⬜ Cancelled in the terminal` | `blocked{active:false}` + `details.cancelled` |
| `expired` | `⌛ Session ended` | `session_shutdown`, heartbeat timeout, or relay restart with the instance gone |
| `settled` | notice + `↩︎ reply in this thread` | `agent_settled` |
| `continued` | `▶︎ Continued` + the reply's first line | reply accepted |
| `stale-reply` | unchanged; ephemeral note to the replier | reply refused |

The `Answer` button is removed in every terminal state, so a stale click is impossible.

### 5.5 Serving the plugin

- WebSocket at `/ws`, bearer `PISIG_TOKEN`, one connection per pi process.
- Heartbeat every 20 s; an instance silent for 60 s is marked stale, and its pending
  messages are edited to `expired`.
- Reconnect: the plugin re-announces its open questionnaires; the relay looks them up by
  `toolCallId` and edits the existing message rather than posting a duplicate.
- Slack API failures are retried with backoff; the plugin is never blocked by Slack.

---

## 6. Wire protocol

JSON frames over one WebSocket, `v` on every frame, append-only evolution.

**plugin → relay**

| `type` | Payload |
|---|---|
| `hello` | `v`, `instanceId`, `machine`, `sessionId`, `cwd`, `name`, `model?` |
| `session` | `sessionId`, `cwd`, `name`, `mode` |
| `ask.open` | `toolCallId`, `questions[]` (normalized + `preview?`) |
| `ask.verdict` | `requestId`, `ok`, `code?`, `reason?` |
| `ask.closed` | `toolCallId`, `outcome` (`answered` \| `cancelled`), `answers?` |
| `settled` | `settledId`, `status`, `text`, `truncated` |
| `reply.ack` | `requestId`, `ok`, `reason?` |
| `session.end` | `sessionId` |
| `pong` | — |

**relay → plugin**

| `type` | Payload |
|---|---|
| `hello.ok` | `protocol`, `replyWindowSeconds` |
| `ask.answer` | `requestId`, `toolCallId`, `answers[]` (upstream shape) |
| `reply` | `requestId`, `settledId`, `text` |
| `ping` | — |
| `revoked` | `reason` (token rotated) |

The answer payload is upstream's, untouched: `{ questionIndex, optionIndexes?, text? }[]`.

---

## 7. Data model (Valkey, db 4)

| Key | Type | Contents | TTL |
|---|---|---|---|
| `pisig:inst:<instanceId>` | hash | machine, sessionId, cwd, name, model, lastSeen | 10 min, refreshed by heartbeat |
| `pisig:ask:<toolCallId>` | hash | instanceId, channel, ts, state, questions digest, createdAt | 7 d sliding |
| `pisig:msg:<ts>` | hash | kind (`ask` \| `settled`), ref (toolCallId \| settledId), state | 7 d |
| `pisig:settled:<settledId>` | hash | instanceId, channel, ts, consumed | 7 d |
| `pisig:evt:<event_id>` | string | — | 1 h (Slack dedupe, `SET NX`) |

`db 4` because 1 = authelia, 2 = outline, 3 = immich in this cluster; the index is recorded
in the app's ConfigMap alongside the prefix.

Staleness is derived, never stored twice: an instance is live iff its `pisig:inst` key
exists and `lastSeen` is fresh. A message is answerable iff its state is `pending` and its
instance is live.

---

## 8. Concurrency and failure

**First answer wins, and upstream owns the verdict.** A terminal answer and a Slack answer
may race; `ask_user_question`'s `OpenQuestionnaire.settle` accepts exactly one and refuses
the other. The relay never guesses which: it sends the answer, reads `ask.verdict`, and
renders the refusal as "this question was already answered".

| Failure | Behaviour |
|---|---|
| Relay unreachable at ask time | No Slack message. Terminal dialog unaffected. Re-announced on reconnect if still open. |
| Relay unreachable when Slack answers | The relay keeps the answer, retries delivery, then marks the message `expired` if the instance vanished. |
| pi exits while a question is open | `session_shutdown` → `expired`; later clicks and replies are refused. |
| pi resumes the same session | Reconnect re-announces; the message returns to `pending` if the question is still open. |
| Relay restarts | Stateless: it rebuilds from Valkey and the plugin's re-announcement. No duplicate messages (`toolCallId` is the key). |
| Slack API rate limit / outage | Retry with backoff; log and drop after the retry budget. |
| Two pi processes on one machine | Two instances, two connections, one DM. Every message is labelled. |
| Duplicate Slack event | `pisig:evt:<event_id>` is checked with `SET NX` before handling. |

---

## 9. Security

- The Slack bot token and app token exist only in the relay's pod, via a SOPS secret.
- The plugin authenticates with `PISIG_TOKEN` (bearer, one shared token for v1, rotatable).
  A rotated token gets `revoked` and the plugin stops mirroring until reconfigured.
- Only `SLACK_USER_ID` may interact; every button, submission and reply is checked against it.
- Slack input is data: a reply becomes a user message verbatim. No evaluation, no command
  parsing, no shell.
- No inbound port on the pi machine. No session creation from Slack. No file uploads.
- Question text, answers and assistant text leave the machine. This is the privacy trade of
  the feature itself, not a caveat: the DM is the record.

---

## 10. Configuration

**Pi** — environment first, then `~/.pi/agent/pi-slack-signal.json` (0600):

| Variable | Purpose |
|---|---|
| `PISIG_URL` | `wss://…/ws` |
| `PISIG_TOKEN` | the relay's bearer token |
| `PISIG_MACHINE` | label in the DM; defaults to the hostname |
| `PISIG_ENABLED` | `false` disables mirroring without uninstalling |
| `PISIG_DELAY_SECONDS` | default 30 |
| `PISIG_NOTICE_CHARS` | default 2500 |

With `PISIG_URL` and `PISIG_TOKEN` absent from both places, the extension connects to
nothing and reports why from `/signal:status`. The file carries the same keys, lower-case:

```json
{
  "url": "wss://pisig.raenzo.com/ws",
  "token": "…",
  "machine": "DESKTOP-ANYGET",
  "enabled": true,
  "delaySeconds": 30,
  "noticeChars": 2500
}
```

**Relay** (env from a ConfigMap + SOPS secret):

| Variable | Purpose |
|---|---|
| `SLACK_BOT_TOKEN` / `SLACK_APP_TOKEN` | Socket Mode + Web API |
| `SLACK_USER_ID` | the one human allowed to answer |
| `PISIG_TOKEN` | plugin bearer token |
| `VALKEY_URL` | e.g. `redis://redis.database.svc:6379/4` |
| `PISIG_PORT` | default 8080 |
| `PISIG_DELAY_SECONDS` / `PISIG_NOTICE_CHARS` | defaults, overridable per plugin |
| `PISIG_LOG_LEVEL` | default `info` |

---

## 11. Deployment

The relay is a stateless pod in the homelab cluster, next to the piswitch app it replaces:

- `apps/pi-slack-signal/`: `helmrelease.yaml` (app-template), `configmap.yaml`,
  `pi-slack-signal-secret.sops.yaml`, `httproute.yaml`.
- No PVC. `readOnlyRootFilesystem`, nonroot, `/healthz` probe.
- **One inbound hop only**: the plugin's WebSocket. Slack itself is outbound (Socket Mode).
  The route therefore needs the same treatment as piswitch's `/ext`: an `edge: gated`
  registry row declaring `machinePaths: ['/ws']`, and one path-scoped `bypass` rule in the
  cluster's Authelia policy table. ADR-0061 already establishes this shape.
- Image: `ghcr.io/2017fighting/pi-slack-signal`, multi-arch, Node 22 distroless.
- pi side: `pi install git:github.com/2017fighting/pi-slack-signal` (extension entry in
  `package.json`), then write the config file and restart.

---

## 12. Repository layout

```text
pi-slack-signal/
├── package.json         # workspace root + `pi.extensions` (the install surface)
├── packages/
│   ├── protocol/        # frame schemas (TypeBox), shared by both sides
│   ├── relay/           # Node 22, @slack/web-api + @slack/socket-mode, valkey client
│   │   └── src/{slack,ws,ask,settle,store,render}/
│   └── pi-extension/    # index.ts, events, previews, ws, state, commands
├── docs/
│   ├── slack-app.md     # manifest, scopes, token rotation
│   ├── protocol.md      # frame reference
│   └── runbook.md       # "no message arrived" checklist
├── deploy/              # Dockerfile, manifest examples
├── .scratch/pi-slack-signal/   # product spec + tracer-bullet tickets
├── SPEC.md
└── README.md
```

The root `package.json` is the install surface: `workspaces: ["packages/*"]`,
`"pi": { "extensions": ["./packages/pi-extension/src/index.ts"] }`, host-provided packages
(`@earendil-works/pi-coding-agent`, `typebox`) in `peerDependencies` only, and the extension's
runtime dependencies in `dependencies` so pi installs them on `pi install git:`.

A workspace with one lockfile; the relay and the extension share nothing but the protocol
package. Bolt is not used — `@slack/socket-mode` plus `@slack/web-api` is the whole Slack
surface, and a custom WebSocket avoids a second HTTP stack.

---

## 13. Milestones

**M1 — decisions.** Relay, WS, Socket Mode, DM, ask render, modal, `rpiv:ask-user:answer`,
in-place answered state, Valkey mapping.

**M2 — notices.** `agent_settled` notice with truncated text; thread reply → `sendUserMessage`;
one-shot rule; `continued` state.

**M3 — lifecycle.** Terminal-answer edit via `tool_result`, cancelled state, session end,
reconnect re-announce, stale instance expiry, dedupe.

**M4 — operations.** `/signal:*` commands, `/healthz`, structured logs, token rotation,
runbook.

---

## 14. Acceptance criteria

1. A pi session started in a terminal registers with the relay over `wss`.
2. Two pi processes on one machine produce two labelled instance streams in one DM.
3. An `ask_user_question` left unanswered for `delaySeconds` appears once in the DM, with
   every question, option, description and preview.
4. Answering it in the terminal first means no Slack message is ever posted.
5. Answering it in Slack first closes the terminal dialog with the same answers the model sees.
6. Answering it twice — terminal then Slack, or Slack twice — settles once; the loser sees
   "already answered" and the message reads as one answer.
7. A custom text answer on a single-select question overrides the option and reaches the model
   as `text`.
8. A modal submit with a blank question is refused, and nothing settles.
9. There is no way to submit `cancel` from Slack.
10. `agent_settled` produces exactly one notice with the final assistant text, truncated to
    the configured size.
11. One thread reply continues the run; a second reply to the same notice is refused while
    pi is running.
12. A reply arriving after the session ended is refused and the message reads `Session ended`.
13. A relay restart loses no pending decision, and does not duplicate a message.
14. A question answered in the terminal shows its answers in the edited Slack message.
15. `/signal:off` stops mirroring for that session only.
16. No component on the pi machine accepts an inbound connection.

---

## 15. Open questions

- **Preview fidelity.** Non-code markdown (tables, nested lists) renders poorly in a Slack
  code block. Truncate by line budget, or convert? Default: fenced block, first
  `previewLines` lines, `…` marker.
- **Long questionnaires.** Four questions with previews can exceed Slack's block budget.
  Default: previews collapse to the first question that has one; the rest say "preview in
  terminal".
- **Multiple users.** `SLACK_USER_ID` is a single id today; an allowlist is a one-line change
  but the reply semantics assume one owner.
- **Upstream preview field.** A PR appending an optional `preview` to
  `rpiv:ask-user:prompt` would remove the `tool_call` join, and is compatible with upstream's
  append-only policy.
- **Other sinks.** The protocol is deliberately sink-agnostic; Telegram or ntfy could reuse
  `ask.open` / `answer` unchanged.
