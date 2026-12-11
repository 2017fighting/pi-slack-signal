import { afterEach, describe, expect, test } from "bun:test"
import { startHarness, waitUntil, type Harness } from "./harness.ts"
import { FRAME_VERSION } from "../packages/protocol/src/index.ts"

let harness: Harness | undefined

afterEach(async () => {
  await harness?.close()
  harness = undefined
})

describe("a configured tui session", () => {
  test("registers itself with the relay, which counts it live until the session ends", async () => {
    harness = await startHarness()
    harness.startSession("tui")

    await harness.waitForConnect()

    // The hello frame is the registration: it names this instance, its machine,
    // its session and its cwd, which is everything the relay records about it.
    const hello = harness.frames.find((f) => f.frame.type === "hello")!.frame as unknown as Record<string, unknown>
    expect(hello).toMatchObject({
      instanceId: harness.signal().instanceId,
      machine: "dev-box",
      sessionId: harness.sessionId,
      cwd: harness.cwd,
    })

    // What an operator's probe sees: one live instance answering this relay.
    expect((await harness.health()).body.instances).toBe(1)

    harness.endSession()
    await waitUntil(() => harness!.frames.some((f) => f.frame.type === "session.end"), "the session.end frame")
    await harness.waitForInstances(0)
  })

  test("sends the spec's hello then session frames, each versioned", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()

    const types = harness.frames.map((f) => f.frame.type)
    expect(types.slice(0, 3)).toEqual(["hello", "hello.ok", "session"])
    for (const { frame } of harness.frames) expect(frame.v).toBe(FRAME_VERSION)
  })
})
