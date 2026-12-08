// Assemble dist/ into a publishable npm package: write a curated package.json
// (library manifest, minimal deps, no GUI stack) and copy the docs. The repo's
// own package.json is an Electron APP manifest and must not be published as-is.
// We publish from dist/, so paths here are relative to dist/.
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dist = join(root, 'dist')
const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

// The only runtime deps the headless code actually imports (verified by grep of
// src/core, src/cli, src/mcp). @modelcontextprotocol/sdk is used by the MCP bin.
const runtimeDeps = ['@electron/asar', 'express', 'micromatch', 'uuid', 'zod', '@modelcontextprotocol/sdk']
const dependencies = {}
for (const name of runtimeDeps) {
  const v = rootPkg.dependencies[name]
  if (!v) throw new Error(`expected dependency ${name} in root package.json`)
  dependencies[name] = v
}

const pkg = {
  name: process.env.SPEKTROS_PKG_NAME || rootPkg.name,
  version: rootPkg.version,
  description: rootPkg.description,
  author: rootPkg.author,
  homepage: rootPkg.homepage,
  license: rootPkg.license || 'MIT',
  repository: { type: 'git', url: 'git+https://github.com/datagoboom/spektros.git' },
  type: 'module',
  main: './index.mjs',
  module: './index.mjs',
  exports: {
    '.': './index.mjs'
  },
  bin: {
    spektros: './cli.mjs',
    'spektros-mcp': './mcp.mjs'
  },
  engines: { node: '>=22' },
  keywords: ['electron', 'security', 'pentest', 'instrumentation', 'cdp', 'mcp', 'agentic'],
  dependencies
}

writeFileSync(join(dist, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')

for (const doc of ['README.md', 'LICENSE', 'LICENSE.md']) {
  const src = join(root, doc)
  if (existsSync(src)) copyFileSync(src, join(dist, doc))
}

console.log(`dist/package.json written: ${pkg.name}@${pkg.version}`)
console.log(`  bin: ${Object.keys(pkg.bin).join(', ')}`)
console.log(`  deps: ${Object.keys(dependencies).join(', ')}`)
