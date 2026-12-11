# 05: Replying continues the run

**What to build:** A thread reply under a settled notice becomes a user message to the same
pi session, exactly once.

**Blocked by:** 01.

**Status:** ready-for-agent

- [ ] A reply in the settled message's thread reaches the plugin as a reply frame and becomes a
      user message via `sendUserMessage`, so the run starts as if typed.
- [ ] An accepted reply edits the message to `Continued`, showing the reply's first line, and
      keeps the thread readable.
- [ ] A second reply to the same notice is refused with an ephemeral note and injects nothing.
- [ ] A reply arriving while the instance is running (a new run already started) is refused
      with an ephemeral `pi is running — this notice has expired`, and injects nothing.
- [ ] A reply to a notice whose session has ended is refused with the same shape.
- [ ] A reply from any Slack user other than the allowlisted id is ignored silently.
- [ ] A thread reply under a question message (not a settled notice) is refused with an
      ephemeral note; answers only travel through the modal.
- [ ] The plugin acks or nacks the reply; the relay decides the message state from the verdict,
      never optimistically.
- [ ] Harness tests cover: accepted reply, second reply, busy refusal, gone refusal,
      non-allowlisted user, reply to a question message.
