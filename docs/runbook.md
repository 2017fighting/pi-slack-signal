# Runbook: the bridge is not doing what it should

Start at `/signal:status` in the pi terminal that is not working. It answers without a
socket, a relay or a Slack call, because it is what you have when none of those work:

```
pi-slack-signal 0.1.1
configured: yes (from environment, /home/me/.pi/agent/pi-slack-signal.json)
relay: ws://relay.example:7777/ext (token [redacted])
machine: dev-box
instance: dev-box:4b1c…
session: a1b2c3d4…
state: connected
last frame acknowledged: ping
```

`state` is the first thing to read:

| `state` | Meaning | Next |
| --- | --- | --- |
| `connected` | the relay acknowledged this session | the fault is after the socket: go to [the message stages](#no-message-arrived) |
| `stale (not connected)` | configured, but no live socket | [socket](#1-socket) |
| `off (PISIG_ENABLED=false)` | the configured default is off | `/signal:on`, or unset `PISIG_ENABLED` |
| `off (… /signal:off)` | this session was switched off on purpose | `/signal:on` |
| `revoked (token_rotated)` | the relay rotated this token away | [rotate PISIG_TOKEN](slack-app.md#token-rotation) |
| `revoked (unauthorized)` | the relay never accepted this token | fix `PISIG_TOKEN`; check the relay's `auth.rejected` line |
| `not configured` | no pair anywhere | [configuration](configuration.md) |

`last frame acknowledged` is the last frame the relay sent this session: `hello.ok` means
the relay authenticated the session, `ping` means it is still alive, and `ask.answer`,
`reply` or `revoked` mean one of those arrived. `(none)` means the relay never answered the
first frame.

## No message arrived

The path a DM takes has four stages, and each one has a line or a command that says whether
it happened. Walk them in order and stop at the first that failed.

### 1. Socket

Does the plugin reach the relay at all?

```sh
tail -f ~/.pi/agent/pi-slack-signal.log   # the plugin's lines
```

| Looking for | Means |
| --- | --- |
| `signal.disabled` | nothing is configured; `reason` names the missing variable or file |
| `connect.start` | a dial was attempted; its `url` is the one tried, token redacted |
| `connect.ok` | the relay authenticated the session |
| `connect.error` / `connect.closed` with `code: 4401` | credential refused; `connection.refused` follows and retries stop |
| `connection.revoked` | the relay rotated this token away; `reason` says so |
| nothing at all | the extension is not loaded, or the session is not a `tui` |

On the relay side (its own stdout, one JSON object per line):

| Looking for | Means |
| --- | --- |
| `relay.listening` | the relay is up |
| `connect` | a `hello` passed the token check |
| `auth.rejected` | a token the relay does not know |
| `auth.revoked` | a token an operator rotated away |
| `frame.rejected` | the peer spoke a frame this build refuses (version or shape) |

A relay you cannot reach at all: check `curl http://<relay>:<port>/healthz`. `200` with
`"valkey":"ok"` means the relay and its store are alive, so the fault is the network path or
the URL. `503` with `"valkey":"down"` means the relay is up and every decision is
unavailable: fix Valkey first, because nothing else can work.

### 2. Session

Did the relay learn which session it is mirroring?

The relay logs `session` with `instanceId`, `sessionId`, `machine` and `cwd`. Its presence
record is `pisig:presence:<instanceId>` in Valkey (db 4, 90 s TTL, refreshed by every
`pong`). When it is missing, the relay treats the instance as gone and refuses answers with
an ephemeral "not currently connected".

```sh
redis-cli -u "$VALKEY_URL" -n 4 --scan --pattern 'pisig:presence:*'
```

An instance that goes silent past 45 s is swept: the relay logs `presence.stale`, edits its
pending messages to `Session ended` (`ask.expire`) and removes the record. A reconnect inside
the window re-announces each posted questionnaire under the same `toolCallId`, so no question
is lost and no duplicate is posted.

### 3. Post

Did the plugin send a frame, and did the relay try to post it?

| Line | Side | Meaning |
| --- | --- | --- |
| `settled` | plugin | the run ended and its `settled` frame went out |
| `ask.open` | plugin | a questionnaire passed its delay and was mirrored |
| `ask.cancelled` | plugin | it closed in the terminal before the delay, so nothing was sent |
| `post` | relay | the notice reached Slack; `messageTs` is the message |
| `ask.post` | relay | the question reached Slack; `messageTs` is the message |
| `post.skipped` / `ask.post.skipped` | relay | Slack was unreachable (`slack_unavailable`), or the message already exists (`state`); when the reason is `slack_unavailable` and a `slack.failed` line with `reason: permanent` precedes it, Slack refused the message itself (`invalid_blocks`), and the plugin log is the only place the question shows |
| `ask.reopen` | relay | a reconnect restored an expired message on the same `messageTs` |
| `slack.retry` | relay | rate-limited or transient; `waitMs` is the wait |
| `slack.failed` | relay | the call gave up; `reason` says `rate_limited`, `transient` or `permanent` |

A `post` line with no DM in Slack means the wrong DM: the relay opens the conversation with
`SLACK_USER_ID` and remembers it under `pisig:dm:<userId>`.

```sh
redis-cli -u "$VALKEY_URL" -n 4 get "pisig:dm:<userId>"
```

### 4. Slack API

The relay got as far as calling Slack and the message is still not there.

- `slack.failed` with `reason: "permanent"` — Slack refused and a retry would only repeat it.
  The usual causes are a bot token from another workspace (`not_in_channel`, `channel_not_found`)
  and a message that breaks a Slack limit. The relay already keeps every post inside Slack's
  block and character caps, so this is almost always the token.
- `slack.failed` with `reason: "rate_limited"` after every attempt — Slack is throttling the
  app, not the message; the next post will go through.
- No `post` and no `slack.*` line — the frame never reached the relay: go back to
  [socket](#1-socket).

Then check the app itself: **Event Subscriptions** on (for a reply to arrive), Socket Mode on,
the app installed to the workspace. A reply that arrives but is refused is a different fault,
and the relay names it: `reply.ignored` (not the allowlisted user, not a thread reply, or an
unknown thread), `reply.refused` with `reason` (`question_message`, `already_continued`,
`gone`, `notice_missing`).

## A decision that went wrong

| Symptom | Line to look at | Meaning |
| --- | --- | --- |
| message still looks pending after you answered in the terminal | `ask.closed` (plugin) then `ask.edit` (relay) | the plugin waits for `tool_result`; if it never arrives, `ask.closed` with `outcome: "unknown"` degrades the edit to a status-only one and moves the record to `expired`, because `answered-terminal` promises answers the relay never got |
| an option's preview never shows anywhere | `ask.open` (plugin): `previews` | how many preview bodies left the plugin. It is counted on what was sent, so `0` on a questionnaire that shows previews in the terminal means the join from `tool_call` missed, which is a plugin fault; a number above `0` means the preview reached the relay and the fault is after it. To see what the relay holds, read the record: `VALKEY_URL` and the db from `VALKEY_DB` (default `4`), key `pisig:question:<toolCallId>`; a `preview` on an option there has arrived intact |
| click does nothing | `ask.click.stale` / `ask.click.offline` | the state is no longer `pending`, or the instance is not live; the click gets an ephemeral note |
| click does nothing, and Slack's own client says `dispatch_failed` | `slack.interaction.unparsed` (relay), or no line at all | `dispatch_failed` is Slack saying it got no answer it could use, which is what an acknowledged-but-unhandled click looks like. With `slack.interaction.unparsed`, a payload arrived whose shape the relay does not read: its `type` and `actionId` are on the line, which is a relay bug to fix rather than a setup fault. With no line at all, the click never reached the relay: check `slack.socket_mode` says connected, and that the relay running is the one built from the code you think (`/healthz` gives its `version` and `uptimeSeconds`) |
| "already answered" after you answered in Slack | `ask.verdict` with `ok: false`, `code: "not_found"` | the terminal won the race; the message is edited to say so |
| modal submit refused with a per-question error | no relay line at all | a question is unanswered; Slack re-opens the modal on the same view |
| the preview under a question does not change on select | `ask.preview` (relay) | one line per change the relay acted on, naming the `questionIndex` and `optionIndex`; `ask.preview.skipped` with `reason: "multi_select"` is by design, since a multi-select question has no preview. No line at all means the `block_actions` never arrived, so check `slack.failed` for `openModal` first |
| the modal opens on a selected radio but the preview stays on its hint | `slack.interaction` (debug), or its absence | in order of likelihood. **No `slack.interaction` line at all when an option is selected** means Slack sent nothing: a control inside an `input` block dispatches a change only when that block says `dispatch_action: true`, which the modal sets on every single-select question; if it is missing there, that is the fault. `ask.preview` with `optionIndex: null` means the payload arrived and the relay could not read the selection; `actionValue` is what the action said and `stateType` what the view's state held. `slack.interaction` just above either has the action's keys and selected option as Slack sent them, which is the evidence for any fix |
| `slack.failed` for `updateModal` right after a quick double switch | `ask.preview` twice, then the failure | the update for the earlier selection lost the race and Slack refused its stale `hash`; the later selection is what the modal shows, which is the correct one |
| two answers to one question | impossible by design | the plugin is the gate for questions, the store's compare-and-swap for notices |

## Logs

Both processes write one JSON object per line. The plugin writes to
`$PI_CODING_AGENT_DIR/pi-slack-signal.log` (or beside `PISIG_STATE_FILE`), the relay to
stdout. `ts` is always the line's own ISO time; a Slack message timestamp is `messageTs`,
never `ts`. Every line has `ts`, `level`, `event` and `source`, plus the fields named above. Each
process registers every token it knows with the logger as a secret, so a token is replaced
with `[redacted]` wherever it would otherwise appear.

```sh
jq -c 'select(.event|test("ask|post|reply|revoked|stale|failed"))' \
  ~/.pi/agent/pi-slack-signal.log
```

## The relay container does not start

A container that exits before `relay.listening` never wrote a log line. Its stderr has one
sentence, and it is the whole diagnosis. The `slack.dm.refused` rows below are the exception
in shape only: the relay has listened, logged that line, and exited 1 — so the startup probe
fails and the LAST LOG LINE is the diagnosis.

| stderr | Meaning | Next |
| --- | --- | --- |
| `<NAME> is required` | that variable was empty or unset | add the secret named; the five are `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `SLACK_USER_ID`, `PISIG_TOKEN`, `VALKEY_URL` |
| `slack.dm.refused` with `cannot_dm_bot` | `SLACK_USER_ID` is the app's OWN bot user — the `user_id` `auth.test` returns for the bot token | copy the HUMAN member's id (profile → ⋯ → Copy member ID, workspace switcher showing the right workspace). `conversations.open` with that id answers `ok` and a `D…` channel; that is the one-call check before writing it |
| `slack.dm.refused` with `user_not_found` | the id is not a member of the workspace this app is installed to | same fix: the id and the app must be from one workspace |

Once it listens, the probe and the logs answer separately, which is the point:

| What you see | Line | Meaning |
| --- | --- | --- |
| `/healthz` → `200`, no DM ever arrives | `slack.socket_mode` | the app token was accepted; the fault is after the socket |
| `/healthz` → `503`, `"valkey": "down"` | none; the probe is the signal | `VALKEY_URL` is wrong or Valkey is unreachable — the *only* thing that makes a relay unhealthy |
| `/healthz` → `200`, no `slack.*` line | `slack.socket_mode_failed` with `reason: "invalid_auth"` | `SLACK_APP_TOKEN` is wrong; regenerate it with `connections:write` |
| `slack.socket_mode_failed` with a transport reason | `reason` names `ECONNREFUSED`, `ENOTFOUND`, … | the pod has no egress to Slack; that is a network policy, not a token |
| pod restarts in a loop | `relay.listening` repeats | the runtime is killing it: check the probe path is `/healthz` on `PORT`, and that the root filesystem is read-only and writable nowhere |

A relay whose Slack token is bad keeps answering `/healthz`. That is deliberate: a Slack
outage must not look like a dead process, so the platform restarts it for a store failure and
for nothing else.
