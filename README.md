# PiSlackSignal

Notifications and decisions, not conversations.

PiSlackSignal is a bridge between a locally running **pi** and one Slack DM: pi asks, the
question arrives in Slack, you answer it there and the answer goes back to the pi that
asked; when a run settles, the result arrives and a reply in its thread continues the run.
Pi keeps running on your machine. Slack carries notices and decisions, and never becomes a
bot that drives the agent.

> **Status: design.** Nothing is implemented yet. The decisions are settled in
> [the spec](.scratch/pi-slack-signal/spec.md) and broken into
> [nine dependency-ordered tickets](.scratch/pi-slack-signal/issues/); the first is a
> walking skeleton that installs with `pi install git:` and posts a settlement.

## What it does

- **A decision.** An `ask_user_question` left unanswered for a configurable delay becomes
  one message carrying every question, every option, its description and its markdown
  preview, with a single **Answer** button. The modal behind it collects the choices and a
  free-text answer for any question whose options do not fit, and returns them as the same
  structured answer the terminal dialog produces. Whichever window answers first wins, and
  the message is edited to say which one it was.
- **A notice.** `agent_settled` becomes one message with the status and the final assistant
  text. A reply in its thread becomes a user message for the same session, exactly once.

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

- [`.scratch/pi-slack-signal/spec.md`](.scratch/pi-slack-signal/spec.md) — problem, solution,
  user stories, implementation and testing decisions
- [`.scratch/pi-slack-signal/issues/`](.scratch/pi-slack-signal/issues/) — nine tracer-bullet
  tickets with their blocking edges
