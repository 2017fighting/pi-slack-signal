# 04: Full questionnaire fidelity

**What to build:** A real `ask_user_question` call — up to four questions, single and multi
select, long descriptions, markdown previews — is answerable from Slack with the same
guarantees the terminal dialog gives.

**Blocked by:** 02.

**Status:** ready-for-agent

- [ ] All questions of one call render in one message, in authored order, split across blocks
      without cutting a question in half.
- [ ] Option descriptions render in full in the message, not truncated to the modal's limit.
- [ ] Previews render as fenced code blocks under their question, joined from the tool call by
      `toolCallId` plus question/option index.
- [ ] A failed preview join renders `preview available in the terminal` for that option and
      never breaks the message.
- [ ] Preview and message budgets are enforced with a visible marker; a four-preview
      questionnaire still produces a valid message.
- [ ] The modal uses radio buttons for single-select and checkboxes for multi-select, each
      option carrying its short description and its own value.
- [ ] Every question has its own "or answer in your own words" field.
- [ ] Submit is refused with a per-block `response_action: errors` while any question has
      neither a choice nor text; nothing settles on a refused submit.
- [ ] On a single-select question, non-blank text overrides the radio choice; on a
      multi-select question, choices and text travel together.
- [ ] Option labels, descriptions and values stay inside Slack's documented limits
      (75 / 75 / 150 characters), truncated with an ellipsis where needed.
- [ ] Harness tests cover: four questions, multi-select with text, custom-answer override,
      refused submit, preview join and join failure, block splitting.
