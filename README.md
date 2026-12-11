# PiSlackSignal

Notifications and decisions, not conversations.

PiSlackSignal is a bridge between a locally running **pi** and one Slack DM: pi asks, the
question arrives in Slack, you answer it there and the answer goes back to the pi that
asked; when a run settles, the result arrives and a reply in its thread continues the run.
Pi keeps running on your machine. Slack carries notices and decisions, and never becomes a
bot that drives the agent.

> **Status: in progress.** The package installs with `pi install git:`, a `tui` session
> connects to the relay from `PISIG_URL` and `PISIG_TOKEN` (or a config file), each settled
> run posts one DM with its status and final text, a pending question arrives with the whole
> questionnaire and is answered from Slack, a reply in a notice's thread continues the run,
> lifecycle and operations are covered, and the relay ships as a container image. The design
> is settled in [the spec](.scratch/pi-slack-signal/spec.md) and broken into
> [nine dependency-ordered tickets](.scratch/pi-slack-signal/issues/).

## What it does

- **A decision.** An `ask_user_question` left unanswered for a configurable delay becomes
  one message carrying every question, every option, its description and its markdown
  preview, with a single **Answer** button. The modal behind it collects the choices and a
  free-text answer for any question whose options do not fit, and returns them as the same
  structured answer the terminal dialog produces. Whichever window answers first wins, and
  the message is edited to say which one it was.
- **A notice.** `agent_settled` becomes one message with the status and the final assistant
  text. A reply in its thread becomes a user message for the same session, exactly once: the
  message is edited to `Continued` with the reply's first line, and any later reply — or one
  arriving while pi is running again, or after the session ended — is refused with an
  ephemeral note and injects nothing.

## Install

```sh
pi install git:github.com/2017fighting/pi-slack-signal
```

No build step: the package declares its extension source under `pi.extensions` and pi
installs the runtime dependencies itself.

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

- [`docs/`](docs/) — configuring pi, the Slack app, running the relay, and the runbook
- [`.scratch/pi-slack-signal/spec.md`](.scratch/pi-slack-signal/spec.md) — problem, solution,
  user stories, implementation and testing decisions
- [`.scratch/pi-slack-signal/issues/`](.scratch/pi-slack-signal/issues/) — nine tracer-bullet
  tickets with their blocking edges
