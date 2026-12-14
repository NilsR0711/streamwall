import { load } from 'js-yaml'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)))

function readDependabotConfig() {
  return load(readFileSync(join(rootDir, '.github/dependabot.yml'), 'utf8'))
}

function findNpmUpdate(config) {
  const npmUpdate = config.updates.find(
    (update) => update['package-ecosystem'] === 'npm',
  )
  assert.ok(npmUpdate, 'dependabot.yml is missing the npm update block')
  return npmUpdate
}

// A grouped Dependabot PR is all-or-nothing: one uninstallable member blocks
// every other update in the same group. Splitting by update-type keeps a
// blocked major from holding back the low-risk minor/patch batch (#690).
test('the npm groups are split into minor-patch and major per dependency-type', () => {
  const { groups } = findNpmUpdate(readDependabotConfig())

  const expected = {
    'production-minor-patch': {
      'dependency-type': 'production',
      'update-types': ['minor', 'patch'],
    },
    'production-major': {
      'dependency-type': 'production',
      'update-types': ['major'],
    },
    'development-minor-patch': {
      'dependency-type': 'development',
      'update-types': ['minor', 'patch'],
    },
    'development-major': {
      'dependency-type': 'development',
      'update-types': ['major'],
    },
  }

  assert.deepEqual(
    Object.keys(groups).sort(),
    Object.keys(expected).sort(),
    'dependabot.yml npm groups must be exactly the four minor-patch/major ' +
      'groups, no more and no less',
  )

  for (const [name, config] of Object.entries(expected)) {
    assert.deepEqual(
      groups[name],
      config,
      `dependabot.yml group "${name}" does not match the expected split`,
    )
  }
})

// The old undifferentiated groups must not silently reappear alongside (or
// instead of) the split ones.
test('the old undifferentiated npm groups are gone', () => {
  const { groups } = findNpmUpdate(readDependabotConfig())

  assert.ok(
    !('production-dependencies' in groups),
    'the undifferentiated "production-dependencies" group should be split ' +
      'into production-minor-patch/production-major',
  )
  assert.ok(
    !('development-dependencies' in groups),
    'the undifferentiated "development-dependencies" group should be split ' +
      'into development-minor-patch/development-major',
  )
})

// The typescript ignore entry is the reason a single blocked major used to
// stall the whole group; it must stay untouched by this split (#426).
test('the existing typescript major-version ignore entry is preserved', () => {
  const { ignore } = findNpmUpdate(readDependabotConfig())

  const typescriptIgnore = ignore.find(
    (entry) => entry['dependency-name'] === 'typescript',
  )
  assert.ok(typescriptIgnore, 'the typescript ignore entry must stay in place')
  assert.deepEqual(typescriptIgnore['update-types'], [
    'version-update:semver-major',
  ])
})

// @playwright/test was ignored only until upstream stopped hard-failing on
// unresolved hoisted tsconfig `extends` paths (#691); once upgraded, the
// entry must not linger and keep blocking future Dependabot updates.
test('the @playwright/test ignore entry is gone now that it has been upgraded', () => {
  const { ignore } = findNpmUpdate(readDependabotConfig())

  assert.ok(
    !ignore.some((entry) => entry['dependency-name'] === '@playwright/test'),
    'the @playwright/test ignore entry should have been removed as part of #691',
  )
})

// Two production majors cannot ride along in the production-major group:
// - lowdb 8 is a rewrite with a different on-disk format (JSONL patch log
//   instead of storage.json), so it needs a data migration of its own;
// - yargs 18 is ESM-only, and the Electron main bundle is CommonJS - Forge 8
//   hoisting yargs 18 is what crashed the app at launch in #897.
// Left in the group, either one blocks every other major (#903).
test('lowdb and yargs majors are kept out of the grouped PRs', () => {
  const { ignore } = findNpmUpdate(readDependabotConfig())

  for (const name of ['lowdb', 'yargs']) {
    const entry = ignore.find((e) => e['dependency-name'] === name)
    assert.ok(entry, `dependabot.yml must ignore ${name} majors`)
    assert.deepEqual(entry['update-types'], ['version-update:semver-major'])
  }
})

// Sentry 11 (@sentry/node 11, @sentry/electron 8) depends on the Sentry CLI
// through @sentry/bundler-plugins, and that CLI is FSL-1.1-Apache-2.0 - not
// on the license allowlist, and it would ship in the control-server image.
// Held back as a project decision (#903) until Sentry drops the dependency
// or the policy changes; left in the group it blocks every other major.
test('Sentry SDK majors are kept out of the grouped PRs', () => {
  const { ignore } = findNpmUpdate(readDependabotConfig())

  for (const name of ['@sentry/node', '@sentry/electron']) {
    const entry = ignore.find((e) => e['dependency-name'] === name)
    assert.ok(entry, `dependabot.yml must ignore ${name} majors`)
    assert.deepEqual(entry['update-types'], ['version-update:semver-major'])
  }
})
