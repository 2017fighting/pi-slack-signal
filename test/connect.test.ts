import { afterEach, describe, expect, test } from "bun:test"
import { startHarness, type Harness } from "./harness.ts"

let harness: Harness | undefined

afterEach(async () => {
  await harness?.close()
  harness = undefined
})

describe("a configured tui session", () => {
  test("connects on session_start and appears as a live instance on the relay", async () => {
    harness = await startHarness()
    harness.startSession("tui")

    await harness.waitForConnect()

    const presence = await harness.store.getPresence(harness.signal().instanceId)
    expect(presence).toMatchObject({
      instanceId: harness.signal().instanceId,
      machine: "dev-box",
      sessionId: harness.sessionId,
      cwd: harness.cwd,
    })
  })

  test("sends the spec's hello then session frames, each versioned", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()

    const types = harness.frames.map((f) => f.frame.type)
    expect(types.slice(0, 3)).toEqual(["hello", "hello.ok", "session"])
    for (const { frame } of harness.frames) expect(frame.v).toBe(1)
  })

  test("keeps its presence fresh through the heartbeat", async () => {
    harness = await startHarness({ heartbeatMs: 40 })
    harness.startSession("tui")
    await harness.waitForConnect()

    const first = await harness.store.getPresence(harness.signal().instanceId)
    await Bun.sleep(120)
    harness.startSession("tui")
    await Bun.sleep(60)

    const later = await harness.store.getPresence(harness.signal().instanceId)
    expect(first).toBeDefined()
    expect(later!.heartbeatAt >= first!.heartbeatAt).toBe(true)
  })
})
