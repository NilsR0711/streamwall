import type {
  ForgeConfig,
  ResolvedForgeConfig,
} from '@electron-forge/shared-types'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import packageJson from './package.json'

const runTypecheck = vi.fn()
vi.mock('./forge.typecheck', () => ({ runTypecheck: () => runTypecheck() }))

let nextTmpdir = 0
const createPackagingTmpdir = vi.fn(
  () => `/tmp/streamwall-packager-${nextTmpdir++}`,
)
const removePackagingTmpdir = vi.fn()
const unregisterFallbackCleanup = vi.fn()
const registerPackagingTmpdirFallbackCleanup = vi.fn(
  (_dir: string) => unregisterFallbackCleanup,
)
vi.mock('./forge.tmpdir', () => ({
  createPackagingTmpdir: () => createPackagingTmpdir(),
  removePackagingTmpdir: (dir: string) => removePackagingTmpdir(dir),
  registerPackagingTmpdirFallbackCleanup: (dir: string) =>
    registerPackagingTmpdirFallbackCleanup(dir),
}))

const { default: config }: { default: ForgeConfig } =
  await import('./forge.config')
// The hooks' real signature takes forge's fully-resolved config (it adds
// fields like `pluginInterface` that only forge's own config loader fills
// in), but these tests exercise the hook directly with the config module's
// raw export - forge always resolves it first in the real packaging run.
const resolvedConfig = config as unknown as ResolvedForgeConfig

// `package`, `make` and `publish` all funnel through forge's package step, so
// a single `prePackage` hook covers every path that produces a distributable
// (#472). `start` deliberately stays fast and unchecked.
describe('forge prePackage hook', () => {
  it('typechecks before packaging the app', async () => {
    await config.hooks?.prePackage?.(resolvedConfig, 'linux', 'x64')

    expect(runTypecheck).toHaveBeenCalledTimes(1)
  })

  it('fails the packaging run when the typecheck fails', async () => {
    runTypecheck.mockImplementationOnce(() => {
      throw new Error('typecheck failed')
    })

    await expect(
      config.hooks?.prePackage?.(resolvedConfig, 'linux', 'x64'),
    ).rejects.toThrow(/typecheck failed/)
  })

  // #749: loading this config (e.g. for `electron-forge start`, or for the
  // typecheck-failure case above) must never create a tmpdir that would then
  // need cleaning up. Only a `prePackage` hook that gets past the typecheck
  // creates one.
  it('never creates a packaging tmpdir when the typecheck fails', async () => {
    createPackagingTmpdir.mockClear()
    runTypecheck.mockImplementationOnce(() => {
      throw new Error('typecheck failed')
    })

    await expect(
      config.hooks?.prePackage?.(resolvedConfig, 'linux', 'x64'),
    ).rejects.toThrow(/typecheck failed/)

    expect(createPackagingTmpdir).not.toHaveBeenCalled()
  })
})

// @electron/packager wipes its base temp directory when a run starts, so two
// packaging runs sharing the default base delete each other's staging tree
// mid-run (#510). Every run therefore stages in its own directory, created
// once `prePackage` actually runs rather than at module load (#749).
describe('forge packaging temp directory', () => {
  it('stages the app in a directory of its own once prePackage runs', async () => {
    createPackagingTmpdir.mockClear()

    await config.hooks?.prePackage?.(resolvedConfig, 'linux', 'x64')

    expect(createPackagingTmpdir).toHaveBeenCalledTimes(1)
    expect(config.packagerConfig!.tmpdir).toBe(
      await createPackagingTmpdir.mock.results[0]?.value,
    )
  })

  // A run that fails after prePackage has already staged a directory but
  // before postPackage runs (e.g. the packaging step itself throwing) would
  // otherwise strand that directory; a process-exit fallback stands in for
  // the cleanup postPackage never gets to perform (#749).
  it('registers a process-exit fallback cleanup once a directory is staged', async () => {
    registerPackagingTmpdirFallbackCleanup.mockClear()

    await config.hooks?.prePackage?.(resolvedConfig, 'linux', 'x64')

    expect(registerPackagingTmpdirFallbackCleanup).toHaveBeenCalledWith(
      config.packagerConfig!.tmpdir,
    )
  })

  it('removes that directory and stands down the fallback once packaging is done', async () => {
    await config.hooks?.prePackage?.(resolvedConfig, 'linux', 'x64')
    const tmpdir = config.packagerConfig!.tmpdir
    unregisterFallbackCleanup.mockClear()
    removePackagingTmpdir.mockClear()

    await config.hooks?.postPackage?.(resolvedConfig, {
      platform: 'darwin',
      arch: 'arm64',
      outputPaths: [],
    })

    expect(unregisterFallbackCleanup).toHaveBeenCalledTimes(1)
    expect(removePackagingTmpdir).toHaveBeenCalledWith(tmpdir)
  })

  // `make` can run this packaging pipeline more than once in the same
  // process (e.g. across multiple platform/arch targets), so a second
  // prePackage/postPackage cycle must not reuse or double-free the first
  // cycle's directory.
  it('stages and removes a fresh directory on each successive prePackage/postPackage cycle', async () => {
    removePackagingTmpdir.mockClear()
    await config.hooks?.prePackage?.(resolvedConfig, 'linux', 'x64')
    const firstTmpdir = config.packagerConfig!.tmpdir
    await config.hooks?.postPackage?.(resolvedConfig, {
      platform: 'darwin',
      arch: 'arm64',
      outputPaths: [],
    })

    await config.hooks?.prePackage?.(resolvedConfig, 'linux', 'x64')
    const secondTmpdir = config.packagerConfig!.tmpdir
    await config.hooks?.postPackage?.(resolvedConfig, {
      platform: 'linux',
      arch: 'x64',
      outputPaths: [],
    })

    expect(secondTmpdir).not.toBe(firstTmpdir)
    expect(removePackagingTmpdir).toHaveBeenCalledWith(firstTmpdir)
    expect(removePackagingTmpdir).toHaveBeenCalledWith(secondTmpdir)
    expect(removePackagingTmpdir).toHaveBeenCalledTimes(2)
  })

  it('does nothing on postPackage when no directory was ever staged', async () => {
    // Simulates postPackage running without a preceding prePackage having
    // created a directory - not a real forge sequence, but the hook must
    // stay defensive rather than assume prePackage always ran first. Uses a
    // fresh module instance so this test does not depend on the shared
    // `config` singleton's state left over from earlier tests in this file.
    vi.resetModules()
    removePackagingTmpdir.mockClear()
    const { default: freshConfig }: { default: ForgeConfig } =
      await import('./forge.config')

    await freshConfig.hooks?.postPackage?.(
      freshConfig as unknown as ResolvedForgeConfig,
      {
        platform: 'darwin',
        arch: 'arm64',
        outputPaths: [],
      },
    )

    expect(removePackagingTmpdir).not.toHaveBeenCalled()
  })
})

// Ubuntu 26.04 (`ubuntu-latest` since November 2026) ships rpm 6, which runs
// `%install` from a per-build subdirectory, `BUILD/<name>-<version>-build`,
// instead of `BUILD/` itself - and points `%{_builddir}` there too.
// electron-installer-redhat stages the app in `<_topdir>/BUILD/usr` and its
// stock spec copies it with a relative `cp -r usr/*`, so every Linux `make`
// failed with "cannot stat 'usr/*'" (#879). The maker therefore uses a spec of
// our own that copies from `%{_topdir}/BUILD`: electron-installer-redhat sets
// `_topdir` to its staging directory itself, so the path holds on every rpm
// version (checked against rpm 4.18 and 6.0).
describe('forge rpm maker spec template', () => {
  const rpmMaker = () => {
    const maker = config.makers?.find(
      (m) => (m as { name?: string }).name === 'rpm',
    ) as
      | { configOrConfigFetcher: { options?: { specTemplate?: string } } }
      | undefined
    if (!maker) throw new Error('no rpm maker configured')
    return maker
  }
  const readTemplate = () => {
    const specTemplate = rpmMaker().configOrConfigFetcher.options?.specTemplate
    if (!specTemplate) throw new Error('rpm maker has no specTemplate')
    return readFileSync(specTemplate, 'utf8')
  }
  const installCopy = (spec: string) =>
    spec.split('\n').find((line) => /^cp\b.*%\{buildroot\}\/usr\//.test(line))

  it('copies the staged app from %{_topdir}/BUILD, not the %install cwd', () => {
    expect(installCopy(readTemplate())).toMatch(
      / %\{_topdir\}\/BUILD\/usr\/\* /,
    )
  })

  // The template is a copy of electron-installer-redhat's own. Upstream is
  // optional (linux/darwin only), so these guards skip where it is absent;
  // anywhere they run, a maker bump that changes the stock spec, or drops
  // the `specTemplate` option again, fails here instead of silently
  // diverging. electron-installer-redhat 3.x (Forge 7) ignored the option and
  // always used its own spec, which is why this fix needs Forge 8 (#870).
  // Its `exports` only expose the entry point, so the files are located
  // relative to that.
  const upstream = (() => {
    try {
      const entry = createRequire(import.meta.url).resolve(
        'electron-installer-redhat',
      )
      return {
        installer: readFileSync(entry, 'utf8'),
        spec: readFileSync(
          path.join(path.dirname(entry), '..', 'resources', 'spec.ejs'),
          'utf8',
        ),
      }
    } catch {
      return undefined
    }
  })()
  const upstreamSpec = upstream?.spec

  it.skipIf(!upstream)(
    'uses an electron-installer-redhat that honors specTemplate',
    () => {
      expect(upstream?.installer).toMatch(/this\.options\.specTemplate\b/)
    },
  )

  it.skipIf(!upstreamSpec)(
    'differs from the upstream spec only in the %install copy',
    () => {
      const ours = readTemplate()
      const theirs = upstreamSpec as string
      const ourCopy = installCopy(ours)
      expect(ourCopy).toBeDefined()
      expect(installCopy(theirs)).toBeDefined()
      expect(
        ours.replace(ourCopy as string, installCopy(theirs) as string),
      ).toBe(theirs)
    },
  )
})

// Forge 8's Vite plugin emits the main and preload bundles as `.cjs` (#870),
// and refuses to package when `main` still names the old `.js` bundle. A
// preload path left at `.js` packages fine but fails only at runtime, when
// Electron cannot find the script - so both are pinned here.
describe('forge vite bundle file names', () => {
  type ViteBuildEntry = { entry: string; target?: string }
  const viteBuild = (
    config.plugins?.find((p) => (p as { name?: string }).name === 'vite') as
      { config: { build: ViteBuildEntry[] } } | undefined
  )?.config.build
  const bundleName = (entry: string) =>
    `${path.basename(entry, path.extname(entry))}.cjs`
  const mainProcessSource = readdirSync(
    path.join(import.meta.dirname, 'src', 'main'),
  )
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .map((f) =>
      readFileSync(path.join(import.meta.dirname, 'src', 'main', f), 'utf8'),
    )
    .join('\n')

  it('points package.json main at the emitted main bundle', () => {
    const mainEntry = viteBuild?.find((b) => b.target === 'main')
    expect(mainEntry).toBeDefined()
    expect(packageJson.main).toBe(
      `.vite/build/${bundleName((mainEntry as ViteBuildEntry).entry)}`,
    )
  })

  it.each(
    (viteBuild ?? [])
      .filter((b) => b.target === 'preload')
      .map((b) => path.basename(b.entry, path.extname(b.entry))),
  )('loads the %s preload by its emitted .cjs name', (name) => {
    expect(mainProcessSource).toContain(`'${name}.cjs'`)
    expect(mainProcessSource).not.toContain(`'${name}.js'`)
  })
})
