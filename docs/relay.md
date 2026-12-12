# Running the relay

The relay is the only process that holds a Slack credential. It accepts outbound-dialled
WebSocket connections from pi (nothing on the pi machine listens), and it owns the Slack app
over Socket Mode.

## Environment

Five variables are required, and the image is built to need no sixth. One that is absent
stops the process with `<NAME> is required` on stderr, before it starts a relay or logs a
line, so a deployment that sees that message knows exactly which secret to add.

| Variable | Required | Meaning |
| --- | --- | --- |
| `SLACK_BOT_TOKEN` | yes | `xoxb-…`, used for `conversations.open`, `chat.postMessage`, `chat.update`, `views.open` and `chat.postEphemeral` |
| `SLACK_APP_TOKEN` | yes | `xapp-…`, required by Socket Mode |
| `SLACK_USER_ID` | yes | The one Slack user id allowed to act; also the DM's owner |
| `PISIG_TOKEN` | yes | The token every plugin presents in its `hello` frame |
| `VALKEY_URL` | yes | The shared Valkey |
| `PORT` | no | Defaults to `7777` |
| `VALKEY_DB` | no | Defaults to `4`; 1–3 belong to other apps in this cluster |
| `PISIG_REVOKED_TOKENS` | no | Comma-separated tokens an operator rotated away; a plugin still presenting one is told `revoked` |

```sh
bun run packages/relay/src/main.ts
```

Startup order is part of the contract. The relay listens on `PORT` first, so `/healthz`
answers even while Slack is unreachable, then dials Socket Mode:

| Line | Means |
| --- | --- |
| `relay.listening` | the probe answers from here on |
| `slack.socket_mode` with `connected: true` | Slack acknowledged the app token |
| `slack.socket_mode_failed` with `reason` | Slack refused the app token, or was not reachable; `reason` is Slack's own code (`invalid_auth`) or the transport error |
| `slack.dm.ready` with `channel` | the DM to `SLACK_USER_ID` is open: the id names a human member of this workspace |
| `slack.dm.refused` with `reason` | it does not — `cannot_dm_bot` (the id is the app's OWN bot user) or `user_not_found` (no such member here). **The process exits 1 on this line** |
| `slack.dm_unavailable` with `reason` | Slack was throttled or unreachable; not fatal, the first message retries the open |

The DM is opened once at startup for the same reason `<NAME> is required` exits before
logging: `SLACK_USER_ID` is the one value Slack must VOUCH for, and nothing else in the relay
would ask until the first message — by which point `/healthz` has been 200 for hours and
every notice is `post.skipped` (2026-12-12, `cannot_dm_bot` behind a green pod). The two
refusals that mean the id is not a human member are fatal and carry Slack's own code; a
Slack outage is not, and keeps the answer the next paragraph gives.

`slack.socket_mode_failed` never stops the process and never changes `/healthz`: the Slack
and Valkey failures are reported by different lines, so a bad Slack token cannot be read as
a bad `VALKEY_URL`.

The plugin's socket is the relay's only inbound path. A bad token is refused with close code
`4401` and logged as `auth.rejected`; a token an operator rotated away gets a `revoked` frame
first and is logged as `auth.revoked`; an unknown frame is refused with `4406`.

## Health

`GET /healthz` is the probe a platform watches. It answers without contacting Slack, so a
Slack outage does not look like a dead process, and it answers before the first plugin
connects:

```json
{ "status": "ok", "version": "0.1.1", "valkey": "ok", "uptimeSeconds": 41, "instances": 1 }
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
| The notice's instance is not live | `reply.refused`, ephemeral `this pi session has ended — this notice has expired` |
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
A Slack message timestamp is always `messageTs`, never `ts`: the logger owns `ts` for the
line's own time.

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
cannot both be accepted. An answer in flight is stored too, so no restart loses it: a modal
submission waits under `pisig:submission:<requestId>` until the plugin's verdict says which
answers won, and a forwarded thread reply waits under `pisig:reply:<replyId>` until its ack.
Taking either record is a get-and-delete, so a redelivered verdict or ack moves the DM once,
and a reconnect replays a reply still owed an ack instead of leaving the thread silent.

| Key | TTL | Why |
| --- | --- | --- |
| `pisig:presence:<instanceId>` | 90 s | liveness; refreshed by every `pong` |
| `pisig:dm:<userId>` | 7 days | the DM channel, opened once |
| `pisig:question:<toolCallId>` | 7 days, sliding | the card a restart must still answer |
| `pisig:thread:<channel>:<ts>` | as its question or notice | which message a thread replies to |
| `pisig:notice:<noticeId>` | 7 days | a reply the next day still finds its thread |
| `pisig:submission:<requestId>` | 15 min | the answers a restart must still render |
| `pisig:reply:<replyId>` | 15 min | the reply a restart must still ack |
| `pisig:dedupe:<eventId>` | 1 hour | Slack retries within minutes |

## The image

The relay ships as a container image, and the image is the normal way to run it. The
[`Dockerfile`](../Dockerfile) builds it: one stage compiles `packages/relay/src/main.ts` into
a single binary from `bun.lock`, and a second copies that binary onto
`gcr.io/distroless/cc-debian12:nonroot`. There is no shell, no package manager and no Node
or Bun runtime in the final image, so nothing has to be patched there at run time.

The publishing workflow is [`.github/workflows/image.yml`](../.github/workflows/image.yml).

**Which tag to pin.** A version tag is the only thing that publishes, and it publishes
exactly one image tag. Pushing `v0.1.1` publishes

```
ghcr.io/<owner>/pi-slack-signal:0.1.1     # pin this
```

and nothing else: there is no `latest`, no branch tag and no manual trigger, so the
registry only ever holds what was released. A deployment pins the version tag it was
released as (`0.1.1`): an operator can then say which build is running, and a rollback is
one tag. The workflow needs no repository secret; it authenticates to `ghcr.io` with its
own `GITHUB_TOKEN`.

**How to release.** Bump the version, everywhere it is written, to the same value —
`version` in `package.json`, `SERVER_VERSION` in `packages/relay/src/relay.ts`, and
`EXTENSION_VERSION` in `packages/extension/src/signal.ts` — and the five test literals
that pin what `/healthz` and the `hello` frame report (`test/image-contract.test.ts`,
`test/operations.test.ts`, `test/wire.test.ts`), plus the version string in this page, the README
and the runbook's sample output. `rg -n '<old version>'` over the tree is the check that
none was missed: the tests fail on the three code sites, nothing fails on a stale doc.
Merge, then push the tag:

```sh
git tag v0.1.1
git push origin v0.1.1
```

The workflow runs the test suite first, then refuses anything that is not strict
`vMAJOR.MINOR.PATCH` (no pre-release suffix) or that does not match `version` in
`package.json`, so the version `/healthz` reports is the version on the image. To publish
the same version again, delete the tag and push it again; the image tag is overwritten.

The image is `linux/amd64` only. The package is public, like the repository, so
`docker pull ghcr.io/<owner>/pi-slack-signal:0.1.1` needs no login.

**How a container runs it.** Five variables in, two properties expected of the runtime:

```sh
docker run --rm \
  -e SLACK_BOT_TOKEN -e SLACK_APP_TOKEN -e SLACK_USER_ID -e PISIG_TOKEN -e VALKEY_URL \
  -p 7777:7777 \
  ghcr.io/<owner>/pi-slack-signal:0.1.1
```

- `readOnlyRootFilesystem: true` works: the process writes no file. Its only state is in
  Valkey under `pisig:`, so there is no volume, no PVC and no empty directory to mount.
- It runs as uid/gid `65532` (`nonroot`), listens on `7777` on all interfaces, and answers
  `GET /healthz` there. A Kubernetes probe uses that path for startup, readiness and
  liveness; a store outage answers `503` so the pod is not restarted for the wrong reason.
- Socket Mode is outbound, so the pod needs no inbound route from Slack. The one inbound
  path is the plugin's WebSocket on `7777`, `/ext`.

Building it yourself is the same two commands the workflow runs:

```sh
docker buildx build --platform linux/amd64 -t pi-slack-signal .
```

The build is reproducible from the lockfile: `bun install --frozen-lockfile` in the build
stage is what decides which dependencies are compiled in.

**What is not claimed here.** The workflow publishes the image when a version tag is
pushed; nothing in this checkout pushes to a registry. The start contract the image depends
on *is* verified without a container, by `test/image-contract.test.ts`, which builds the
same binary with `scripts/build-relay.ts` and starts it with only those five variables.
