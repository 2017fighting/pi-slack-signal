import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { SLACK_SECTION_LIMIT } from "../packages/relay/src/slack.ts"
import { FRAME_VERSION } from "../packages/protocol/src/index.ts"
import { startHarness, TEST_TOKEN, waitUntil, type AskPromptQuestion, type Harness } from "./harness.ts"

let harness: Harness | undefined

afterEach(async () => {
  await harness?.close()
  harness = undefined
})

/** A real preview from this repository, so the budget is measured and not guessed. */
const REAL_PREVIEW = readFileSync(join(import.meta.dir, "..", "docs", "relay.md"), "utf8").match(/```[\s\S]*?```/)![0]

const longDescription =
  "A single paragraph explaining the whole trade-off in the depth the author wrote it: the pool sizing, " +
  "the failure mode under a slow query, the observability it gives you and the migration cost it adds. " +
  "It is deliberately longer than the modal's seventy-five character cap, because the message is the " +
  "readable artifact and the modal is the input."

const fourQuestions: AskPromptQuestion[] = [
  {
    question: "Which database driver should we use?",
    header: "Driver",
    multiSelect: false,
    options: [
      { label: "Postgres.js", description: longDescription, hasPreview: false },
      { label: "node-postgres", description: "Battle-tested driver with wide ecosystem tooling.", hasPreview: false },
    ],
  },
  {
    question: "Which features do you want enabled?",
    header: "Features",
    multiSelect: true,
    options: [
      { label: "Prepared statements", description: "Cache the plans per connection.", hasPreview: false },
      { label: "Pipelining", description: "Batch round trips on one socket.", hasPreview: false },
      { label: "Row mode arrays", description: "Return arrays instead of objects.", hasPreview: false },
    ],
  },
  {
    question: "How should the operator run the relay?",
    header: "Runtime",
    multiSelect: false,
    options: [
      { label: "Container image", description: "One image, environment only.", hasPreview: true, preview: REAL_PREVIEW },
      { label: "Bun on the host", description: "Run the source directly.", hasPreview: false },
    ],
  },
  {
    question: "Which hosts get the bridge first?",
    header: "Rollout",
    multiSelect: true,
    options: [
      { label: "This laptop", description: "The machine that hosts pi.", hasPreview: false },
      { label: "The homelab", description: "The always-on box.", hasPreview: false },
    ],
  },
]

/** The `mrkdwn` texts of the message's section blocks, in the order Slack renders them. */
function sectionTexts(blocks: unknown[]): string[] {
  const out: string[] = []
  for (const block of blocks) {
    const record = block as { type?: string; text?: { type?: string; text?: string } }
    if (record.type === "section" && typeof record.text?.text === "string") out.push(record.text.text)
  }
  return out
}

function allText(blocks: unknown[]): string {
  const walk = (value: unknown): string[] => {
    if (typeof value === "string") return [value]
    if (Array.isArray(value)) return value.flatMap(walk)
    if (value && typeof value === "object") return Object.values(value).flatMap(walk)
    return []
  }
  return walk(blocks).join("\n")
}

/**
 * The largest questionnaire the tool's own schema allows: four questions, four
 * options each, every option with a preview larger than the per-preview budget.
 */
function maximalQuestionnaire(descriptionLength = 200): AskPromptQuestion[] {
  const questions: AskPromptQuestion[] = []
  for (let q = 0; q < 4; q += 1) {
    questions.push({
      question: `Question ${q}: which shape of layer ${q} should we build?`,
      header: `Q${q}`,
      multiSelect: q % 2 === 1,
      options: [0, 1, 2, 3].map((o) => ({
        label: `Option ${q}.${o}`,
        description: `Option ${q}.${o} description. `.repeat(Math.ceil(descriptionLength / 24)).slice(0, descriptionLength),
        hasPreview: true,
        preview: `// preview ${q}.${o}\n${"const value = 1\n".repeat(400)}`,
      })),
    })
  }
  return questions
}

describe("a full questionnaire in one message", () => {
  test("renders all four questions in authored order, one question per contiguous run of blocks, in one post", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-four-1", questions: fourQuestions })
    await harness.waitForPosts(1)
    await Bun.sleep(60)

    expect(harness.slack.posts).toHaveLength(1)
    const blocks = harness.slack.posts[0]!.blocks
    const texts = sectionTexts(blocks)

    // Every question appears, in the order it was authored.
    const positions = fourQuestions.map((q) => texts.findIndex((text) => text.includes(q.question)))
    expect(positions.every((p) => p >= 0)).toBe(true)
    expect(positions).toEqual([...positions].sort((a, b) => a - b))

    // A question is never cut in half: its blocks are one uninterrupted run, and
    // no other question's content sits between two of them.
    const owner = texts.map((text) => fourQuestions.findIndex((q) => text.includes(q.question)))
    for (let q = 0; q < fourQuestions.length; q += 1) {
      const indexes = owner.flatMap((value, index) => (value === q ? [index] : []))
      expect(indexes.length).toBeGreaterThan(0)
      expect(indexes.at(-1)! - indexes[0]! + 1).toBe(indexes.length)
    }

    // Slack's own limits still hold.
    expect(blocks.length).toBeLessThanOrEqual(50)
    for (const text of texts) expect(text.length).toBeLessThanOrEqual(SLACK_SECTION_LIMIT)
  })

  test("renders every option description in full, past the modal's seventy-five character cap", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-desc-1", questions: fourQuestions })
    await harness.waitForPosts(1)

    expect(allText(harness.slack.posts[0]!.blocks)).toContain(longDescription)
  })

  test("splits a question too long for one section across contiguous blocks without losing text", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const huge = "Each of these sentences is part of one very long option description. ".repeat(60).trim()
    expect(huge.length).toBeGreaterThan(SLACK_SECTION_LIMIT)
    harness.openQuestion({
      toolCallId: "call-split-1",
      questions: [
        {
          question: "Which long description wins?",
          header: "Long",
          multiSelect: false,
          options: [
            { label: "First", description: huge, hasPreview: false },
            { label: "Second", description: "Short one.", hasPreview: false },
          ],
        },
      ],
    })
    await harness.waitForPosts(1)

    const blocks = harness.slack.posts[0]!.blocks
    const texts = sectionTexts(blocks)
    const head = texts.findIndex((text) => text.includes("Which long description wins?"))
    expect(head).toBeGreaterThanOrEqual(0)

    // The question's own run is more than one block, and every one of those
    // blocks belongs to it: nothing else is wedged into the split.
    const run = [texts[head]!]
    for (let index = head + 1; index < texts.length; index += 1) {
      const next = texts[index]!
      if (!next.includes("Each of these sentences") && !next.includes("Short one.")) break
      run.push(next)
    }
    expect(run.length).toBeGreaterThan(1)

    // Nothing was dropped in the split, and no block broke Slack's cap.
    expect(run.join(" ").replace(/\s+/g, " ")).toContain(huge.replace(/\s+/g, " "))
    expect(allText(blocks)).toContain("Short one.")
    for (const text of texts) expect(text.length).toBeLessThanOrEqual(SLACK_SECTION_LIMIT)
  })
})

describe("previews", () => {
  /** The modal as the relay last opened or updated it, with the ids Slack gave it. */
  function currentView(): {
    id: string
    hash: string
    blocks: Array<{
      type?: string
      block_id?: string
      text?: { text?: string }
      element?: {
        type?: string
        initial_option?: { value: string }
        options?: Array<{ value: string }>
      }
    }>
  } {
    const open = harness?.slack.modals.at(-1)
    if (!open) throw new Error("no open modal")
    return open.view as never
  }

  /** The text of a block in the open modal, by its block id. */
  function blockText(view: ReturnType<typeof currentView>, blockId: string): string | undefined {
    return view.blocks.find((b) => b.block_id === blockId)?.text?.text
  }

  /** Start a harness with the four-question questionnaire posted, or return the one already running. */
  /** Start a harness and post the four-question questionnaire; it is what the caller then drives. */
  async function openFour(toolCallId: string): Promise<Harness> {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()
    harness.openQuestion({ toolCallId, questions: fourQuestions })
    await harness.waitForPosts(1)
    return harness
  }

  test("the message carries the questions and descriptions but no preview, and the preview still travels on the wire", async () => {
    const h = await openFour("call-preview-1")

    const text = allText(h.slack.posts[0]!.blocks)
    // Every question and every option is there, in the order it was authored.
    for (const q of fourQuestions) {
      expect(text).toContain(q.question)
      for (const opt of q.options) expect(text).toContain(opt.label)
    }
    expect(sectionTexts(h.slack.posts[0]!.blocks).join("\n").indexOf("How should the operator run the relay?")).toBeGreaterThan(
      sectionTexts(h.slack.posts[0]!.blocks).join("\n").indexOf("Which features do you want enabled?"),
    )
    // The preview is not: it follows the selection inside the modal instead.
    const body = REAL_PREVIEW.replace(/^```[^\n]*\n/, "").replace(/```$/, "").trim()
    expect(text).not.toContain(body)
    expect(text).not.toContain("preview available in the terminal")

    // The joined preview still travels on the wire inside ask.open, which is
    // where the relay reads it when the modal asks for it.
    const openFrame = h.frames.find((f) => f.frame.type === "ask.open")!.frame as unknown as {
      v: number
      questions: Array<{ options: Array<{ preview?: string; hasPreview: boolean }> }>
    }
    expect(openFrame.v).toBeGreaterThanOrEqual(2)
    expect(openFrame.questions[2]!.options[0]!.preview).toBe(REAL_PREVIEW)
    expect(openFrame.questions[0]!.options[0]!.preview).toBeUndefined()
  })

  test("the modal opens with a hint where a single-select question's preview will appear, and none for multi-select", async () => {
    const h = await openFour("call-controls-preview-1")
    await h.clickAnswer(0)

    const view = currentView()
    // Only the one question that has a preview anywhere gets a preview section.
    const previewIds = view.blocks.filter((b) => b.type === "section").map((b) => b.block_id)
    expect(previewIds).toEqual(["q_2_preview"])
    expect(blockText(view, "q_2_preview")).toContain("Select an option to see its preview")
    // Nothing is selected yet, so no control opens on an option.
    for (const b of view.blocks) expect(b.element?.initial_option).toBeUndefined()
  })

  test("selecting an option replaces the preview with that option's, and switching replaces it again", async () => {
    const h = await openFour("call-preview-2")
    await h.clickAnswer(0)
    const opened = currentView()

    await h.selectOption(2, 0)
    expect(h.slack.modalUpdates).toHaveLength(1)
    const afterFirst = currentView()
    // The same view, in place: the id Slack gave it never changes.
    expect(afterFirst.id).toBe(opened.id)
    // The hash moved on, as Slack's does after every interaction.
    expect(afterFirst.hash).not.toBe(opened.hash)
    const body = REAL_PREVIEW.replace(/^```[^\n]*\n/, "").replace(/```$/, "").trim()
    expect(blockText(afterFirst, "q_2_preview")).toContain(body)
    expect(afterFirst.blocks.find((b) => b.block_id === "q_2_choice")!.element!.initial_option?.value).toBe("0")

    // The other option has no preview, so the section says where it is instead.
    await h.selectOption(2, 1)
    expect(h.slack.modalUpdates).toHaveLength(2)
    expect(blockText(currentView(), "q_2_preview")).toContain("preview available in the terminal")
    expect(currentView().blocks.find((b) => b.block_id === "q_2_choice")!.element!.initial_option?.value).toBe("1")

    // Back again: the preview is rebuilt from the record each time, not diffed.
    await h.selectOption(2, 0)
    expect(h.slack.modalUpdates).toHaveLength(3)
    expect(blockText(currentView(), "q_2_preview")).toContain(body)
  })

  test("a change on a multi-select question updates nothing", async () => {
    const h = await openFour("call-preview-multi-1")
    await h.clickAnswer(0)

    await h.selectOption(1, 0)
    await h.selectOption(3, 1)
    expect(h.slack.modalUpdates).toHaveLength(0)
    expect(h.logLines.filter((line) => line.event === "ask.preview")).toHaveLength(0)
  })

  test("an update built for an earlier selection is refused and the view keeps the newer one", async () => {
    const h = await openFour("call-preview-race-1")
    await h.clickAnswer(0)
    const staleHash = currentView().hash

    await h.selectOption(2, 1)
    expect(blockText(currentView(), "q_2_preview")).toContain("preview available in the terminal")

    // The user switched to option 0 and then quickly back to 1; the update for
    // that first click is handled last, carrying the hash from before both.
    const late = await h.selectOption(2, 0, { hash: staleHash })
    expect(late.acked).toBe(true)
    expect(h.logLines.some((line) => line.event === "slack.failed" && line.action === "updateModal")).toBe(true)
    expect(blockText(currentView(), "q_2_preview")).toContain("preview available in the terminal")
  })

  test("a preview is cut at the measured budget with a visible marker and no section past the cap", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const giant = `// a preview far past any budget\n${"const row = table[0]\n".repeat(800)}`
    harness.openQuestion({
      toolCallId: "call-giant-1",
      questions: [
        {
          question: "Which giant preview?",
          header: "Giant",
          multiSelect: false,
          options: [
            { label: "Huge", description: "Big one.", hasPreview: true, preview: giant },
            { label: "Small", description: "Small one.", hasPreview: false },
          ],
        },
      ],
    })
    await harness.waitForPosts(1)
    await harness.clickAnswer(0)
    await harness.selectOption(0, 0)

    const preview = blockText(currentView(), "q_0_preview")!
    expect(preview).toContain("const row = table[0]")
    expect(preview).toContain("preview truncated")
    expect(preview).not.toContain(giant)
    expect(preview.length).toBeLessThanOrEqual(SLACK_SECTION_LIMIT)
    // A fence never straddles two sections, so it renders as code.
    for (const b of currentView().blocks.filter((b) => b.type === "section")) {
      expect((b.text!.text!.match(/```/g) ?? []).length % 2).toBe(0)
    }
  })

  test("a four-question, sixteen-preview questionnaire posts a short message and previews any option on demand", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-max-1", questions: maximalQuestionnaire() })
    await harness.waitForPosts(1)

    // Every question arrived, and the message is short enough that nothing was cut.
    const blocks = harness.slack.posts[0]!.blocks
    for (const q of maximalQuestionnaire()) expect(allText(blocks)).toContain(q.question)
    expect(sectionTexts(blocks).some((text) => text.includes("message truncated"))).toBe(false)

    await harness.clickAnswer(0)
    // Only the even questions are single-select, so only they have a preview.
    expect(currentView().blocks.filter((b) => b.type === "section").map((b) => b.block_id)).toEqual([
      "q_0_preview",
      "q_2_preview",
    ])
    await harness.selectOption(2, 3)
    expect(blockText(currentView(), "q_2_preview")).toContain("// preview 2.3")

    // Answerable, all sixteen options at once.
    const ack = await harness.submitModal({
      answers: [{ optionIndexes: [0] }, { optionIndexes: [1, 3] }, { optionIndexes: [2] }, { optionIndexes: [0, 1] }],
    })
    expect(ack.acked).toBe(true)
    expect(ack.response).toBeUndefined()
  })

  test("a questionnaire past the message budget is cut once, with a visible marker, and stays answerable", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    // Descriptions have no schema cap, so sixteen of them can overrun Slack's
    // per-message character budget on their own: 16 × 3,000 is past the budget
    // the questions are allowed, where 16 × 2,000 is not.
    harness.openQuestion({ toolCallId: "call-overbudget-1", questions: maximalQuestionnaire(3000) })
    await harness.waitForPosts(1)

    const blocks = harness.slack.posts[0]!.blocks
    const texts = sectionTexts(blocks)
    const marker = texts.filter((text) => text.includes("message truncated"))
    expect(marker).toHaveLength(1)
    expect(blocks.length).toBeLessThanOrEqual(50)
    for (const text of texts) expect(text.length).toBeLessThanOrEqual(SLACK_SECTION_LIMIT)
    expect(texts.reduce((sum, text) => sum + text.length, 0)).toBeLessThanOrEqual(40_000)

    // The marker is the last thing in the message and the button still works.
    expect(texts.at(-1)!.endsWith("_… message truncated_")).toBe(true)
    await harness.clickAnswer(0)
    expect(harness.slack.modals).toHaveLength(1)
  })
})


describe("the questionnaire modal", () => {
  test("uses radios for single-select and checkboxes for multi-select, each with its description and value", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-controls-1", questions: fourQuestions })
    await harness.waitForPosts(1)
    await harness.clickAnswer(0)

    const view = harness.slack.modals[0]!.view as {
      blocks: Array<{
        block_id?: string
        dispatch_action?: boolean
        element?: { type?: string; options?: Array<{ value: string; text: { text: string }; description?: { text: string } }> }
      }>
    }

    const controls = view.blocks.filter((b) => b.element?.type === "radio_buttons" || b.element?.type === "checkboxes")
    expect(controls).toHaveLength(4)
    expect(controls.map((b) => b.element!.type)).toEqual([
      "radio_buttons",
      "checkboxes",
      "radio_buttons",
      "checkboxes",
    ])

    // A single-select question's control must ask for its changes to be
    // dispatched: inside an `input` block that is opt-in, and without it the
    // radio reports nothing until Submit, so the preview could never follow it.
    // A multi-select question has no preview, so it stays quiet on purpose.
    expect(controls.map((b) => b.dispatch_action)).toEqual([true, undefined, true, undefined])

    // Each option carries its short description and its own index as its value.
    for (const [index, block] of controls.entries()) {
      const options = block.element!.options!
      expect(options.map((o) => o.value)).toEqual(fourQuestions[index]!.options.map((_, i) => String(i)))
      expect(options.map((o) => o.text.text)).toEqual(fourQuestions[index]!.options.map((o) => o.label))
      const shortDescription = options[0]!.description!.text
      expect(shortDescription.length).toBeLessThanOrEqual(75)
      expect(fourQuestions[index]!.options[0]!.description.startsWith(shortDescription.slice(0, -1))).toBe(true)
    }

    // Every question has its own "or answer in your own words" field.
    const textFields = view.blocks.filter((b) => b.element?.type === "plain_text_input")
    expect(textFields).toHaveLength(4)
  })

  test("truncates a label and a description past 75 characters with an ellipsis, and keeps values short", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({
      toolCallId: "call-limits-1",
      questions: [
        {
          question: "Which over-long option label?",
          header: "Limits",
          multiSelect: false,
          options: [
            { label: "L".repeat(120), description: "D".repeat(200), hasPreview: false },
            { label: "Short", description: "Short description.", hasPreview: false },
          ],
        },
      ],
    })
    await harness.waitForPosts(1)
    await harness.clickAnswer(0)

    const view = harness.slack.modals[0]!.view as {
      blocks: Array<{ element?: { options?: Array<{ value: string; text: { text: string }; description?: { text: string } }> } }>
    }
    const option = view.blocks.find((b) => b.element?.options)!.element!.options![0]!
    expect(option.text.text.length).toBeLessThanOrEqual(75)
    expect(option.text.text.endsWith("…")).toBe(true)
    expect(option.description!.text.length).toBeLessThanOrEqual(75)
    expect(option.description!.text.endsWith("…")).toBe(true)
    expect(option.value.length).toBeLessThanOrEqual(150)
    // The message itself still carries the full description.
    expect(allText(harness.slack.posts[0]!.blocks)).toContain("D".repeat(200))
  })
})

describe("answering every question at once", () => {
  test("refuses the submit per block while a question has neither a choice nor text, and settles nothing", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-partial-1", questions: fourQuestions })
    await harness.waitForPosts(1)
    await harness.clickAnswer(0)

    const ack = await harness.submitModal({
      answers: [{ optionIndexes: [0] }, { optionIndexes: [] }, { optionIndexes: [0] }, { optionIndexes: [0] }],
    })
    expect(ack.acked).toBe(true)
    expect(ack.response).toMatchObject({ response_action: "errors" })
    const errors = (ack.response as { errors: Record<string, string> }).errors
    // One error, keyed to the unanswered question's own modal block. The block id
    // is whatever the modal gave it; the test reads it back rather than assuming it.
    const view = harness.slack.modals[0]!.view as {
      blocks: Array<{ block_id?: string; element?: { type?: string } }>
    }
    const controls = view.blocks.filter(
      (b) => b.element?.type === "radio_buttons" || b.element?.type === "checkboxes",
    )
    expect(Object.keys(errors)).toEqual([controls[1]!.block_id!])
    expect(Object.values(errors)[0]!.length).toBeGreaterThan(0)

    await Bun.sleep(60)
    expect(harness.emittedAnswers).toHaveLength(0)
    expect(harness.slack.updates).toHaveLength(0)
    expect(harness.frames.some((f) => f.frame.type === "ask.answer")).toBe(false)
  })

  test("emits one answer entry per question, multi-select carrying choices and text together", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    const handle = harness.openQuestion({ toolCallId: "call-all-1", questions: fourQuestions })
    await harness.waitForPosts(1)
    await harness.clickAnswer(0)

    const ack = await harness.submitModal({
      answers: [
        { optionIndexes: [1] },
        { optionIndexes: [0, 2], text: "and a note about it" },
        { optionIndexes: [], text: "Run it however you like" },
        { optionIndexes: [1] },
      ],
    })
    expect(ack.acked).toBe(true)
    expect(ack.response).toBeUndefined()
    await harness.waitForUpdates(1)

    expect(harness.emittedAnswers).toHaveLength(1)
    expect(harness.emittedAnswers[0]!.answers).toEqual([
      { questionIndex: 0, optionIndexes: [1] },
      { questionIndex: 1, optionIndexes: [0, 2], text: "and a note about it" },
      { questionIndex: 2, text: "Run it however you like" },
      { questionIndex: 3, optionIndexes: [1] },
    ])
    expect(handle.externalAnswer).toMatchObject({ toolCallId: "call-all-1" })

    // The DM records every decision, once.
    const edited = harness.updateTexts()[0]!
    expect(edited).toContain("Answered in Slack")
    expect(edited).toContain("node-postgres")
    expect(edited).toContain("and a note about it")
    expect(edited).toContain("Run it however you like")
  })

  test("on a single-select question non-blank text overrides the radio choice", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    harness.openQuestion({ toolCallId: "call-override-1", questions: fourQuestions })
    await harness.waitForPosts(1)
    await harness.clickAnswer(0)

    await harness.submitModal({
      answers: [
        { optionIndexes: [0], text: "Neither, use Bun SQL" },
        { optionIndexes: [0] },
        { optionIndexes: [1] },
        { optionIndexes: [0] },
      ],
    })
    await harness.waitForUpdates(1)

    const answers = harness.emittedAnswers[0]!.answers as Array<Record<string, unknown>>
    expect(answers[0]).toEqual({ questionIndex: 0, text: "Neither, use Bun SQL" })
    expect("optionIndexes" in answers[0]!).toBe(false)
  })
})

describe("the wire", () => {
  test("adds no frame type for the fuller questionnaire", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()
    harness.openQuestion({ toolCallId: "call-wire-q-1", questions: fourQuestions })
    await harness.waitForPosts(1)

    const seen = new Set(harness.frames.map((f) => f.frame.type))
    expect([...seen].sort()).toEqual(
      ["ask.open", "ask.verdict", "hello", "hello.ok", "pong", "session"].filter((type) => seen.has(type)).sort(),
    )
    for (const { frame } of harness.frames) expect(frame.v).toBe(FRAME_VERSION)
  })

  test("still posts a v1 peer's questionnaire, with the preview fields absent", async () => {
    harness = await startHarness({ env: { PISIG_DELAY_SECONDS: "0.02" } })
    harness.startSession("tui")
    await harness.waitForConnect()

    // A plugin built against the first frame version, dialling the same relay.
    const peer = await harness.dialRaw()
    peer.send({
      v: 1,
      type: "hello",
      token: TEST_TOKEN,
      instanceId: "old-instance",
      sessionId: "old-session",
      machine: "old-box",
      cwd: "/old",
    })
    await waitUntil(
      () => harness!.frames.some((f) => f.frame.type === "hello" && (f.frame as { instanceId?: string }).instanceId === "old-instance"),
      "the v1 peer to register",
    )
    peer.send({
      v: 1,
      type: "ask.open",
      instanceId: "old-instance",
      sessionId: "old-session",
      machine: "old-box",
      cwd: "/old",
      toolCallId: "old-call",
      openedAt: 1,
      questions: [
        {
          index: 0,
          question: "Q from an older plugin?",
          header: "Old",
          multiSelect: false,
          options: [{ index: 0, label: "A", description: "d", hasPreview: false }],
        },
      ],
    })

    await harness.waitForPosts(1)
    const text = harness.postTexts()[0]!
    expect(text).toContain("Q from an older plugin?")
    expect(text).toContain("A")
    expect(text).toContain("old-box")

    // The relay kept the socket: no protocol close, so an older plugin is read
    // rather than refused.
    expect(harness.logLines.filter((l) => l.event === "frame.rejected")).toHaveLength(0)
    peer.close()
  })
})
