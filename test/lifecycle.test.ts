import { afterEach, describe, expect, test } from "bun:test"
import { FRAME_VERSION } from "../packages/protocol/src/index.ts"
import { findButtons, startHarness, TEST_TOKEN, type AskPromptQuestion, type Harness } from "./harness.ts"

let harness: Harness | undefined

afterEach(async () => {
  await harness?.close()
  harness = undefined
})

const singleQuestion: AskPromptQuestion[] = [
  {
    question: "Which database driver should we use?",
    header: "Driver",
    multiSelect: false,
    options: [
      { label: "Postgres.js", description: "Fast and small.", hasPreview: false },
      { label: "node-postgres", description: "Wide ecosystem.", hasPreview: false },
    ],
  },
]

describe("a session that ends", () => {
  test("edits every pending question of that instance to Session ended and refuses later actions", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-end-1", questions: singleQuestion })
    await harness.waitForPosts(1)
    const post = harness.slack.posts[0]!

    await harness.endSession()
    await harness.waitForUpdates(1)

    // The message is edited in place, and no longer offers the button.
    const update = harness.slack.updates[0]!
    expect(update.channel).toBe(post.channel)
    expect(update.ts).toBe(post.ts)
    expect(findButtons(update.blocks)).toHaveLength(0)
    expect(harness.updateTexts()[0]).toContain("Session ended")
    expect(harness.updateTexts()[0]).toContain("Which database driver should we use?")

    // The record is expired, which is what makes it unanswerable, and the
    // instance is no longer a live presence.
    expect((await harness.store.getQuestion("call-end-1"))?.state).toBe("expired")
    expect(await harness.store.getPresence(harness.signal().instanceId)).toBeUndefined()

    // `session.end` is the only new frame, and it carries the version like every other.
    const endFrames = harness.frames.filter((f) => f.frame.type === "session.end")
    expect(endFrames).toHaveLength(1)
    expect(endFrames[0]!.frame).toMatchObject({
      v: FRAME_VERSION,
      type: "session.end",
      instanceId: harness.signal().instanceId,
    })

    // A click after the session ended opens no modal and says why.
    await harness.clickAnswer(0)
    await harness.waitForEphemerals(1)
    expect(harness.slack.modals).toHaveLength(0)
    expect(harness.slack.ephemerals[0]!.text.toLowerCase()).toContain("session has ended")

    const expire = harness.logLines.find((line) => line.event === "ask.expire")
    expect(expire).toMatchObject({ instanceId: harness.signal().instanceId, toolCallId: "call-end-1", state: "expired" })
    expect(JSON.stringify([...harness.logLines, ...harness.extensionLog()])).not.toContain(TEST_TOKEN)
  })
})
