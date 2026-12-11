import { WebClient } from "@slack/web-api"
import { SocketModeClient } from "@slack/socket-mode"
import type { Logger } from "@pi-slack-signal/core"
import type { SlackPost, SlackSurface } from "./slack.ts"

/**
 * The Slack app, over the two official clients. Bolt is not a dependency: the
 * whole surface is `conversations.open` out, `chat.postMessage` out, and a
 * Socket Mode socket in. Credentials exist only here, in the relay process.
 */
export interface LiveSlackOptions {
  botToken: string
  /** Required for Socket Mode: Slack's own app-level token, `xapp-…`. */
  appToken: string
  logger: Logger
  /** The one Slack user allowed to act. Every other sender is ignored. */
  allowedUserId: string
  /** An inbound Socket Mode event, already deduped by `event_id`. */
  onEvent?: (event: Record<string, unknown>) => void
}

export interface LiveSlack extends SlackSurface {
  /** Start Socket Mode. Resolves once Slack has acknowledged the connection. */
  start(): Promise<void>
  close(): Promise<void>
}

export function createLiveSlack(options: LiveSlackOptions): LiveSlack {
  const web = new WebClient(options.botToken)
  const socket = new SocketModeClient({ appToken: options.appToken })
  const seen = new Set<string>()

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

    async start() {
      // Slack redelivers an event it did not see acknowledged, so the dedupe is
      // here, on `event_id`, before anything else reads the payload.
      socket.on("slack_event", async ({ ack, body, event_id, event }) => {
        await ack()
        if (event_id) {
          if (seen.has(event_id)) {
            options.logger.info("slack.dedupe", { eventId: event_id })
            return
          }
          seen.add(event_id)
        }
        const payload = event as Record<string, unknown> | undefined
        if (!payload) return
        const user = typeof payload.user === "string" ? payload.user : undefined
        if (user !== options.allowedUserId) {
          options.logger.warn("slack.not_allowed", { user: user ?? "(none)" })
          return
        }
        options.onEvent?.(payload)
      })
      await socket.start()
      options.logger.info("slack.socket_mode", { connected: true })
    },

    async close() {
      await socket.disconnect()
    },
  }
}
