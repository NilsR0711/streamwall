import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'

import { readJson } from './lockfileResolution.mjs'

// The Electron main process and the preloads are bundled by Forge's Vite
// plugin, which resolves every bare import from wherever npm happened to put
// the package. An import the workspace does not declare only works while some
// other package keeps a matching version hoisted to the root. That broke with
// the Forge 8 migration (#870): `src/main/cliArgs.ts` imports `yargs` without
// declaring it, Forge 7's makers had kept yargs 17 at the root, and Forge 8's
// makers pull in the ESM-only yargs 18 instead. Its parser needs
// `import.meta.url`, which is empty in the CommonJS main bundle, so the app
// died on launch ("createRequire ... Received undefined") while `package`
// and every test stayed green.
const WORKSPACE = 'packages/streamwall'
const SOURCE_DIRS = ['src/main', 'src/preload']

const sourceFiles = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
      ? [path]
      : []
  })

const packageName = (specifier) =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/')

const bareImports = (source) =>
  [
    ...source.matchAll(
      /^\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/gm,
    ),
  ]
    .map((match) => match[1] ?? match[2] ?? match[3])
    .filter(
      (specifier) =>
        !specifier.startsWith('.') &&
        !specifier.startsWith('node:') &&
        !builtinModules.includes(specifier.split('/')[0]),
    )

test('every package the main process and preloads import is declared', () => {
  const manifest = readJson(`${WORKSPACE}/package.json`)
  const declared = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
  ])

  const undeclared = new Map()
  for (const dir of SOURCE_DIRS) {
    for (const file of sourceFiles(
      join(import.meta.dirname, '..', WORKSPACE, dir),
    )) {
      for (const specifier of bareImports(readFileSync(file, 'utf8'))) {
        const name = packageName(specifier)
        if (!declared.has(name)) {
          undeclared.set(name, file.slice(file.indexOf(WORKSPACE)))
        }
      }
    }
  }

  assert.deepEqual(
    Object.fromEntries(undeclared),
    {},
    `${WORKSPACE} imports packages it does not declare; add them to its ` +
      'package.json so the bundle does not depend on what npm hoists',
  )
})
