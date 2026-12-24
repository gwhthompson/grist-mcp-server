#!/usr/bin/env bun

/**
 * Generate manifest.json tools and README.md tools table from the five tool
 * files' exported metadata (there is no registry — src/index.ts wires the same
 * five by hand, so this list and that one are the only two places they appear).
 *
 * This script reads the tool metadata and updates:
 * - package.json: description with tool count
 * - manifest.json: tools array, description with tool count
 * - server.json: description with tool count + runtime note, listing icon
 * - README.md: intro line with tool count, tools table between markers
 *
 * Usage: bun scripts/generate.mjs
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')

/**
 * Load the five tools' metadata straight from the source (bun runs TypeScript),
 * in the order src/index.ts registers them — no build prerequisite.
 */
async function loadTools() {
  const modules = await Promise.all([
    import(join(ROOT, 'src/tools/discovery.ts')),
    import(join(ROOT, 'src/tools/documents.ts')),
    import(join(ROOT, 'src/tools/get-schema.ts')),
    import(join(ROOT, 'src/tools/query.ts')),
    import(join(ROOT, 'src/tools/apply-spec.ts'))
  ])
  const [discovery, documents, getSchema, query, applySpec] = modules
  return [
    discovery.GET_WORKSPACES_TOOL,
    documents.CREATE_DOCUMENT_TOOL,
    getSchema.GET_SCHEMA_TOOL,
    query.QUERY_TOOL,
    applySpec.APPLY_SPEC_TOOL
  ]
}

/**
 * Update package.json description with tool count.
 */
function updatePackageDescription(tools) {
  const pkgPath = join(ROOT, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'))

  pkg.description = `${tools.length} tools for managing Grist documents with AI`

  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
  console.log(`✓ Updated package.json description`)
}

/**
 * Update manifest.json with tools and description from the tool metadata.
 */
function updateManifest(tools) {
  const manifestPath = join(ROOT, 'manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'))

  manifest.description = `${tools.length} tools for managing Grist documents with AI`

  manifest.tools = tools.map((tool) => ({
    name: tool.name,
    description: tool.purpose
  }))

  manifest.tools_generated = true

  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  console.log(`✓ Updated manifest.json with ${tools.length} tools`)
}

/**
 * Update README.md intro line and tools table.
 */
function updateReadme(tools) {
  const readmePath = join(ROOT, 'README.md')
  let readme = readFileSync(readmePath, 'utf-8')

  // Update intro line with tool count (matches the real "MCP server for Grist." line)
  const introPattern = /^MCP server for Grist\b.*$/m
  const newIntro = `MCP server for Grist — ${tools.length} tools for documents, schema, and records.`
  readme = readme.replace(introPattern, newIntro)

  // Update tools table
  const startMarker = '<!-- TOOLS_TABLE_START -->'
  const endMarker = '<!-- TOOLS_TABLE_END -->'

  const startIdx = readme.indexOf(startMarker)
  const endIdx = readme.indexOf(endMarker)

  if (startIdx === -1 || endIdx === -1) {
    console.log('⚠ README.md missing TOOLS_TABLE markers, skipping tools table update')
    writeFileSync(readmePath, readme)
    console.log(`✓ Updated README.md intro line`)
    return
  }

  // Build markdown table
  const header = '| Tool | Purpose |\n|------|---------|'
  const rows = tools.map((tool) => `| \`${tool.name}\` | ${tool.purpose} |`)
  const table = `${startMarker}\n${header}\n${rows.join('\n')}\n${endMarker}`

  const newReadme = readme.slice(0, startIdx) + table + readme.slice(endIdx + endMarker.length)

  writeFileSync(readmePath, newReadme)
  console.log(`✓ Updated README.md intro and tools table with ${tools.length} tools`)
}

/**
 * Update server.json (MCP Registry surface): the description with tool count
 * and the runtime requirement — a registry client that ignores runtimeHint
 * and defaults to npx still needs Bun on PATH, so the listing says so — plus
 * the listing icon. sync-version.mjs owns server.json's version; this owns
 * the rest so nothing can drift from the tools / package.json.
 */
function updateServerJson(tools) {
  const serverJsonPath = join(ROOT, 'server.json')
  if (!existsSync(serverJsonPath)) return
  const serverJson = JSON.parse(readFileSync(serverJsonPath, 'utf-8'))
  const description = `${tools.length} tools for managing Grist documents with AI. Runs on Bun >= 1.3 (bunx); .mcpb needs no runtime.`
  // The 2025-12-11 registry schema caps description at 100 characters.
  if (description.length > 100) {
    throw new Error(`server.json description is ${description.length} chars; the registry allows 100`)
  }
  serverJson.description = description
  // Registry icons must be absolute https URLs. Pin to this version's tag: the
  // registry publish job runs only after the tag is pushed, the tagged commit
  // carries icon.png (512x512 RGBA), and a tag URL never goes stale.
  const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'))
  serverJson.icons = [
    {
      src: `https://raw.githubusercontent.com/gwhthompson/grist-mcp-server/v${version}/icon.png`,
      mimeType: 'image/png',
      sizes: ['512x512']
    }
  ]
  writeFileSync(serverJsonPath, JSON.stringify(serverJson, null, 2) + '\n')
  console.log(`✓ Updated server.json description and icons`)
}

async function main() {
  try {
    console.log('Generating from the tool metadata...\n')

    const tools = await loadTools()
    console.log(`Loaded ${tools.length} tools from the tool files\n`)

    updatePackageDescription(tools)
    updateManifest(tools)
    updateServerJson(tools)
    updateReadme(tools)

    console.log('\n✓ Generation complete')
  } catch (error) {
    console.error('Generation failed:', error.message)
    process.exit(1)
  }
}

main()
