import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, describe, test } from 'node:test'

import { buildTestApp, makeStaticDir } from './testHelpers.ts'

// The control server serves the built control client (streamwall-control-
// client/dist) through @fastify/static. These pin what that build needs - the
// index at `/` and hashed assets under `/assets/` - so a major bump of the
// plugin (its 11.0 changed defaults, e.g. dotfiles) cannot quietly stop
// serving the UI.
describe('control client static assets', async () => {
  const root = makeStaticDir()
  mkdirSync(path.join(root, 'assets'))
  writeFileSync(path.join(root, 'assets', 'index-abc123.js'), 'export {}\n')
  writeFileSync(path.join(root, 'assets', 'index-abc123.css'), 'body{}\n')

  const { app } = await buildTestApp({ clientStaticPath: root })
  after(() => app.close())

  test('serves index.html at /', async () => {
    const res = await app.inject({ method: 'GET', url: '/' })

    assert.equal(res.statusCode, 200)
    assert.match(String(res.headers['content-type']), /^text\/html/)
    assert.match(res.body, /streamwall test/)
  })

  test('serves hashed scripts and styles from /assets/', async () => {
    const js = await app.inject({
      method: 'GET',
      url: '/assets/index-abc123.js',
    })
    const css = await app.inject({
      method: 'GET',
      url: '/assets/index-abc123.css',
    })

    assert.equal(js.statusCode, 200)
    assert.match(String(js.headers['content-type']), /javascript/)
    assert.equal(css.statusCode, 200)
    assert.match(String(css.headers['content-type']), /^text\/css/)
  })

  test('answers 404 for a file that is not in the build', async () => {
    const res = await app.inject({ method: 'GET', url: '/assets/missing.js' })

    assert.equal(res.statusCode, 404)
  })

  test('does not serve dotfiles from the build directory', async () => {
    writeFileSync(path.join(root, '.env'), 'SECRET=1\n')

    const res = await app.inject({ method: 'GET', url: '/.env' })

    assert.notEqual(res.statusCode, 200)
  })
})
