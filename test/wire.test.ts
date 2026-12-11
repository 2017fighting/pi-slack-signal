import { afterEach, describe, expect, test } from "bun:test"
import { startHarness, TEST_TOKEN, waitUntil, type Harness } from "./harness.ts"
import { decodePluginFrame, decodeRelayFrame, FRAME_VERSION } from "../packages/protocol/src/index.ts"

let harness: Harness | undefined

afterEach(async () => {
  await harness?.close()
  harness = undefined
})

/**
 * The spec's contract table, complete: this ticket added `session.end` and
 * nothing else, so this list is the whole of what may cross the wire.
 */
const PLUGIN_FRAMES = [
  "hello",
  "session",
  "ask.open",
  "ask.verdict",
  "ask.closed",
  "settled",
  "reply.ack",
  "session.end",
  "pong",
]
const RELAY_FRAMES = ["hello.ok", "ask.answer", "reply", "ping", "revoked"]

describe("the wire", () => {
  test("carries only the frames the contract table names", async () => {
    harness = await startHarness({ relayHeartbeatMs: 60, env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()
    await harness.settle({ text: "done" })
    await harness.waitForPosts(1)

    harness.openQuestion({
      toolCallId: "call-wire-1",
      questions: [
        {
          question: "Continue?",
          header: "Go",
          multiSelect: false,
          options: [
            { label: "Yes", description: "Proceed now", hasPreview: false },
            { label: "No", description: "Stop here", hasPreview: false },
          ],
        },
      ],
    })
    await harness.waitForPosts(2)
    await harness.clickAnswer(1)
    await harness.submitModal({ optionIndex: 0 })
    await harness.waitForUpdates(1)

    const terminalHandle = harness.openQuestion({
      toolCallId: "call-wire-2",
      questions: [
        {
          question: "Deploy?",
          header: "Ship",
          multiSelect: false,
          options: [
            { label: "Now", description: "Deploy immediately", hasPreview: false },
            { label: "Later", description: "Hold off", hasPreview: false },
          ],
        },
      ],
    })
    await harness.waitForPosts(3)
    terminalHandle.settleInTerminal({
      cancelled: false,
      answers: [{ questionIndex: 0, kind: "option", answer: "Now" }],
    })
    await harness.waitForUpdates(2)
    await Bun.sleep(100)

    const seen = new Set(harness.frames.map((f) => f.frame.type))
    for (const type of seen) {
      expect([...PLUGIN_FRAMES, ...RELAY_FRAMES]).toContain(type)
    }
    expect(seen.has("hello")).toBe(true)
    expect(seen.has("hello.ok")).toBe(true)
    expect(seen.has("session")).toBe(true)
    expect(seen.has("settled")).toBe(true)
    expect(seen.has("ask.open")).toBe(true)
    expect(seen.has("ask.answer")).toBe(true)
    expect(seen.has("ask.verdict")).toBe(true)
    expect(seen.has("ask.closed")).toBe(true)

    // The ticket's one new frame, sent last and versioned like the rest.
    harness.endSession()
    await waitUntil(() => harness!.frames.some((f) => f.frame.type === "session.end"), "the session.end frame")
    const end = harness.frames.find((f) => f.frame.type === "session.end")!.frame
    expect(end).toMatchObject({ v: FRAME_VERSION, type: "session.end" })
    expect(harness.frames.filter((f) => f.frame.type === "session.end")).toHaveLength(1)
    for (const { frame } of harness.frames) expect(frame.v).toBe(FRAME_VERSION)
  })

  test("versions every frame and sends no unversioned frame", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()
    await harness.settle({ text: "done" })
    await harness.waitForPosts(1)

    for (const { frame } of harness.frames) expect(frame.v).toBe(FRAME_VERSION)
  })

  test("the settle frame carries the status and the run's final text", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()
    await harness.settle({ text: "the final words" })
    await harness.waitForPosts(1)

    const settled = harness.frames
      .map((f) => f.frame)
      .filter((f) => f.type === "settled")
      .at(-1) as unknown as Record<string, unknown>
    expect(settled).toMatchObject({
      status: "completed",
      text: "the final words",
      sessionId: harness.sessionId,
      machine: "dev-box",
      cwd: harness.cwd,
    })
  })
})

describe("the token", () => {
  test("reaches the relay in the hello frame and nowhere else on the wire", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()

    const carriesToken = harness.frames.filter((f) => JSON.stringify(f.frame).includes(TEST_TOKEN))
    expect(carriesToken.map((f) => f.frame.type)).toEqual(["hello"])
  })

  test("never reaches a log line, on either side", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()
    await harness.settle({ text: "done" })
    await harness.waitForPosts(1)

    const extensionLines = JSON.stringify(harness.extensionLog())
    const relayLines = JSON.stringify(harness.logLines)
    expect(extensionLines).not.toContain(TEST_TOKEN)
    expect(relayLines).not.toContain(TEST_TOKEN)
    // The transition is still traceable, which is the point of logging it.
    expect(extensionLines).toContain("connect.ok")
    expect(relayLines).toContain("connect")
  })

  test("is refused when it does not match, and the refusal is logged without it", async () => {
    harness = await startHarness({ env: { PISIG_TOKEN: "wrong-token-value" } })
    harness.startSession("tui")
    await Bun.sleep(200)

    expect(harness.slack.posts).toHaveLength(0)
    // A refused credential registers nothing: the probe counts no live instance.
    expect((await harness.health()).body.instances).toBe(0)
    expect(JSON.stringify(harness.logLines)).toContain("auth.rejected")
    expect(JSON.stringify(harness.logLines)).not.toContain("wrong-token-value")
  })
})

describe("logging the transitions", () => {
  test("connect, session and post each write a structured line", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()
    await harness.settle({ text: "done" })
    await harness.waitForPosts(1)

    const extensionEvents = harness.extensionLog().map((line) => line.event)
    const relayEvents = harness.logLines.map((line) => line.event)

    expect(extensionEvents).toContain("connect.start")
    expect(extensionEvents).toContain("connect.ok")
    expect(extensionEvents).toContain("settled")
    expect(relayEvents).toContain("connect")
    expect(relayEvents).toContain("session")
    expect(relayEvents).toContain("post")
  })

  test("every line is one JSON object with a time and a level", async () => {
    harness = await startHarness()
    harness.startSession("tui")
    await harness.waitForConnect()

    for (const line of [...harness.extensionLog(), ...harness.logLines]) {
      expect(typeof line.ts).toBe("string")
      expect(Number.isNaN(Date.parse(line.ts))).toBe(false)
      expect(["debug", "info", "warn", "error"]).toContain(line.level)
      expect(typeof line.event).toBe("string")
    }
  })
})

describe("frame decoders", () => {
  test("decodePluginFrame rejects malformed pong frames and accepts numeric at", () => {
    expect(decodePluginFrame(JSON.stringify({ v: FRAME_VERSION, type: "pong" }))).toBeUndefined()
    for (const badAt of ["1700000000000", null, true, {}, []]) {
      expect(decodePluginFrame(JSON.stringify({ v: FRAME_VERSION, type: "pong", at: badAt }))).toBeUndefined()
    }

    expect(decodePluginFrame(JSON.stringify({ v: FRAME_VERSION, type: "pong", at: 1700000000000 }))).toEqual({
      v: FRAME_VERSION,
      type: "pong",
      at: 1700000000000,
    })
    expect(decodePluginFrame(JSON.stringify({ v: 1, type: "pong", at: 0 }))).toMatchObject({
      v: 1,
      type: "pong",
      at: 0,
    })
  })

  test("decodeRelayFrame rejects malformed hello.ok frames and accepts string serverVersion", () => {
    const valid = {
      v: FRAME_VERSION,
      type: "hello.ok",
      instanceId: "inst-1",
      heartbeatMs: 15_000,
      serverVersion: "0.1.0",
    }

    const { serverVersion: _omitted, ...missingServerVersion } = valid
    expect(decodeRelayFrame(JSON.stringify(missingServerVersion))).toBeUndefined()
    for (const badVersion of [123, null, true, {}, []]) {
      expect(decodeRelayFrame(JSON.stringify({ ...valid, serverVersion: badVersion }))).toBeUndefined()
    }
    expect(decodeRelayFrame(JSON.stringify({ ...valid, instanceId: 123 }))).toBeUndefined()
    expect(decodeRelayFrame(JSON.stringify({ ...valid, heartbeatMs: "15000" }))).toBeUndefined()

    expect(decodeRelayFrame(JSON.stringify(valid))).toEqual({
      v: FRAME_VERSION,
      type: "hello.ok",
      instanceId: "inst-1",
      heartbeatMs: 15_000,
      serverVersion: "0.1.0",
    })
  })
})
