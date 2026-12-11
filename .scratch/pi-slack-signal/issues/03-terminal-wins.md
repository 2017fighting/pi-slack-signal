# 03: The terminal wins, and Slack says so

**What to build:** When the questionnaire is answered or cancelled in the terminal after the
DM message exists, the message is edited to reflect it — with the answers — and stops being
actionable.

**Blocked by:** 02.

**Status:** ready-for-agent

- [ ] An answer given in the terminal edits the message to `Answered in the terminal` with each
      question and the answer it received, taken from the tool result.
- [ ] `Esc` in the terminal edits the message to `Cancelled in the terminal`.
- [ ] The edit waits for the tool result rather than firing on the blocked event alone, so the
      answers are always present when they exist; a missing result degrades to a status-only
      edit within a bounded wait.
- [ ] The `Answer` button is removed in every terminal state, so a stale click cannot occur.
- [ ] A click on a message that reached a terminal state answers with an ephemeral
      `already answered` and sends nothing to pi.
- [ ] A message posted while the terminal answer lands is still edited correctly (no orphan
      `pending` card).
- [ ] Harness tests cover: answered-in-terminal, cancelled-in-terminal, missing result,
      stale click, post/answer race.
