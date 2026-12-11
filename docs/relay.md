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

```sh
bun run packages/relay/src/main.ts
```

The plugin's socket is the relay's only inbound path. A bad token is refused with close code
`4401` and logged as `auth.rejected`; an unknown frame is refused with `4406`.

## Frames

Both sides speak versioned JSON frames, append-only. The current version is `2`, which
added an optional `preview` body to an ask option so a questionnaire's markdown travels
inside `ask.open` instead of a frame of its own. A reader accepts versions `1` through `2`
— an older frame is a valid subset of the newer shape — and refuses anything newer, because
a shape it cannot know is worse guessed at than refused.

## Logs

One JSON object per line, on stdout. Every transition is a line: `relay.listening`,
`connect`, `session`, `post`, `ask.post`, `ask.modal.open`, `ask.modal.closed`,
`ask.answer`, `ask.verdict`, `ask.edit`, `ask.ephemeral`, `auth.rejected`,
`frame.rejected`, `disconnect`. Both processes register the tokens as secrets with the
logger, so a token is replaced with `[redacted]` wherever it would otherwise appear.

## State

State lives in Valkey under `pisig:` so the relay restarts like every other app in the
cluster. Presence is the only liveness authority: an instance is live iff its key exists
with a fresh heartbeat, and the relay refreshes that heartbeat from each `pong` it receives.
The DM's channel id is stored per user, because no channel id exists in configuration: the
relay opens the conversation itself on the first post. Each open questionnaire's
question-to-message mapping lives under `pisig:question:<toolCallId>` (7-day TTL), so a
relay restart between post and answer leaves the `Answer` button working.
