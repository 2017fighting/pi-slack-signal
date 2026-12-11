# 01: Walking skeleton — finish a run, get a DM

**What to build:** A workspace that installs with `pi install git:github.com/<owner>/pi-slack-signal`,
connects to the relay with environment-variable configuration only, and posts one DM message
when a run settles. The relay opens the DM itself, so there is no channel id to configure.

**Blocked by:** None (can start immediately).

**Status:** ready-for-agent

- [ ] The repository root declares the pi package the way the pi-switch repository does
      (workspace, `pi.extensions` at the extension source, host packages as peers, runtime
      deps as dependencies), so a fresh `pi install git:` needs no build step.
- [ ] With only `PISIG_URL` and `PISIG_TOKEN` set, a `tui` session connects on `session_start`
      and appears as a live instance on the relay.
- [ ] With neither set, the extension does nothing observable and reports why from the status
      command's data source (command itself lands in 07).
- [ ] `agent_settled` posts exactly one message naming machine, cwd, short session id and
      status (`completed` / `aborted`).
- [ ] The message carries the last assistant text of that run, truncated at
      `PISIG_NOTICE_CHARS` with a visible marker; an empty final text still posts the status.
- [ ] A non-`tui` session posts nothing.
- [ ] The DM is opened on first post; no channel id exists anywhere in configuration.
- [ ] Harness test: fake pi host emits a settle, fake Slack records exactly one post with the
      expected blocks and no second call.
