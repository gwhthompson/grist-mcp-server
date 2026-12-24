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
 *   THIRD_PARTY_NOTICES                            licences of what the binary bundles (also in each .mcpb)
 *
 * Bun cross-compiles from any host, so one CI job produces all four. The two
 * `--no-compile-autoload-*` flags matter: a compiled executable otherwise reads
 * .env / bunfig.toml from whatever directory the host launches it in.
 */

import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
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

const PACKAGE_DIR = /node_modules\/((?:@[^/]+\/)?[^/]+)\//
const LICENCE_FILE = /^licen[cs]e/i
const INLINED_REGION = /^\/\/#region \.\.\/\.\.\/node_modules\/\.pnpm\/(.+?)@(\d[^_/]*)/gm

/** The licence of every node_modules package the binary bundles, what their builds inlined, and Bun's. */
async function thirdPartyNotices(): Promise<string> {
  const build = await Bun.build({ entrypoints: [join(ROOT, 'src/bin.ts')], target: 'bun', metafile: true })
  const inputs = Object.keys(build.metafile?.inputs ?? {})
  const packages = [...new Set(inputs.flatMap((path) => PACKAGE_DIR.exec(path)?.[1] ?? []))].sort()
  const licences = await Promise.all(
    packages.map(async (name) => {
      const dir = join(ROOT, 'node_modules', name)
      const { version } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { version: string }
      const file = (await readdir(dir)).find((entry) => LICENCE_FILE.test(entry))
      if (!file) throw new Error(`${name} ships no licence file: add its notice by hand before releasing`)
      return `${name} ${version}\n\n${await readFile(join(dir, file), 'utf8')}`
    })
  )
  const inlined = new Set<string>()
  for (const path of inputs) {
    for (const [, name, version] of (await readFile(path, 'utf8')).matchAll(INLINED_REGION)) {
      inlined.add(`${name}@${version}`)
    }
  }
  if (inlined.size === 0) {
    throw new Error('no inlined package found in the bundled packages: update INLINED_REGION to how their builds mark one')
  }
  const inlinedLicences = await Promise.all(
    [...inlined].sort().map(async (id) => {
      const file = `scripts/licences/${id}.txt`
      const text = await readFile(join(ROOT, file), 'utf8').catch(() => {
        throw new Error(`${file} is missing: a bundled package inlines ${id}; copy the LICENSE from that version's npm tarball there`)
      })
      return `${id}\n\n${text}`
    })
  )
  return [
    'Third-party software bundled in this binary.\n',
    ...licences,
    ...inlinedLicences,
    'The Bun runtime embedded in the binary: https://bun.com/docs/project/license.md\n'
  ].join(`\n${'='.repeat(78)}\n\n`)
}

async function packageTarget(target: string, manifest: Manifest, notices: string): Promise<void> {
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
  await writeFile(join(stage, 'THIRD_PARTY_NOTICES'), notices)

  await cp(binary, join(RELEASE, `${stem}${exe}`))
  await $`bunx mcpb pack ${stage} ${join(RELEASE, `${stem}.mcpb`)}`.quiet()
  console.log(`✓ ${stem}${exe} + ${stem}.mcpb`)
}

const manifest = JSON.parse(await readFile(join(ROOT, 'manifest.json'), 'utf8')) as Manifest
const targets = process.argv.slice(2).length > 0 ? process.argv.slice(2) : Object.keys(TARGETS)
const notices = await thirdPartyNotices()
await mkdir(RELEASE, { recursive: true })
await writeFile(join(RELEASE, 'THIRD_PARTY_NOTICES'), notices)
for (const target of targets) await packageTarget(target, manifest, notices)
