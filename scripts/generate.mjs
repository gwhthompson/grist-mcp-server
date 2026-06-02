#!/usr/bin/env node

/**
 * Generate manifest.json tools and README.md tools table from ALL_TOOLS.
 *
 * This script reads the compiled tool definitions and updates:
 * - package.json: description with tool count
 * - manifest.json: tools array, description with tool count
 * - README.md: intro line with tool count, tools table between markers
 *
 * Usage: node scripts/generate.mjs
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')

/**
 * Load ALL_TOOLS from compiled output.
 */
async function loadTools() {
  const { ALL_TOOLS } = await import(join(ROOT, 'dist/registry/tool-definitions.js'))
  return ALL_TOOLS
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
 * Update manifest.json with tools and description from ALL_TOOLS.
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
 * Validate all tools have required documentation.
 * Fails build if any tool is missing overview or examples.
 */
function validateDocumentation(tools) {
  const missing = []

  for (const tool of tools) {
    const issues = []

    if (!tool.docs) {
      issues.push('missing docs')
    } else {
      if (!tool.docs.overview || tool.docs.overview.trim() === '') {
        issues.push('missing overview')
      }
      if (!tool.docs.examples || tool.docs.examples.length === 0) {
        issues.push('missing examples')
      }
      if (!tool.docs.errors || tool.docs.errors.length === 0) {
        issues.push('missing errors')
      }
    }

    if (issues.length > 0) {
      missing.push({ name: tool.name, issues })
    }
  }

  if (missing.length > 0) {
    console.error('\n✗ Documentation validation failed:')
    for (const { name, issues } of missing) {
      console.error(`  ${name}: ${issues.join(', ')}`)
    }
    console.error('\nAll tools must have docs.overview, docs.examples, and docs.errors')
    process.exit(1)
  }

  console.log(`✓ Documentation validated for ${tools.length} tools`)
}

/**
 * Update server.json description with tool count (MCP Registry surface).
 * sync-version.mjs owns server.json's version; this owns its tool count so
 * neither the count nor the version can drift from ALL_TOOLS / package.json.
 */
function updateServerJson(tools) {
  const serverJsonPath = join(ROOT, 'server.json')
  if (!existsSync(serverJsonPath)) return
  const serverJson = JSON.parse(readFileSync(serverJsonPath, 'utf-8'))
  serverJson.description = `${tools.length} tools for managing Grist documents with AI`
  writeFileSync(serverJsonPath, JSON.stringify(serverJson, null, 2) + '\n')
  console.log(`✓ Updated server.json description`)
}

async function main() {
  try {
    console.log('Generating from ALL_TOOLS...\n')

    const tools = await loadTools()
    console.log(`Loaded ${tools.length} tools from tool-definitions.js\n`)

    // Validate documentation first (fails build if missing)
    validateDocumentation(tools)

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
