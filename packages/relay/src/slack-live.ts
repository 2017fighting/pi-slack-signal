import { WebClient } from "@slack/web-api"
import { SocketModeClient } from "@slack/socket-mode"
import type { Logger } from "@pi-slack-signal/core"
import {
  parseSlackInteraction,
  type SlackAck,
  type SlackEphemeral,
  type SlackInteraction,
  type SlackMessageEvent,
  type SlackOpenModal,
  type SlackPost,
  type SlackSurface,
  type SlackUpdate,
} from "./slack.ts"

/**
 * A DM `message` event, or `undefined` for the many events that are not one:
 * edits, bot messages, and anything that is not a user's own words.
 */
function readMessageEvent(event: Record<string, unknown>, eventId: string | undefined): SlackMessageEvent | undefined {
  if (event.type !== "message") return undefined
  if (event.subtype !== undefined || event.bot_id !== undefined) return undefined
  if (typeof event.user !== "string" || typeof event.channel !== "string") return undefined
  if (typeof event.ts !== "string" || typeof event.text !== "string") return undefined
  return {
    channel: event.channel,
    ts: event.ts,
    ...(typeof event.thread_ts === "string" ? { threadTs: event.thread_ts } : {}),
    userId: event.user,
    text: event.text,
    ...(eventId ? { eventId } : {}),
  }
}

/**
 * The Slack app, over the two official clients. Bolt is not a dependency: the
 * whole surface is `conversations.open`, `chat.postMessage`, `chat.update`,
 * `views.open`, `chat.postEphemeral` out, and a Socket Mode socket in.
 * Credentials exist only here, in the relay process.
 */
export interface LiveSlackOptions {
  botToken: string
  /** Required for Socket Mode: Slack's own app-level token, `xapp-…`. */
  appToken: string
  logger: Logger
  /**
   * The one Slack user allowed to act. An interaction from anyone else is
   * refused here; a DM is left to the relay, which names it `reply.ignored`.
   */
  allowedUserId: string
  /**
   * An inbound DM message, whoever sent it, with its `eventId` for dedupe.
   * Whether the sender may act is the relay's call, not this client's.
   */
  onMessage?: (event: SlackMessageEvent) => Promise<void> | void
  /** An inbound Socket Mode interactive payload (`block_actions`, `view_submission`, `view_closed`). */
  onInteraction?: (interaction: SlackInteraction, ack: SlackAck) => Promise<void> | void
}

/**
 * One Socket Mode envelope as Slack delivers it: the acknowledgement, the
 * envelope type, and the body a `slack_event` carries.
 */
export interface SocketModeEvent {
  /** Slack's acknowledgement for this envelope; a bot drops it until replied to. */
  ack: () => Promise<void>
  type: string
  body?: unknown
}

export interface LiveSlack extends SlackSurface {
  /** Start Socket Mode. Resolves once Slack has acknowledged the connection. */
  start(): Promise<void>
  close(): Promise<void>
}

/**
 * One Socket Mode envelope, routed. Kept beside `createLiveSlack` and exported
 * so the boundary Slack actually calls can be driven without a socket.
 */
export async function handleSocketModeEvent(
  options: LiveSlackOptions,
  incoming: SocketModeEvent,
): Promise<void> {
  const { ack, type, body } = incoming

  // Interactive payloads are routed without pre-acking so `view_submission`
  // can reply with `response_action: "errors"` when needed.
  if (type === "interactive") {
    const interaction = parseSlackInteraction(body)
    if (!interaction) {
      await ack()
      return
    }
    if (interaction.userId !== options.allowedUserId) {
      await ack()
      options.logger.warn("slack.not_allowed", { user: interaction.userId })
      return
    }
    if (!options.onInteraction) {
      await ack()
      return
    }
    await options.onInteraction(interaction, ack as SlackAck)
    return
  }

  await ack()
  if (type !== "events_api" || !body || typeof body !== "object") return
  const envelope = body as { event_id?: unknown; event?: Record<string, unknown> }
  const eventId = typeof envelope.event_id === "string" ? envelope.event_id : undefined
  const payload = envelope.event
  if (!payload) return
  // Read the envelope before deciding anything: a bot post or an edit is not a
  // message at all, and a stranger's DM is the relay's to refuse by name
  // (`reply.ignored`), not this client's to drop.
  const message = readMessageEvent(payload, eventId)
  if (!message) return
  // The event id travelled with the message: the relay dedupes it against the
  // store, so a restart or a second relay copy cannot handle it twice.
  await options.onMessage?.(message)
}

export function createLiveSlack(options: LiveSlackOptions): LiveSlack {
  const web = new WebClient(options.botToken)
  const socket = new SocketModeClient({ appToken: options.appToken })

  return {
    async openConversation({ userId }) {
      const opened = await web.conversations.open({ users: userId })
      const channelId = opened.channel?.id
      if (!channelId) throw new Error("conversations.open returned no channel id")
      return { channelId }
    },

    async postMessage(input: SlackPost) {
      const posted = await web.chat.postMessage({
        channel: input.channel,
        text: input.text,
        blocks: input.blocks as never[],
      })
      if (!posted.ts) throw new Error("chat.postMessage returned no ts")
      return { channel: input.channel, ts: posted.ts }
    },

    async updateMessage(input: SlackUpdate) {
      const updated = await web.chat.update({
        channel: input.channel,
        ts: input.ts,
        text: input.text,
        blocks: input.blocks as never[],
      })
      return { channel: input.channel, ts: updated.ts ?? input.ts }
    },

    async openModal(input: SlackOpenModal) {
      await web.views.open({
        trigger_id: input.triggerId,
        view: input.view as never,
      })
    },

    async postEphemeral(input: SlackEphemeral) {
      await web.chat.postEphemeral({
        channel: input.channel,
        user: input.user,
        text: input.text,
      })
    },

    async start() {
      // Every Socket Mode envelope passes through `slack_event`.
      socket.on("slack_event", (event) => handleSocketModeEvent(options, event))
      await socket.start()
      options.logger.info("slack.socket_mode", { connected: true })
    },

    async close() {
      await socket.disconnect()
    },
  }
}
