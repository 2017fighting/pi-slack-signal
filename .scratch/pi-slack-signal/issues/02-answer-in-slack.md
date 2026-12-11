# 02: A question you can answer in Slack

**What to build:** One open `ask_user_question` (a single single-select question) becomes a
DM message after the configured delay, and answering it in the modal returns the answer to
the pi that asked. The message is edited in place to its answered state.

**Blocked by:** 01.

**Status:** ready-for-agent

- [ ] A questionnaire still open after `PISIG_DELAY_SECONDS` (default 30) posts exactly one
      message; waiting longer does not post a second.
- [ ] A questionnaire answered or cancelled in the terminal before the delay posts nothing.
- [ ] The message shows the question text, every option's label and full description, and one
      `Answer` button.
- [ ] `Answer` opens a modal with a radio group for the question and one optional text field
      ("or answer in your own words").
- [ ] Submitting with a radio choice emits `rpiv:ask-user:answer` with `optionIndexes` and no
      `text`; a non-blank text field emits `text` and no `optionIndexes`.
- [ ] A `ok` verdict edits the message to `Answered in Slack` with the chosen label or text and
      removes the button.
- [ ] A refusal (`not_found`, i.e. the questionnaire already closed) edits the message to
      `Already answered`, answers the submit within Slack's ack window, and posts one ephemeral
      note explaining it.
- [ ] The question↔message mapping lives in Valkey, keyed by `toolCallId`; a relay restart
      between post and answer leaves the button working.
- [ ] Harness tests cover: delayed post, cancelled post, both answer shapes, accepted edit,
      refused edit, restart-then-answer.
