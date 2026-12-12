/**
 * Where PREVIEW_CHARS comes from, re-derivable rather than guessed.
 *
 * A preview is what a model puts in `ask_user_question`'s `options[].preview`:
 * a fenced markdown block, or an excerpt of real code. Both shapes exist in
 * this repository, so both are measured here, over every `.md` and `.ts` file
 * outside `node_modules`, and reported as percentiles.
 *
 *   bun run scripts/measure-preview-budget.ts
 *
 * The budget in `packages/relay/src/slack.ts` is read off this distribution:
 * it sits above the 99th percentile of what this repository actually holds, so
 * a preview is cut only about once in a hundred. One preview shows at a time,
 * so the room it has is one modal section's rather than a whole message's.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { PREVIEW_CHARS } from "../packages/relay/src/slack.ts"

const SKIP = new Set(["node_modules", ".git", "dist"])

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) sources(full, out)
    else if (/\.(md|ts)$/.test(entry) && !full.endsWith("bun.lock")) out.push(full)
  }
  return out
}

/** Preview-shaped content: a fence, a paragraph, or a contiguous run of code. */
function previews(file: string, text: string): number[] {
  const sizes: number[] = []
  if (file.endsWith(".md")) {
    for (const match of text.matchAll(/```[^\n]*\n[\s\S]*?```/g)) sizes.push(match[0].length)
    for (const paragraph of text.split(/\n[ \t]*\n/)) {
      const trimmed = paragraph.trim()
      if (trimmed.length >= 200 && !trimmed.startsWith("```") && !trimmed.startsWith("|")) sizes.push(trimmed.length)
    }
    return sizes
  }
  let run: string[] = []
  const flush = (): void => {
    if (run.length >= 5) sizes.push(run.join("\n").length)
    run = []
  }
  for (const line of text.split("\n")) {
    if (line.trim() === "" || /^\s*(import|export)\s/.test(line) || /^\s*\/\//.test(line)) flush()
    else run.push(line)
  }
  flush()
  return sizes
}

const sizes = sources(".").flatMap((file) => previews(file, readFileSync(file, "utf8"))).sort((a, b) => a - b)
const at = (p: number): number => sizes[Math.min(sizes.length - 1, Math.floor(sizes.length * p))] ?? 0

console.log(`preview-shaped regions: ${sizes.length}`)
console.log(`  median ${at(0.5)}  p90 ${at(0.9)}  p99 ${at(0.99)}  max ${sizes.at(-1)}`)
console.log(`PREVIEW_CHARS = ${PREVIEW_CHARS}`)
const over = sizes.filter((size) => size > PREVIEW_CHARS)
console.log(`previews the budget cuts: ${over.length} of ${sizes.length} (${((over.length / sizes.length) * 100).toFixed(1)}%)`)
