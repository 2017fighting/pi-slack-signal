# 07: Operations surface

**What to build:** The commands, health endpoint, logs and docs an operator needs to run and
debug the bridge without reading the source.

**Blocked by:** 01.

**Status:** ready-for-agent

- [ ] `/signal:off` stops mirroring for the current session only; `/signal:on` restores it; a
      new session starts from the configured default.
- [ ] `/signal:status` reports: configured or not, relay URL with the token redacted, machine
      name, instance and session ids, connected/stale, and the last frame acknowledged.
- [ ] `/healthz` responds with liveness, version and a Valkey ping.
- [ ] Structured logs cover each transition: connect, session, post, answer in/out, verdict,
      edit, reply, expire, retry, dedupe hit. Tokens never appear in a log line.
- [ ] A rotated `PISIG_TOKEN` causes the relay to close the socket with `revoked`, the plugin to
      stop mirroring, and `/signal:status` to name the reason.
- [ ] Docs: a Slack-app page (manifest, scopes, event subscription, token rotation) and a
      runbook for "no message arrived" that walks socket → session → post → Slack API.
