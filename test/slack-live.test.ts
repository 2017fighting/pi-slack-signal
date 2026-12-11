import { describe, expect, test } from "bun:test"
import { createLogger, type LogLine } from "@pi-slack-signal/core"
import { handleSocketModeEvent, type LiveSlackOptions } from "../packages/relay/src/slack-live.ts"
import type { SlackMessageEvent } from "../packages/relay/src/slack.ts"

const TEST_USER = "U0ALLOWLIST"

/**
 * The Socket Mode envelope, driven straight at the handler: everything below
 * this is the boundary Slack actually calls, so a test here says what the relay
 * sees, not how it is wired to the socket.
 */
function boundary() {
  const logLines: LogLine[] = []
  const received: SlackMessageEvent[] = []
  let acks = 0
  const logger = createLogger({ source: "relay", sink: { write: (line) => logLines.push(line) } })
  const options: LiveSlackOptions = {
    botToken: "xoxb-test",
    appToken: "xapp-test",
    logger,
    allowedUserId: TEST_USER,
    onMessage: (event) => {
      received.push(event)
    },
  }

  return {
    logLines,
    received,
    acks: () => acks,
    async deliver(event: Record<string, unknown>, eventId = "Ev00000001"): Promise<void> {
      await handleSocketModeEvent(options, {
        type: "events_api",
        body: { event_id: eventId, event },
        ack: async () => {
          acks += 1
        },
      })
    },
    events: () => logLines.map((line) => line.event),
  }
}

const dm = (overrides: Record<string, unknown> = {}) => ({
  type: "message",
  channel: "D1",
  ts: "1700000000.000100",
  text: "continue please",
  ...overrides,
})

describe("a Slack event that is not a message from a person", () => {
  test("a bot post is ignored without a slack.not_allowed line", async () => {
    const slack = boundary()

    await slack.deliver(dm({ subtype: "bot_message", bot_id: "B1", user: undefined, username: "ci" }))

    expect(slack.received).toHaveLength(0)
    expect(slack.events()).not.toContain("slack.not_allowed")
    expect(slack.logLines).toHaveLength(0)
    expect(slack.acks()).toBe(1)
  })

  test("an edit is ignored without a slack.not_allowed line", async () => {
    const slack = boundary()

    await slack.deliver(
      dm({
        subtype: "message_changed",
        user: "U9STRANGER",
        message: { type: "message", user: "U9STRANGER", text: "edited", ts: "1700000000.000100" },
      }),
    )

    expect(slack.received).toHaveLength(0)
    expect(slack.events()).not.toContain("slack.not_allowed")
    expect(slack.logLines).toHaveLength(0)
  })
})


describe("a DM from a user who is not allowlisted", () => {
  test("reaches the relay, which is what names reply.ignored", async () => {
    const slack = boundary()

    await slack.deliver(dm({ user: "U9STRANGER", ts: "1700000000.000200" }), "Ev00000002")

    expect(slack.received).toEqual([
      {
        channel: "D1",
        ts: "1700000000.000200",
        userId: "U9STRANGER",
        text: "continue please",
        eventId: "Ev00000002",
      },
    ])
  })
})
