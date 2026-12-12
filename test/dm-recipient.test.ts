/**
 * The DM recipient is verified at STARTUP, with Slack's own answer, so a wrong
 * `SLACK_USER_ID` is a process that exits rather than one that runs green and
 * delivers nothing (2026-12-12: the field held the bot's own user id — the
 * `user_id` `auth.test` returns — and every notice was `post.skipped` behind a
 * 200 `/healthz`).
 *
 * WHAT THIS PINS, at the boundary the relay actually faces:
 *
 *  * `conversations.open` refused with Slack's two "not a human member here"
 *    codes is FATAL: `slack.dm.refused` is the last line and the process is
 *    asked to exit 1 — Slack's code is the sentence on that line, so a startup
 *    probe reading one log line knows which field to fix;
 *  * any other refusal — a rate limit, a transport error — is NOT fatal: the
 *    line is `slack.dm_unavailable`, nothing exits, and the first message
 *    retries the open, exactly as before this check existed;
 *  * success logs `slack.dm.ready` with the channel id and nothing else;
 *  * the two real codes of 2026-12-12 are in the fatal set by name, and the
 *    ones `retry.ts` treats as transient are not.
 */
import { describe, expect, test } from "bun:test"
import { createLogger, type LogLine } from "@pi-slack-signal/core"
import { classifyDmRefusal, DM_RECIPIENT_ERRORS, verifyDmRecipient } from "../packages/relay/src/main.ts"

const USER = "U0ALLOWLIST"

function sink() {
  const lines: LogLine[] = []
  const logger = createLogger({ source: "relay", sink: { write: (line) => lines.push(line) } })
  return { lines, logger, events: () => lines.map((line) => line.event) }
}

/** A Slack whose `conversations.open` does exactly what the case says. */
function slackOpening(outcome: { channelId: string } | { error: string }) {
  return {
    async openConversation() {
      if ("error" in outcome) throw Object.assign(new Error("An API error occurred"), { code: outcome.error })
      return { channelId: outcome.channelId }
    },
  }
}

/** Records that an exit was requested, without ending the test process. */
function exitSpy() {
  const codes: number[] = []
  const exit = (code: number): never => {
    codes.push(code)
    throw new Error("exit") // verifyDmRecipient never returns after this; the throw makes that visible
  }
  return { codes, exit }
}
 
describe("classifyDmRefusal", () => {
  test("the two codes for a recipient that is not a human member are fatal", () => {
    expect(classifyDmRefusal("cannot_dm_bot")).toEqual({ fatal: true, reason: "cannot_dm_bot" })
    expect(classifyDmRefusal("user_not_found")).toEqual({ fatal: true, reason: "user_not_found" })
  })

  test("everything retry.ts would retry stays non-fatal", () => {
    for (const reason of ["ratelimited", "ETIMEDOUT", "ECONNRESET", "internal_error", "An API error occurred"]) {
      expect(classifyDmRefusal(reason).fatal, reason).toBe(false)
    }
  })

  test("the fatal set is exactly those two — widening it is a deliberate edit here, not an accident elsewhere", () => {
    expect([...DM_RECIPIENT_ERRORS].sort()).toEqual(["cannot_dm_bot", "user_not_found"])
  })
})

describe("verifyDmRecipient", () => {
  test("a DM the bot cannot open is the last line, and it asks the process to exit 1", async () => {
    const { logger, lines, events } = sink()
    const { codes, exit } = exitSpy()
    await expect(
      verifyDmRecipient(slackOpening({ error: "cannot_dm_bot" }), USER, logger, exit),
    ).rejects.toThrow("exit")
    expect(codes).toEqual([1])
    expect(events().at(-1)).toBe("slack.dm.refused")
    expect((lines.at(-1) as { reason?: string }).reason).toBe("cannot_dm_bot")
  })

  test("an id from another workspace is the same fatal shape with Slack's own code", async () => {
    const { logger, events } = sink()
    const { codes, exit } = exitSpy()
    await expect(
      verifyDmRecipient(slackOpening({ error: "user_not_found" }), USER, logger, exit),
    ).rejects.toThrow("exit")
    expect(codes).toEqual([1])
    expect(events().at(-1)).toBe("slack.dm.refused")
  })

  test("a Slack outage is a line, not an exit: the relay stays up and retries on the first message", async () => {
    const { logger, events } = sink()
    const { codes, exit } = exitSpy()
    const outcome = await verifyDmRecipient(slackOpening({ error: "ratelimited" }), USER, logger, exit)
    expect(outcome).toBe("unavailable")
    expect(codes).toEqual([])
    expect(events()).toEqual(["slack.dm_unavailable"])
  })

  test("an open DM logs the channel and nothing else", async () => {
    const { logger, lines } = sink()
    const { codes, exit } = exitSpy()
    const outcome = await verifyDmRecipient(slackOpening({ channelId: "D0CRF7B7B0D" }), USER, logger, exit)
    expect(outcome).toBe("ready")
    expect(codes).toEqual([])
    expect(lines).toHaveLength(1)
    const [ready] = lines
    expect(ready?.event).toBe("slack.dm.ready")
    expect((ready as { channel?: string } | undefined)?.channel).toBe("D0CRF7B7B0D")
  })

  test("the user id it opens is the configured one — the whole point of the check", async () => {
    const opened: string[] = []
    const { logger } = sink()
    const { codes, exit } = exitSpy()
    await verifyDmRecipient(
      {
        async openConversation({ userId }) {
          opened.push(userId)
          return { channelId: "D1" }
        },
      },
      USER,
      logger,
      exit,
    )
    expect(opened).toEqual([USER])
  })
})
