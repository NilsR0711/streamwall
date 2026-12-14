import assert from 'node:assert/strict'
import { test } from 'node:test'

import { lockfilePackages, resolvesFrom } from './lockfileResolution.mjs'

// Copies of these packages that no parent has moved past the advisory yet are
// forced up through root `overrides` in package.json. A lockfile regeneration
// that drops or loosens an override would bring the vulnerable copies back
// without any other test noticing, so every installed copy is checked here.
const installed = (name) =>
  Object.entries(lockfilePackages())
    .filter(([key]) => key.endsWith(`node_modules/${name}`))
    .map(([key, entry]) => ({ key, version: entry.version }))

const parse = (version) => version.split('.').map(Number)
const below = (version, floor) => {
  const [a, b] = [parse(version), parse(floor)]
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i]
  }
  return false
}

test('no installed tar predates 8.0.2', () => {
  // GHSA-5qxq-cgm8-6j7r, -343g-5v7x-x325, -mhqm-9wj8-w7r4, -7c32-79xj-j3jp
  // and the other tar advisories open in December 2026: build tooling only
  // (node-gyp, app-builder-lib), fixed in 8.0.0 / 8.0.2.
  const copies = installed('tar')
  assert.ok(copies.length > 0, 'tar is no longer installed; drop this guard')
  assert.deepEqual(
    copies.filter(({ version }) => below(version, '8.0.2')),
    [],
  )
})

test('no installed minimatch 7.x-10.x predates the 11.0.10 fix', () => {
  // GHSA-g3hv-75wg-m249 (>=7.0.0 <11.0.1) and GHSA-c859-jr93-m5j4
  // (>=7.4.0 <=11.0.7). minimatch 3.x and 5.x are outside both ranges and
  // have a different default-export API, so the override leaves them alone.
  assert.deepEqual(
    installed('minimatch').filter(
      ({ version }) => !below(version, '7.0.0') && below(version, '11.0.10'),
    ),
    [],
  )
})

test('the minimatch override spares dir-compare, which needs the 3.x API', () => {
  // The override forces minimatch 11 into @electron/universal's subtree, but
  // dir-compare (also in that subtree) calls minimatch's default export, which
  // 11.x no longer has - so package.json pins it back to 3.x, which is
  // outside both advisory ranges.
  const packages = lockfilePackages()
  const dirCompare = Object.keys(packages).filter((key) =>
    key.endsWith('node_modules/dir-compare'),
  )
  assert.ok(dirCompare.length > 0, 'dir-compare is gone; drop this guard')
  for (const location of dirCompare) {
    const minimatch = resolvesFrom(packages, location, 'minimatch')
    assert.match(
      packages[minimatch].version,
      /^3\./,
      `${location} -> ${minimatch}`,
    )
  }
})
