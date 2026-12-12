# PiSlackSignal

Notifications and decisions, not conversations.

PiSlackSignal is a bridge between a locally running **pi** and one Slack DM: pi asks, the
question arrives in Slack, you answer it there and the answer goes back to the pi that
asked; when a run settles, the result arrives and a reply in its thread continues the run.
Pi keeps running on your machine. Slack carries notices and decisions, and never becomes a
bot that drives the agent.

> **Status: usable, not deployed.** Everything below is implemented and covered by the test
> suite: the pi package installs with one `pi install git:` command, a `tui` session mirrors
> its pending questions and settled runs into one Slack DM, and the relay runs from five
> environment variables, on a laptop or as the container image this repository builds. What
> is not here is the homelab deployment: putting the relay in the cluster is its own change
> in the cluster's repository. The design is settled in
> [the spec](.scratch/pi-slack-signal/spec.md).

## Contents

- [Install](#install) the pi side and point it at a relay.
- [Run the relay](#run-the-relay) yourself, or run [the image](#the-image).
- [Operating it](#operating-it) with `/signal:*` and [the runbook](docs/runbook.md).

## What it does

- **A decision.** An `ask_user_question` left unanswered for a configurable delay becomes
  one message carrying every question, every option and its description, with a single
  **Answer** button. The modal behind it collects the choices and a free-text answer for
  any question whose options do not fit, and returns them as the same structured answer
  the terminal dialog produces. An option's markdown preview follows the selection inside
  the modal, as it follows the highlighted option in the terminal. Whichever window
  answers first wins, and the message is edited to say which one it was.
- **A notice.** `agent_settled` becomes one message with the status and the final assistant
  text. A reply in its thread becomes a user message for the same session, exactly once: the
  message is edited to `Continued` with the reply's first line, and any later reply — or one
  arriving while pi is running again, or after the session ended — is refused with an
  ephemeral note and injects nothing.

## Install

The pi side is a package, installed into pi directly; it has no build step, because the
package declares its extension source under `pi.extensions` and pi installs the runtime
dependencies itself.

```sh
pi install git:github.com/2017fighting/pi-slack-signal
```

Then point it at a relay. Both values are needed; with either missing the extension does
nothing at all, so an installed-but-unconfigured package never changes how pi behaves. The
environment wins over a JSON file for machines where you cannot set variables — see
[configuring the pi side](docs/configuration.md) for the file's path and every variable.

| Variable | Meaning |
| --- | --- |
| `PISIG_URL` | The relay's WebSocket URL, `ws://…` or `wss://…` (`/ext` is appended when absent) |
| `PISIG_TOKEN` | The relay token, sent in the first frame and never in a URL |
| `PISIG_MACHINE` | The name a notice shows; the hostname by default |
| `PISIG_DELAY_SECONDS` | How long a question stays open in the terminal before mirroring, default 30 |
| `PISIG_NOTICE_CHARS` | The cap on a notice's assistant text, default 2500 |
| `PISIG_ENABLED` | `false` starts every session with mirroring off; `/signal:on` restores it |

## Run the relay

The relay is the process the extension dials. It owns the Slack app, so it is the only
thing that holds a Slack credential, and it needs a Valkey to keep its state across
restarts. It needs Bun, at the version `mise.toml` pins — the one the image builds with —
so `mise exec --` ahead of the commands below runs them on it. From a checkout:

```sh
export SLACK_BOT_TOKEN=xoxb-…      # from the Slack app page
export SLACK_APP_TOKEN=xapp-…     # the app-level token, connections:write
export SLACK_USER_ID=U0…          # the one member allowed to answer
export PISIG_TOKEN=…              # the token the extension presents
export VALKEY_URL=redis://…

bun install --frozen-lockfile
bun run packages/relay/src/main.ts
```

Those five are all it needs. One that is absent stops it with `<NAME> is required` before
it starts, and `PORT` (`7777`), `VALKEY_DB` (`4`) and `PISIG_REVOKED_TOKENS` are optional.
`GET /healthz` answers as soon as it is listening, without contacting Slack. The Slack app
itself — manifest, scopes, token rotation — is in [the Slack app page](docs/slack-app.md).

## The image

The relay ships as a container image, and that is the normal way to run it in a cluster:

```sh
docker run --rm -p 7777:7777 \
  -e SLACK_BOT_TOKEN -e SLACK_APP_TOKEN -e SLACK_USER_ID -e PISIG_TOKEN -e VALKEY_URL \
  ghcr.io/2017fighting/pi-slack-signal:0.1.0
```

[`docs/ci/publish-image.workflow.yml`](docs/ci/publish-image.workflow.yml) publishes it to
`ghcr.io/2017fighting/pi-slack-signal` when a **version tag** is pushed, as one manifest for
`linux/amd64` and `linux/arm64`. It is the workflow a repository admin installs once as
`.github/workflows/image.yml` — see [publishing the image](docs/ci/README.md) for why it is
not already there and the one command that puts it there:

| Tag | Use |
| --- | --- |
| `<version>` (`0.1.0`) | **what a deployment pins** — one build, named, so a rollback is one tag |
| `latest` | for looking around, never for a deployment |

The image is `gcr.io/distroless/cc-debian12:nonroot`: one compiled binary, no shell and no
package manager, uid `65532`. It writes no file, so `readOnlyRootFilesystem: true` works and
there is no volume or PVC — every decision lives in Valkey. Socket Mode dials out, so
nothing from Slack needs a route in. Building it by hand is
`docker buildx build --platform linux/amd64,linux/arm64 -t pi-slack-signal .`.

The build and run details, including what the image does and does not guarantee, are in
[running the relay](docs/relay.md#the-image).

## Operating it

| Command | Effect |
| --- | --- |
| `/signal:off` | Stop mirroring for this session; its pending questions are marked session ended |
| `/signal:on` | Restore mirroring for this session |
| `/signal:status` | Configured, connected, the relay with its token redacted, machine, instance and session ids, and the last frame acknowledged |

An operator who has to debug a missing message starts at
[the runbook](docs/runbook.md), which walks socket → session → post → Slack API. The Slack
app, its manifest and scopes, and how to rotate the tokens are in
[the Slack app page](docs/slack-app.md). The relay's environment, frames, `/healthz` and logs
are in [running the relay](docs/relay.md).

## Design

Two processes and one store. A pi extension listens on the question plugin's event bus and
dials out; an always-on relay owns the Slack app, the DM and the modal. The mapping from a
question to its Slack message lives in Valkey, so the relay is stateless and restartable.
Slack runs over Socket Mode, and the only inbound path into the cluster is the plugin's
WebSocket.

The full design — what was chosen, what was rejected and why — is in
[the spec](.scratch/pi-slack-signal/spec.md).

## Out of scope

Starting or driving a session from Slack, remote shell, file transfer, streaming the
conversation, multi-user and per-channel routing. Declining a question stays a terminal
gesture: Slack has no way to hand the agent a run without an answer.

## Repository

- [`docs/`](docs/) — configuring pi, the Slack app, running the relay and the image, and the
  runbook
- [`Dockerfile`](Dockerfile) and [`docs/ci/`](docs/ci/) — the image and the workflow that
  publishes it
- [`packages/relay`](packages/relay) — the relay; [`packages/extension`](packages/extension)
  — the pi side; `packages/protocol` and `packages/core` are shared
- [`test/`](test/) — the suite, including
  [`image-contract.test.ts`](test/image-contract.test.ts), which starts the image's
  entrypoint with only the five variables
- [`.scratch/pi-slack-signal/spec.md`](.scratch/pi-slack-signal/spec.md) — problem, solution,
  user stories, implementation and testing decisions
