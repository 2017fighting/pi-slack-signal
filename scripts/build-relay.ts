/**
 * The one build of the relay binary. The image's ENTRYPOINT and the start
 * contract test both run this, so the artifact under test is the artifact the
 * container runs.
 *
 *   bun run scripts/build-relay.ts                                  # host arch, /out/relay
 *   TARGETARCH=arm64 OUT=/out/relay bun run scripts/build-relay.ts  # as buildx calls it
 *
 * Docker passes its platform as `TARGETARCH` (`amd64` or `arm64`). The published
 * image is `linux/amd64`; an `arm64` build works by hand, and Bun cross-compiles
 * it, so no emulator is needed.
 */
const arch = process.env.TARGETARCH?.trim() || (process.arch === "arm64" ? "arm64" : "amd64")
const target = arch === "arm64" ? "bun-linux-arm64" : "bun-linux-x64"
const outfile = process.env.OUT?.trim() || "/out/relay"

const built = Bun.spawnSync(
  [
    process.execPath,
    "build",
    "packages/relay/src/main.ts",
    "--compile",
    "--minify",
    `--target=${target}`,
    `--outfile=${outfile}`,
  ],
  { cwd: `${import.meta.dir}/..`, stdout: "inherit", stderr: "inherit" },
)

if (built.exitCode !== 0) throw new Error(`relay build failed: exit ${built.exitCode}`)
console.log(`built ${outfile} for ${target}`)
