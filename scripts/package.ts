#!/usr/bin/env bun
/**
 * Release packaging: one self-contained binary per platform (`bun build
 * --compile`, no runtime to install) and, around each, a Claude Desktop `.mcpb`
 * bundle built from the root manifest.json narrowed to that platform.
 *
 *   bun scripts/package.ts                    # every target below
 *   bun scripts/package.ts bun-darwin-arm64   # one target (e.g. a local smoke)
 *
 * Output, all under release/:
 *   grist-mcp-server-<version>-<os>-<arch>[.exe]   the bare binary (Claude Code, any MCP host)
 *   grist-mcp-server-<version>-<os>-<arch>.mcpb    Claude Desktop: Settings → Extensions → install
 *
 * Bun cross-compiles from any host, so one CI job produces all four. The two
 * `--no-compile-autoload-*` flags matter: a compiled executable otherwise reads
 * .env / bunfig.toml from whatever directory the host launches it in.
 */

import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { $ } from 'bun'

const ROOT = join(import.meta.dir, '..')
const STAGE = join(ROOT, 'build', 'mcpb')
const RELEASE = join(ROOT, 'release')

/** Bun compile target → MCPB platform + the suffix release files carry. */
const TARGETS: Record<string, { platform: 'darwin' | 'linux' | 'win32'; suffix: string }> = {
  'bun-darwin-arm64': { platform: 'darwin', suffix: 'darwin-arm64' },
  'bun-darwin-x64': { platform: 'darwin', suffix: 'darwin-x64' },
  'bun-linux-x64': { platform: 'linux', suffix: 'linux-x64' },
  'bun-windows-x64': { platform: 'win32', suffix: 'windows-x64' }
}

interface Manifest {
  name: string
  version: string
  compatibility?: { platforms?: string[] }
  [key: string]: unknown
}

async function packageTarget(target: string, manifest: Manifest): Promise<void> {
  const spec = TARGETS[target]
  if (!spec) throw new Error(`unknown target ${target}; known: ${Object.keys(TARGETS).join(', ')}`)
  const exe = spec.platform === 'win32' ? '.exe' : ''
  const stage = join(STAGE, target)
  const stem = `${manifest.name}-${manifest.version}-${spec.suffix}`

  await rm(stage, { recursive: true, force: true })
  await mkdir(join(stage, 'server'), { recursive: true })
  const binary = join(stage, 'server', `${manifest.name}${exe}`)

  await $`bun build --compile --minify --target=${target} --no-compile-autoload-dotenv --no-compile-autoload-bunfig ${join(ROOT, 'src/bin.ts')} --outfile ${binary}`.quiet()

  // The bundle's manifest is the root one narrowed to this platform; the
  // command/entry_point already name the binary and win32 gets its .exe override.
  await writeFile(
    join(stage, 'manifest.json'),
    `${JSON.stringify({ ...manifest, compatibility: { ...manifest.compatibility, platforms: [spec.platform] } }, null, 2)}\n`
  )
  for (const file of ['icon.png', 'README.md', 'LICENSE', 'NOTICE']) {
    await cp(join(ROOT, file), join(stage, file))
  }

  await mkdir(RELEASE, { recursive: true })
  await cp(binary, join(RELEASE, `${stem}${exe}`))
  await $`bunx mcpb pack ${stage} ${join(RELEASE, `${stem}.mcpb`)}`.quiet()
  console.log(`✓ ${stem}${exe} + ${stem}.mcpb`)
}

const manifest = JSON.parse(await readFile(join(ROOT, 'manifest.json'), 'utf8')) as Manifest
const targets = process.argv.slice(2).length > 0 ? process.argv.slice(2) : Object.keys(TARGETS)
for (const target of targets) await packageTarget(target, manifest)
