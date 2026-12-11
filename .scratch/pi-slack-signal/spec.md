# PiSlackSignal — Product Spec

## Problem Statement

I run `pi` in a terminal on my own machine. When it needs a decision it opens
`ask_user_question` in that terminal and blocks; when it finishes a run it prints a summary
and stops. Both moments need me to be sitting in front of that terminal.

- If I step away, the agent is parked on a question I cannot see, and the options — each
  with its description and, often, a markdown preview — exist only on that screen. A phone
  notification that says "pi is waiting" would be useless without the content.
- If a run finishes while I am away, the result sits in a terminal I am not looking at.
- My existing Slack notifications are one-way: an incoming webhook bound to one channel,
  no replies, no questions, no state. They tell me *that* something happened and nothing
  about *what* to do.
- Every terminal I leave running is a separate thing to check. There is no place where
  "pi needs you" lands.

Starting another agent, a remote shell, or a Slack bot is not the answer: the agent must
stay on my machine, with my files and my credentials.

## Solution

A small always-on relay plus a pi extension. The extension mirrors exactly two things to a
single Slack DM with the user: a decision pi is blocked on, and the end of a run.

- A pending question arrives as one DM message that renders the whole questionnaire —
  every question, every option, every description, every preview — with a single **Answer**
  button. The button opens a modal that collects the answers and sends them back to the pi
  that asked, so the terminal dialog closes and the model receives the same structured
  answer it would have received if I had typed it.
- The end of a run arrives as one DM message with the status and the final assistant text.
  Replying in that message's thread continues the run: the reply becomes a user message to
  the same pi session.
- Whichever window answers first wins. If I answer in the terminal, the DM message is
  edited to say so, with the answers I gave. If I answer in the DM, the terminal dialog
  closes. Nothing is ever answered twice.
- Nothing on my machine accepts an inbound connection, and there is no way to start, abort
  or drive a session from Slack other than to answer a question that was actually asked or
  to reply to a run that actually finished.

## User Stories

1. As a pi user, I want to install the bridge with one `pi install git:` command, so that I
   do not have to build or copy files.
2. As a pi user, I want to configure the relay URL and token with environment variables, so
   that the same machine image works everywhere and no secret lands in a config file.
3. As a pi user, I want a config file fallback for machines where I cannot set environment
   variables, so that configuration is not a hard requirement on the environment.
4. As a pi user, I want the extension to stay completely silent when it is not configured,
   so that an installed-but-unconfigured package never changes how pi behaves.
5. As a pi user, I want to learn from a single command whether the bridge is configured,
   connected, and idle, so that I can debug without reading logs.
6. As a pi user, I want a Slack DM with the app to be the one place "pi needs me" lands, so
   that I do not have to watch several terminals.
7. As a pi user, I want each notification to name the machine, the working directory and a
   short session id, so that I know which of my terminals is talking.
8. As a pi user, I want a finished run to arrive with its status, so that I can tell a
   completed run from an aborted one.
9. As a pi user, I want a finished run to arrive with the final assistant message, so that I
   can read the outcome without going back to the terminal.
10. As a pi user, I want that message truncated at a known size with a clear marker, so that
    Slack never rejects a long answer and I never lose track of where it was cut.
11. As a pi user, I want to reply to the run's message in a thread and have that reply go to
    the same session, so that I can continue the work from my phone.
12. As a pi user, I want that reply to become a normal user message, so that the transcript
    reads exactly as if I had typed it.
13. As a pi user, I want only the first reply to a run's message to be accepted, so that a
    stale thread cannot start work hours later.
14. As a pi user, I want a reply refused with an explanation when pi is already running
    again, so that my input is never silently queued for a context that no longer exists.
15. As a pi user, I want a reply refused when the session has ended, so that I am not
    writing into a session that is gone.
16. As a pi user, I want a question to reach Slack only if I have not answered it in the
    terminal within a configurable delay, so that sitting at my keyboard produces no traffic.
17. As a pi user, I want a question I answered at the terminal before the delay to produce
    no message at all, so that the DM has no dead cards in it.
18. As a pi user, I want the question message to show every option's full description, so
    that I can decide from the phone without opening the terminal.
19. As a pi user, I want the question message to show an option's markdown preview, so that
    visual comparison (mockups, code, diagrams) survives the trip.
20. As a pi user, I want previews to degrade to "preview available in the terminal" rather
    than to a broken render, so that an unavailable preview never blocks an answer.
21. As a pi user, I want all questions of one `ask_user_question` call in one message, so
    that a four-question interruption is one notification and not four.
22. As a pi user, I want to answer every question in one modal and submit once, so that the
    model never sees a partially applied answer.
23. As a pi user, I want single-select questions as radio buttons and multi-select ones as
    checkboxes, so that the control matches the question.
24. As a pi user, I want to write my own answer instead of choosing an option, so that an
    incomplete option list is not a dead end.
25. As a pi user, I want my own words to override a single-choice selection, so that the
    intent is unambiguous.
26. As a pi user, I want my own words to travel together with a multi-select selection, so
    that "these two, plus this nuance" is expressible.
27. As a pi user, I want the submit to be refused with a per-question error while a question
    is unanswered, so that I cannot lose an answer to a silent rejection.
28. As a pi user, I want a closed modal to change nothing, so that a mis-tap is not a
    decision.
29. As a pi user, I want no way to "decline" from Slack, so that the model is never handed a
    run without an answer; declining stays a terminal gesture.
30. As a pi user, I want a message answered in the terminal to be edited to "answered in the
    terminal" with the answers I gave, so that the DM is a record of what was decided.
31. As a pi user, I want a question cancelled in the terminal to be edited to "cancelled",
    so that a message never looks pending after the fact.
32. As a pi user, I want the buttons removed the moment a question leaves the pending state,
    so that a stale click is impossible.
33. As a pi user, I want a click on an already-closed question to answer with a short
    ephemeral note, so that I understand why nothing happened.
34. As a pi user, I want both windows to be able to answer and exactly one to win, so that a
    race never produces two answers or a half-applied one.
35. As a pi user, I want the losing window to say it lost, so that I am never confused about
    which answer the model got.
36. As a pi user, I want a session that ends to have its pending messages marked "session
    ended", so that nothing on my phone looks actionable when it is not.
37. As a pi user, I want a session that reconnects to restore its pending messages, so that a
    dropped connection does not cost me a question.
38. As a pi user, I want a relay restart to lose no decision and post no duplicate, so that
    deployments are invisible.
39. As a pi user, I want two pi processes on one machine to both work and to be told apart,
    so that parallel work does not merge into one stream.
40. As a pi user, I want a session-level off switch, so that a repository whose content must
    not leave the machine can still run pi.
41. As a pi user, I want that switch to be off by default only where I configured it, so that
    I do not have to re-enable the bridge every session.
42. As a security-conscious user, I want the Slack credentials to exist only on the relay, so
    that a compromised laptop cannot post as the app.
43. As a security-conscious user, I want only my Slack user id to be able to answer, so that
    nobody else in the workspace can decide for me.
44. As a security-conscious user, I want the relay token to be rotatable, so that a leaked
    token can be revoked without renaming anything.
45. As a security-conscious user, I want a reply to be treated as text and never parsed as a
    command, so that Slack is not a remote shell.
46. As an operator, I want the relay to be stateless with its state in the shared Valkey, so
    that it restarts like every other app in the cluster.
47. As an operator, I want a `/healthz` endpoint and structured logs, so that a missing message
    can be traced to a stage.
48. As an operator, I want the relay's only inbound path to be the plugin WebSocket, behind the
    same machine-hop convention as the rest of the cluster, so that no new gate class appears.
49. As an operator, I want the Slack-facing side to be outbound-only (Socket Mode), so that
    Slack needs no route to the cluster.
50. As an operator, I want a runbook for "no message arrived", so that recovery does not depend
    on remembering how it was built.

## Implementation Decisions

**Shape.** Two processes and one shared store: a pi extension (inside pi, on the machine
that hosts the agent) and a relay (always on, in the homelab), with state in the shared
Valkey. The pi side dials out; nothing on the machine listens.

**Integration surface.** The extension consumes the question plugin's public events
(`rpiv:ask-user:prompt`, `answer-result`, `blocked`), pi's own `tool_call`, `tool_result`,
`agent_*` and `session_*` events, and answers with `rpiv:ask-user:answer`. No tool override,
no fork, no dependency on any other bridge. Questions are only mirrored from `tui` sessions;
`rpc`/`print`/`json` hosts cannot accept external answers and stay silent.

**Previews.** The prompt event deliberately omits preview bodies and carries only
`hasPreview`; the full tool input is available on `tool_call` under the same `toolCallId`.
The extension caches the input and joins by question/option index. No upstream patch is
required to ship.

**One message shape per event.** The message is the readable artifact (questions, option
descriptions, previews, a single Answer button); the modal is the only input path. There are
no inline option buttons, no free-text answer in a thread — threads belong to notices — and
no second message per question.

**Timing.** A question is posted only if it is still open after a configurable delay
(default 30 s); the questionnaire's close event cancels a pending post. A settled notice is
posted immediately.

**Terminal answers are recoverable.** `tool_result` carries the questionnaire result
(`details.answers`, `details.cancelled`), and it fires after `execute()` returns — i.e. after
the blocked event clears. The DM edit therefore waits for the result, with a status-only
degradation if it never arrives.

**Reply semantics.** A settled notice is a one-shot continuation trigger: accepted only while
the instance is settled, consumed on the first accepted reply, then edited to "continued" and
refused forever. No queueing, no steering.

**Contracts.** The two sides speak JSON frames over one WebSocket, each carrying a version
and evolving append-only.

| Direction | Frames |
| --- | --- |
| plugin → relay | `hello`, `session`, `ask.open`, `ask.verdict`, `ask.closed`, `settled`, `reply.ack`, `session.end`, `pong` |
| relay → plugin | `hello.ok`, `ask.answer`, `reply`, `ping`, `revoked` |

`ask.answer` carries upstream's answer payload untouched — a list of `questionIndex` with
optional `optionIndexes` and `text` — so no translation layer can drift. A question message
moves through exactly these states, and the `Answer` button exists only in the first:

| State | Meaning |
| --- | --- |
| `pending` | answerable from Slack |
| `answered-slack`, `answered-terminal`, `cancelled-terminal` | settled; the answers are rendered into the message |
| `expired` | the session ended; nothing is accepted |
| `settled` → `continued` | a notice, and its one consumed reply |

State lives in Valkey under a `pisig:` prefix in db 4 (1–3 belong to authelia, outline and
immich in this cluster): instance presence with a heartbeat TTL, a question keyed by
`toolCallId`, a message keyed by its `ts`, a notice keyed by its id, and a dedupe key per
Slack `event_id`. Presence is the only liveness authority: an instance is live iff its key
exists with a fresh heartbeat, and a message is answerable iff its state is `pending` and
its instance is live.

**One gate.** Whoever answers first wins, and the question plugin adjudicates: the relay
sends the answer, reads the verdict and renders a refusal as "already answered" — it never
picks a winner itself. Failure follows the same rule: a relay outage costs the mirror, never
the terminal, and a restart rebuilds from Valkey plus the plugin's re-announcement, with
`toolCallId` making a re-post a no-op.

**One inbound path.** Slack is outbound (Socket Mode). The plugin's WebSocket is the only
inbound hop, and the cluster treats it as a machine hop — a gated hostname declaring that
path, with the credential checked by the relay rather than by the edge.

**Packaging.** The repository is a workspace whose root declares the pi package exactly like
the pi-switch repository does: `pi.extensions` points at the extension source, runtime
dependencies are listed for pi to install, and host-provided packages are peers. The result
is `pi install git:github.com/<owner>/pi-slack-signal` with no build step.

**Configuration.** Environment variables win over a file, and a missing pair disables the
bridge silently: `PISIG_URL`, `PISIG_TOKEN`, and optionally `PISIG_MACHINE`,
`PISIG_ENABLED`, `PISIG_DELAY_SECONDS`, `PISIG_NOTICE_CHARS`.

**Slack surface.** Socket Mode, a bot token, a DM opened with `conversations.open` on first
post. Block Kit message plus a modal. Bolt is not a dependency; the Slack surface is two
small official clients. One allowlisted Slack user id is the entire inbound authorization
model.

**Retirement.** The Slack destination in the existing pi-notify configuration is removed in
the same change that turns this on, so one event never has two delivery channels.

## Testing Decisions

**One seam.** Tests attach at the DM boundary: a harness that starts the real extension and
the real relay in one process, drives pi through a fake host (events in, `sendUserMessage`
recorded), and asserts on the calls a fake Slack client receives. Protocol, rendering,
state transitions, routing and both state machines are real code. The only substituted I/O
is Valkey, behind an injected store interface, plus one integration test against a real
Valkey.

**What a good test asserts.** Observable behaviour at that boundary, never internals: which
Slack calls happen, in what order, with what blocks; which frames reach the plugin; what
`sendUserMessage` receives; which edits replace which message. A test must survive a
rewritten renderer or a different store as long as the DM behaviour is unchanged.

**Prior art.** Two patterns already in use in the owner's repositories: the fake-bus plus
fake-host harness that drives a real extension (pi-switch's extension tests), and the real
event bus driven by an emitted answer payload (the question plugin's external-answer tests).
This suite is the composition of the two: real bus, real relay, fake Slack.

**Coverage map.** Each ticket owns the tests for the behaviour it delivers; the resilience
ticket owns the crash/restart/replay cases, which are the ones a happy-path suite misses.

## Out of Scope

- Starting, resuming, aborting or steering a session from Slack beyond answering a question
  that was asked and replying to a finished run.
- Remote shell, file upload/download, tool approval.
- Mirroring the conversation, streaming tokens, typing indicators.
- Multi-user or workspace-wide use; per-channel routing; other sinks (Telegram/ntfy) in v1.
- Answering from RPC hosts.
- Images or attachments in options; the question schema has no image field.

## Further Notes

- The two hard external constraints are Slack's 75-character `option.description` cap and its
  per-view block budget; both push content into the message and keep the modal narrow. Verify
  both against the live API while implementing ticket 04.
- Previews are markdown, and Slack renders code blocks faithfully but not tables. Ticket 04
  should decide the truncation budget by measuring a real preview from this repository.
- The plugin's answer path is the only place where a Slack action reaches the agent, and it
  travels as upstream's answer payload. Any future "action" must be a new, explicit frame —
  never a wider interpretation of text.
- The open questions that do not block the tickets (multi-user, a future upstream `preview`
  field, other sinks) stay open in the ticket comments until they become work.
