import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { startHarness, type Harness } from "./harness.ts"
import { readConfig, readState, socketUrl, writeState } from "../packages/extension/src/config.ts"

let harness: Harness | undefined

afterEach(async () => {
  await harness?.close()
  harness = undefined
})

describe("an unconfigured extension", () => {
  test("does nothing observable and records why", async () => {
    harness = await startHarness({ env: { PISIG_URL: undefined, PISIG_TOKEN: undefined } })
    harness.startSession("tui")
    await harness.settle({ text: "done" })
    await Bun.sleep(150)

    expect(harness.frames).toHaveLength(0)
    expect(harness.slack.opens).toHaveLength(0)
    expect(harness.slack.posts).toHaveLength(0)
    expect(harness.store.getPresence("anything")).resolves.toBeUndefined()

    const reason = harness
      .extensionLog()
      .find((line) => line.event === "signal.disabled")
    expect(reason?.reason).toContain("PISIG_URL")
    expect(reason?.reason).toContain("PISIG_TOKEN")
  })

  test("names the one variable that is missing", () => {
    expect(readConfig({ PISIG_URL: "ws://relay.example/ext" })).toEqual({
      kind: "unconfigured",
      reason: expect.stringContaining("PISIG_TOKEN"),
    })
    expect(readConfig({ PISIG_TOKEN: "t" })).toEqual({
      kind: "unconfigured",
      reason: expect.stringContaining("PISIG_URL"),
    })
  })

  test("refuses a URL it cannot dial rather than half-connecting", () => {
    expect(readConfig({ PISIG_URL: "http://relay.example", PISIG_TOKEN: "t" }).kind).toBe("unconfigured")
    expect(readConfig({ PISIG_URL: "nonsense", PISIG_TOKEN: "t" }).kind).toBe("unconfigured")
  })

  test("resolves the relay's socket path without touching a configured path", () => {
    expect(socketUrl("ws://relay.example")).toBe("ws://relay.example/ext")
    expect(socketUrl("wss://relay.example/signal")).toBe("wss://relay.example/signal")
  })

  test("PISIG_ENABLED=false silences a configured extension", async () => {
    harness = await startHarness({ env: { PISIG_ENABLED: "false" } })
    harness.startSession("tui")
    await harness.settle({ text: "done" })
    await Bun.sleep(150)

    expect(harness.frames).toHaveLength(0)
    expect(harness.slack.posts).toHaveLength(0)
  })
})

describe("a session that is not a tui", () => {
  for (const mode of ["print", "json", "rpc"]) {
    test(`a ${mode} session connects nothing and posts nothing`, async () => {
      harness = await startHarness()
      harness.startSession(mode)
      await harness.settle({ text: "done" })
      await Bun.sleep(150)

      // No session of this kind can accept an external answer, so there is no
      // instance to mirror and no notice to send.
      expect(harness.frames.filter((f) => f.frame.type !== "relay.listening")).toHaveLength(0)
      expect(harness.slack.posts).toHaveLength(0)
      expect(harness.store.getPresence("anything")).resolves.toBeUndefined()
    })
  }
})

describe("the record a status command reads", () => {
  test("keeps one state object, not a growing log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pisig-state-"))
    const statePath = join(dir, "state.json")
    try {
      harness = await startHarness({ env: { PISIG_STATE_FILE: statePath } })
      harness.startSession("tui")
      await harness.waitForConnect()

      const state = readState({ PISIG_STATE_FILE: statePath })
      expect(state?.configured).toBe(true)
      expect(state?.instanceId).toBe(harness.signal().instanceId)
      expect(state?.sessionId).toBe(harness.sessionId)

      // Writing again replaces the record instead of appending to it.
      writeState({ configured: true, reason: "second", updatedAt: new Date(0).toISOString() }, { PISIG_STATE_FILE: statePath })
      const lines = readFileSync(statePath, "utf8").split("\n").filter((line) => line.trim().length > 0)
      expect(lines).toHaveLength(1)
      expect(readState({ PISIG_STATE_FILE: statePath })?.reason).toBe("second")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the unconfigured reason is readable from that same record", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pisig-state-"))
    const statePath = join(dir, "state.json")
    try {
      harness = await startHarness({ env: { PISIG_STATE_FILE: statePath, PISIG_URL: undefined, PISIG_TOKEN: undefined } })
      const state = readState({ PISIG_STATE_FILE: statePath })
      expect(state?.configured).toBe(false)
      expect(state?.reason).toContain("PISIG_URL")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
