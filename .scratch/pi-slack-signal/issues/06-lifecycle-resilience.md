# 06: Lifecycle and resilience

**What to build:** Sessions end, connections drop, the relay restarts and Slack redelivers —
and the DM never shows a decision that is not real, never loses one that is, and never posts
twice.

**Blocked by:** 02, 03, 05.

**Status:** ready-for-agent

- [ ] `session_shutdown` edits every pending message of that instance to `Session ended` and
      refuses later actions on them.
- [ ] An instance silent past the heartbeat window is treated the same way, with its presence
      record removed.
- [ ] A reconnect within the window re-announces open questionnaires; the existing message is
      reused (same `toolCallId`, same ts), returns to `pending`, and no duplicate is posted.
- [ ] A relay restart rebuilds from Valkey: buttons keep working, and a re-announced
      questionnaire does not create a second message.
- [ ] A Slack event delivered twice (same `event_id`) is handled once.
- [ ] Slack rate limits and transient failures are retried with backoff, logged, and never
      block the plugin or the terminal.
- [ ] Store TTLs are applied (questions and notices seven days sliding, dedupe one hour) and a
      missing key yields a clear ephemeral note rather than an error page.
- [ ] Harness tests cover each transition; one integration test runs the same store operations
      against a real Valkey.
