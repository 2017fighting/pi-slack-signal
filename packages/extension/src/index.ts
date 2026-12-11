import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { createSignal } from "./signal.ts"

/**
 * The package entry `pi.extensions` points at. Loading it must change nothing
 * when the bridge is not configured: `createSignal` decides that from the
 * environment, and does nothing observable when the pair is missing.
 */
export default function piSlackSignal(pi: ExtensionAPI): void {
  createSignal(pi)
}

export { createSignal } from "./signal.ts"
export { readConfig, noticeChars, DEFAULT_NOTICE_CHARS } from "./config.ts"
