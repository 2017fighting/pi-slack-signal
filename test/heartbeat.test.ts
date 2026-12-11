import { afterEach, describe, expect, test } from "bun:test"
import { startHarness, waitUntil, type Harness } from "./harness.ts"

let harness: Harness | undefined

afterEach(async () => {
  await harness?.close()
  harness = undefined
})

describe("presence over the wire", () => {
  test("the relay pings and the plugin's pong keeps the heartbeat fresh", async () => {
    harness = await startHarness({ relayHeartbeatMs: 40 })
    harness.startSession("tui")
    await harness.waitForConnect()
    await Bun.sleep(20)

    const instanceId = harness.signal().instanceId
    const first = await harness.store.getPresence(instanceId)
    await Bun.sleep(160)
    const later = await harness.store.getPresence(instanceId)

    expect(harness.frames.some((f) => f.frame.type === "ping")).toBe(true)
    expect(harness.frames.some((f) => f.frame.type === "pong")).toBe(true)
    expect(later!.heartbeatAt > first!.heartbeatAt).toBe(true)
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

describe("an instance that stops answering", () => {
  test("is removed from the store once it is silent past the window", async () => {
    harness = await startHarness({ relayHeartbeatMs: 40, staleAfterMs: 120 })
    harness.startSession("tui")
    await harness.waitForConnect()
    const instanceId = harness.signal().instanceId
    expect(await harness.store.getPresence(instanceId)).toBeDefined()

    // The plugin stops answering, the way a killed process would.
    harness.signal().stop()
    await Bun.sleep(400)

    expect(await harness.store.getPresence(instanceId)).toBeUndefined()
  })
})
