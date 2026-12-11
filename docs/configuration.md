# Configuring the pi side

The extension is configured by a URL and a token pair. The environment wins; a JSON file
supplies what the environment does not. Missing either one leaves the bridge silent: an
installed-but-unconfigured package changes nothing about how pi behaves.

## Environment variables

| Variable | Meaning |
| --- | --- |
| `PISIG_URL` | The relay's WebSocket URL, `ws://…` or `wss://…` (`/ext` is appended when absent) |
| `PISIG_TOKEN` | The relay token, sent in the first frame and never in a URL |
| `PISIG_MACHINE` | The name a notice shows; the hostname by default |
| `PISIG_ENABLED` | `false` starts every session with mirroring off; `/signal:on` restores it for one session |
| `PISIG_DELAY_SECONDS` | How long a question stays open in the terminal before it is mirrored, default `30` |
| `PISIG_NOTICE_CHARS` | The cap on a notice's assistant text, default `2500` |
| `PISIG_CONFIG` | The config file's path; see below |
| `PISIG_STATE_FILE` | Where the status record is written, and the default anchor for the config file |

## The config file

A machine where you cannot set environment variables (a shared box, a GUI app launched from
a launcher) can put the same pair in a file:

```json
{
  "url": "wss://relay.example/ext",
  "token": "the-relay-token"
}
```

Its path is `$PISIG_CONFIG` when set. Otherwise it is `pi-slack-signal.json` beside the
status record: `$PI_CODING_AGENT_DIR/pi-slack-signal.json`, which is
`~/.pi/agent/pi-slack-signal.json` unless `PI_CODING_AGENT_DIR` or `PISIG_STATE_FILE` moves
it. `/signal:status` prints the path it read, so you never have to guess which file applies.

Each value is read independently: `PISIG_URL` in the environment with the token only in the
file is a valid, configured bridge, and the environment's URL wins while the file supplies
the rest. The file is read once per session, on top of pi's environment, so a change takes
effect at the next session, not mid-run.

The token in this file is a secret on disk. Prefer `PISIG_TOKEN` in the environment where you
can, and set the file's mode to `0600` where you cannot. It is never logged: both processes
replace every token they know with `[redacted]` in every log field.

## Slash commands

Typed in pi, in the terminal. Slack cannot reach them; they are the operator's side of the
bridge, not the agent's.

| Command | Effect |
| --- | --- |
| `/signal:off` | Stops mirroring for **this session only**. Pending questions of this session are marked `Session ended` in Slack, and a click on one is refused. |
| `/signal:on` | Restores mirroring for this session, including when `PISIG_ENABLED=false` set the default. |
| `/signal:status` | Prints configured or not, the relay URL with the token redacted, machine, instance and session ids, connected or stale, and the last frame the relay acknowledged. |

A new session always starts from the configured default, never from the last session's
switch: `PISIG_ENABLED=false` means every new session starts off until `/signal:on`.
