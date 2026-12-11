import { afterEach, describe, expect, test } from "bun:test"
import { startHarness, type Harness } from "./harness.ts"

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
