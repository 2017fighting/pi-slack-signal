import { afterEach, describe, expect, test } from "bun:test"
import { startHarness, waitUntil, type AskPromptQuestion, type Harness } from "./harness.ts"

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

describe("presence over the wire", () => {
  test("the relay pings, the plugin's pong keeps the instance live and answerable past the stale window", async () => {
    harness = await startHarness({
      env: { PISIG_DELAY_SECONDS: "0.02" },
      relayHeartbeatMs: 40,
      sweepMs: 25,
      staleAfterMs: 120,
    })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-heartbeat-1", questions: singleQuestion })
    await harness.waitForPosts(1)

    // Several stale windows pass while the plugin keeps answering pings.
    await Bun.sleep(400)

    expect(harness.frames.some((f) => f.frame.type === "ping")).toBe(true)
    expect(harness.frames.some((f) => f.frame.type === "pong")).toBe(true)
    // A pong is a presence touch: nothing was swept and the question is still answerable.
    expect((await harness.health()).body.instances).toBe(1)
    expect(harness.logLines.some((line) => line.event === "presence.stale")).toBe(false)

    await harness.clickAnswer(0)
    expect(harness.slack.modals).toHaveLength(1)
    await harness.submitModal({ optionIndex: 0 })
    await harness.waitForUpdates(1)
    expect(harness.updateTexts()[0]).toContain("Answered in Slack")
  })

  test("a session start twice keeps one instance id, so the relay sees a reattach", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()
    const first = harness.signal().instanceId

    harness.startSession("tui")
    await Bun.sleep(50)

    expect(harness.signal().instanceId).toBe(first)
    expect(harness.frames.filter((f) => f.frame.type === "hello")).toHaveLength(1)
  })

  test("one session_start opens exactly one socket", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    harness.startSession("tui")
    await harness.waitForConnect()
    await Bun.sleep(50)

    expect(harness.frames.filter((f) => f.frame.type === "hello")).toHaveLength(1)
  })
})

describe("a dropped connection", () => {
  test("reattaches with the same instance id, so the relay sees one instance and not two", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()
    const instanceId = harness.signal().instanceId

    harness.dropConnections()
    await waitUntil(
      () => harness!.frames.filter((f) => f.frame.type === "hello").length === 2,
      "the plugin to dial again",
    )
    await harness.waitForConnect()

    const hellos = harness.frames.filter((f) => f.frame.type === "hello")
    expect(hellos).toHaveLength(2)
    expect((hellos[0]!.frame as unknown as { instanceId: string }).instanceId).toBe(instanceId)
    expect((hellos[1]!.frame as unknown as { instanceId: string }).instanceId).toBe(instanceId)
  })

  test("still posts a notice after reattaching", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.dropConnections()
    await waitUntil(
      () => harness!.frames.filter((f) => f.frame.type === "hello").length === 2,
      "the plugin to dial again",
    )
    await harness.waitForConnect()

    await harness.settle({ text: "after the drop" })
    await harness.waitForPosts(1)
    expect(harness.postTexts()[0]).toContain("after the drop")
  })
})
