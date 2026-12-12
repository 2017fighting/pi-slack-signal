# The Slack app

The relay owns the only Slack credentials in the system. The pi side never holds one, and
nothing on the pi machine accepts a connection: Slack talks to the relay over Socket Mode,
which dials out, so the cluster needs no inbound route from Slack.

This page is the app the relay expects and the rotation procedure for its token. The relay's
own environment and frames are in [relay.md](relay.md); what to do when a message does not
arrive is in [runbook.md](runbook.md).

## Create the app

1. <https://api.slack.com/apps> → **Create New App** → **From an app manifest**.
2. Pick the workspace, paste the manifest below, and create.
3. **Basic Information → App-Level Tokens** → generate one with the `connections:write`
   scope. It starts with `xapp-`; this is `SLACK_APP_TOKEN`.
4. **Install App** → install to the workspace, then copy the **Bot User OAuth Token**
   (`xoxb-…`) as `SLACK_BOT_TOKEN`.
5. **Basic Information → App Credentials** shows `Signing Secret`. Socket Mode does not use
   it, so do not put it in the relay's environment.

## Manifest

Replace `SLACK_USER_ID` with the one Slack member id that may answer. That id is the
whole inbound authorization model: every other sender is ignored before any Slack call.

It is the HUMAN's member id — your own profile → ⋯ → Copy member ID, with the workspace
switcher showing the workspace the app is installed to. It is NOT the app's bot user: `auth.test`
on the bot token answers with a `user_id`, and that id is the bot's, which Slack refuses to
DM (`cannot_dm_bot`). The relay exits on that at startup rather than running green and
skipping every notice. The one-call check before writing it anywhere:

```sh
curl -s -X POST -H "Authorization: Bearer $SLACK_BOT_TOKEN" -H 'Content-Type: application/json' \
  https://slack.com/api/conversations.open -d '{"users":"<the id>"}'
```

`ok` and a `D…` channel: right. `cannot_dm_bot`: you copied the bot. `user_not_found`: the id is
from another workspace.

```yaml
display_information:
  name: Pi Slack Signal
  description: Decisions and notices from a local pi session, into one DM.
  background_color: "#1f2d3d"
features:
  bot_user:
    display_name: pi
    always_online: true
  app_home:
    home_tab_enabled: false
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
oauth_config:
  scopes:
    bot:
      - chat:write # post and edit the DM, and post an ephemeral refusal
      - im:write # conversations.open, to find the DM channel
      - im:history # read the thread reply that continues a run
      - im:read # Socket Mode delivers the DM message event
settings:
  event_subscriptions:
    bot_events:
      - message.im
  interactivity:
    is_enabled: true
  socket_mode_enabled: true
  org_deploy_enabled: false
  token_rotation_enabled: false
```

## Scopes, and why each one

| Scope | Used for |
| --- | --- |
| `chat:write` | `chat.postMessage` (a question, a notice), `chat.update` (every edit), `chat.postEphemeral` (a stale click, a refused reply) |
| `im:write` | `conversations.open`, because no DM channel id exists in configuration |
| `im:history` | the `message.im` event that carries a thread reply |
| `im:read` | reading the DM the reply belongs to |

No `channels:*`, no `files:*`, no `commands`, no `chat:write.customize`. The app has no slash
command: `/signal:on`, `/signal:off` and `/signal:status` are **pi's own** commands, typed in
the terminal that runs pi, and Slack has no way to reach them.

## Event subscription

One event, `message.im`, delivered over Socket Mode. The relay handles it as a **thread
reply** only: a loose DM is ignored, and a reply under a question's message is refused with
an ephemeral note because the modal is the only answer path. The event's `event_id` is
claimed in Valkey before anything else, so a redelivery costs one log line.

Socket Mode needs the app-level token; without `socket_mode_enabled` and that token the relay
starts, logs `relay.listening`, and then never sees a Slack event at all.

## Token rotation

Two tokens, rotated separately.

**The relay token (`PISIG_TOKEN`).** This one is not Slack's; it is the shared secret between
each pi plugin and the relay. Rotating it is a deliberate, two-step operation, because an old
plugin that is still running must learn that its credential is gone:

1. Add the **old** token to the relay's `PISIG_REVOKED_TOKENS` (comma-separated) and set the
   **new** one as `PISIG_TOKEN` in the same deploy.
2. Restart the relay. A plugin still presenting the old token receives a `revoked` frame with
   `reason: "token_rotated"` and closes with `4401`. It stops mirroring, does not reconnect,
   and its `/signal:status` says `revoked (token_rotated)`.
3. Give each machine the new `PISIG_TOKEN` (environment, or the [config file](configuration.md))
   and start a new pi session. A new session picks up the new token.
4. Once no plugin presents the old token, remove it from `PISIG_REVOKED_TOKENS`.

A token the relay never accepted is not revoked; it is rejected with `4401` and logged as
`auth.rejected`. The plugin stops retrying either way, and `/signal:status` then says
`unauthorized`.

**The Slack bot and app tokens.** Revoke in the Slack app's **Install App** page (bot token:
reinstall) or **App-Level Tokens** (app token: revoke and generate a new one), set the new
values in the relay's environment, and restart the relay. Slack credentials exist only there,
so no pi machine needs a change. Nothing in the relay or the plugin logs either token: both
processes register them with the logger as secrets.

## Validation

The app is correct when a configured pi session's `/signal:status` says `connected`, and:

- a settled run posts one DM;
- a question left unanswered past the delay posts one message with an **Answer** button;
- in the modal, selecting an option on a single-select question shows that option's preview
  under the question, and selecting another replaces it;
- the modal opens, submits, and the terminal dialog closes with the same answer;
- a reply in a notice's thread injects one user message and edits the notice to `Continued`.

If any of those is missing, the runbook's [no message arrived](runbook.md#no-message-arrived)
walk is the next step, and it says which stage to look at.
