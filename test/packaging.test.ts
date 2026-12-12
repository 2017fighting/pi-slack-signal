import { afterEach, describe, expect, test } from "bun:test"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, sep } from "node:path"

/**
 * `pi install git:` clones the repository at its root and asks the package
 * manager to install from the root manifest, so the root is what pi can see.
 * These tests keep the root manifest honest: it must name the extension's
 * runtime dependencies, and a clean install outside this workspace must load
 * the extension from the root alone.
 */

const repoRoot = dirname(import.meta.dir)
const hostPackage = "@earendil-works/pi-coding-agent"
const runtimePackages = ["@pi-slack-signal/core", "@pi-slack-signal/protocol"]

type Manifest = {
  pi?: { extensions?: string[] }
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

const readManifest = (): Manifest => JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf-8"))

let installRoot: string | undefined

afterEach(() => {
  if (installRoot) rmSync(installRoot, { recursive: true, force: true })
  installRoot = undefined
})

/** Copy what a git install checks out, minus local installs and build output. */
function copyForInstall(target: string): void {
  const isGenerated = (source: string) => source.split(sep).includes("node_modules")
  for (const file of ["package.json", "bun.lock", "tsconfig.json"]) {
    cpSync(join(repoRoot, file), join(target, file))
  }
  for (const packageDir of ["packages/core", "packages/protocol", "packages/extension"]) {
    cpSync(join(repoRoot, packageDir), join(target, packageDir), { recursive: true, filter: (source) => !isGenerated(source) })
  }
}

/** Exactly the install pi runs for a git package. */
function installLikePi(target: string): { exitCode: number; output: string } {
  const result = Bun.spawnSync(["bun", "install", "--frozen-lockfile", "--omit=dev", "--omit=peer"], {
    cwd: target,
    env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(target, ".bun-cache") },
    stdout: "pipe",
    stderr: "pipe",
  })
  return {
    exitCode: result.exitCode,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  }
}

describe("the root pi package manifest", () => {
  test("points pi at the extension source", () => {
    expect(readManifest().pi?.extensions).toEqual(["./packages/extension/src/index.ts"])
  })

  test("declares the extension's runtime dependencies", () => {
    const dependencies = readManifest().dependencies ?? {}
    for (const name of runtimePackages) expect(dependencies[name]).toBe("*")
  })

  test("keeps the host-provided package as a peer, never a runtime dependency", () => {
    const manifest = readManifest()
    expect(manifest.peerDependencies?.[hostPackage]).toBe("*")
    expect(manifest.dependencies?.[hostPackage]).toBeUndefined()
  })
})

describe("a clean install outside the workspace root", () => {
  test("resolves and loads the extension from the root manifest alone", async () => {
    installRoot = mkdtempSync(join(tmpdir(), "pi-slack-signal-install-"))
    expect(installRoot.startsWith(repoRoot + sep)).toBe(false)
    copyForInstall(installRoot)

    const install = installLikePi(installRoot)
    expect(install.exitCode).toBe(0)

    // Hidden workspace links can mask a missing root declaration, and pi only
    // reads the root. Removing them proves the root manifest carries the load.
    rmSync(join(installRoot, "packages/extension/node_modules"), { recursive: true, force: true })

    for (const name of runtimePackages) {
      expect(existsSync(join(installRoot, "node_modules", ...name.split("/")))).toBe(true)
    }

    const built = await Bun.build({
      entrypoints: [join(installRoot, "packages/extension/src/index.ts")],
      target: "node",
      format: "esm",
      external: [hostPackage, ...runtimePackages],
      outdir: installRoot,
    })
    expect(built.success).toBe(true)
    const artifact = built.outputs[0]
    expect(artifact).toBeDefined()

    // pi runs on node; bun would resolve this repository's workspaces by itself.
    const loaded = Bun.spawnSync(
      [
        "node",
        "-e",
        `import(${JSON.stringify(artifact!.path)}).then((m) => { if (typeof m.default !== "function") process.exit(2) })`,
      ],
      { cwd: installRoot, stdout: "pipe", stderr: "pipe" },
    )
    expect(loaded.stderr.toString()).toBe("")
    expect(loaded.exitCode).toBe(0)
  })
})
