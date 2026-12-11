# Running the relay

The relay is the only process that holds a Slack credential. It accepts outbound-dialled
WebSocket connections from pi (nothing on the pi machine listens), and it owns the Slack app
over Socket Mode.

## Environment

| Variable | Required | Meaning |
| --- | --- | --- |
| `PISIG_TOKEN` | yes | The token every plugin presents in its `hello` frame |
| `PISIG_ALLOWED_USER` | yes | The one Slack user id allowed to act; also the DM's owner |
| `SLACK_BOT_TOKEN` | yes | `xoxb-…`, used for `conversations.open`, `chat.postMessage`, `chat.update`, `views.open` and `chat.postEphemeral` |
| `SLACK_APP_TOKEN` | yes | `xapp-…`, required by Socket Mode |
| `VALKEY_URL` | yes | The shared Valkey |
| `VALKEY_DB` | no | Defaults to `4`; 1–3 belong to other apps in this cluster |
| `PORT` | no | Defaults to `7777` |
| `PISIG_REVOKED_TOKENS` | no | Comma-separated tokens an operator rotated away; a plugin still presenting one is told `revoked` |

```sh
bun run packages/relay/src/main.ts
```

The plugin's socket is the relay's only inbound path. A bad token is refused with close code
`4401` and logged as `auth.rejected`; a token an operator rotated away gets a `revoked` frame
first and is logged as `auth.revoked`; an unknown frame is refused with `4406`.

## Health

`GET /healthz` is the probe a platform watches. It answers without contacting Slack, so a
Slack outage does not look like a dead process, and it answers before the first plugin
connects:

```json
{ "status": "ok", "version": "0.1.0", "valkey": "ok", "uptimeSeconds": 41, "instances": 1 }
```

`200` with `"valkey": "ok"` is healthy. A Valkey that does not answer is `503` with
`"status": "degraded"` and `"valkey": "down"`, because every decision lives in the store and
a relay that cannot reach it cannot keep one.

## Frames

Both sides speak versioned JSON frames, append-only. The current version is `3`, which added
the relay's `revoked` frame; `2` added an optional `preview` body to an ask option so a
questionnaire's markdown travels inside `ask.open` instead of a frame of its own. A reader
accepts versions `1` through `3` — an older frame is a valid subset of the newer shape — and
refuses anything newer, because a shape it cannot know is worse guessed at than refused.

`revoked` is the only frame of this version: the relay sends it to a plugin whose
`PISIG_TOKEN` an operator has rotated away, before closing the socket with `4401`.

| Direction | Frames |
| --- | --- |
| plugin → relay | `hello`, `session`, `ask.open`, `ask.verdict`, `ask.closed`, `settled`, `reply.ack`, `session.end`, `pong` |
| relay → plugin | `hello.ok`, `ask.answer`, `reply`, `ping`, `revoked` |

## Replying to a settled notice

Every posted notice is written to the store under `pisig:notice:<noticeId>` together with a
`pisig:thread:<channel>:<ts>` pointer, so a thread reply finds the message it answers and a
restart loses neither. A DM `message` event is handled as follows:

| Situation | Result |
| --- | --- |
| Not the allowlisted user | `reply.ignored`, no Slack call at all |
| Not a thread reply (a loose DM) | `reply.ignored`, no Slack call |
| A reply under a question message | `reply.refused`, ephemeral: answers travel through the modal |
| The notice already took its one reply | `reply.refused`, ephemeral "already continued" |
| The notice's instance is not live | `reply.refused`, ephemeral `pi is running — this notice has expired` |
| Otherwise | a `reply` frame to the plugin; the message moves only on its `reply.ack` |

The plugin owns the gate because it is the only side that knows whether this session is still
sitting on this notice. It acks `ok` after consuming the notice and injecting the reply as a
user message, or nacks with `expired` (a run started again, or the session no longer holds
the notice) or `not_found`. Only an `ok` ack edits the message, so the DM never claims a
continuation that did not happen. The reply text is a user message and is never interpreted
as a command.

## Logs

One JSON object per line, on stdout. Every transition is a line: `relay.listening`,
`connect`, `session`, `post`, `ask.post`, `ask.modal.open`, `ask.modal.closed`,
`ask.answer`, `ask.verdict`, `ask.edit`, `ask.ephemeral`, `reply.forwarded`,
`reply.accepted`, `reply.refused`, `reply.ignored`, `auth.rejected`, `frame.rejected`,
`disconnect`, and the lifecycle lines below. Both processes register the tokens as secrets
with the logger, so a token is replaced with `[redacted]` wherever it would otherwise appear.

| Line | When | Fields |
| --- | --- | --- |
| `session.end` | the plugin's session is over, before its socket closes | `instanceId`, `sessionId`, `reason` |
| `ask.expire` | a pending message stops being answerable | `toolCallId`, `channel`, `messageTs`, `state: "expired"`, `reason: "session_end" \| "stale"` |
| `ask.reopen` | a reconnect restores an expired message to `pending` | `toolCallId`, `channel`, `messageTs`, `state: "pending"` |
| `ask.post.skipped` | a re-announce of a message that already exists | `toolCallId`, `state` or `reason` |
| `presence.stale` | an instance went silent past the window | `instanceId`, `heartbeatAt` |
| `slack.dedupe` | the same `event_id` was delivered twice | `eventId` |
| `slack.retry` | a Slack call was rate-limited or failed transiently | `action`, `attempt`, `reason`, `waitMs` |
| `slack.failed` | a Slack call gave up after its attempts | `action`, `attempt`, `reason` |
| `auth.revoked` | a plugin presented a token an operator rotated away | `instanceId`, `reason: "token_rotated"` |

## Lifecycle

A pending message is answerable iff its state is `pending` **and** its instance is live,
where live means its `pisig:presence:<instanceId>` key exists with a fresh heartbeat. Two
things end an instance:

- The plugin sends one versioned `session.end` while its socket is still open, so the relay
  can act before the connection disappears. A socket close alone cannot be told apart from a
  crash, which is why the frame exists. The relay edits every pending message of that
  instance to `Session ended`, moves the record to `expired`, and removes the presence record.
  Every later click or submit is refused with an ephemeral note, never an error page.
- An instance silent past the heartbeat window (`staleAfterMs`, 45 s by default) is treated
  the same way by the sweep, which removes the presence record after expiring its messages.

A reconnect inside the window re-announces each questionnaire the plugin had already
mirrored, under the same `toolCallId`. The relay reuses the existing message: one that is
still `pending` is a no-op (`ask.post.skipped`), and one a sweep expired is edited back to
`pending` on the same `ts` (`ask.reopen`). Nothing is posted twice, and the same holds for a
relay restart, because the message mapping lives in the store and not in memory.

A Slack `message` event carries its `event_id`, and the relay claims it with `SET NX` under
`pisig:dedupe:<eventId>` (one-hour TTL) before doing anything else, so a redelivery — even
one that crosses a restart — costs one log line and nothing more.

Every Slack call goes through one retry policy: `ratelimited` waits out Slack's own
`retry_after` (capped), a 5xx or a reset connection doubles a short backoff, and the last
attempt's failure is logged as `slack.failed`. A call that never succeeds costs the message,
never the plugin or the terminal; the next frame on the socket is still handled.

## State

State lives in Valkey under `pisig:` so the relay restarts like every other app in the
cluster. Presence is the only liveness authority: an instance is live iff its key exists
with a fresh heartbeat, and the relay refreshes that heartbeat from each `pong` it receives.
The DM's channel id is stored per user, because no channel id exists in configuration: the
relay opens the conversation itself on the first post. Each open questionnaire's
question-to-message mapping lives under `pisig:question:<toolCallId>` (7-day TTL), so a
relay restart between post and answer leaves the `Answer` button working. Each notice lives
under `pisig:notice:<noticeId>` (7-day TTL) with its thread pointer, and the move from
`settled` to `continued` is a compare-and-swap, so two Slack deliveries of the same reply
cannot both be accepted.

| Key | TTL | Why |
| --- | --- | --- |
| `pisig:presence:<instanceId>` | 90 s | liveness; refreshed by every `pong` |
| `pisig:dm:<userId>` | 7 days | the DM channel, opened once |
| `pisig:question:<toolCallId>` | 7 days, sliding | the card a restart must still answer |
| `pisig:thread:<channel>:<ts>` | as its question or notice | which message a thread replies to |
| `pisig:notice:<noticeId>` | 7 days | a reply the next day still finds its thread |
| `pisig:dedupe:<eventId>` | 1 hour | Slack retries within minutes |
