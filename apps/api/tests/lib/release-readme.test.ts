import { describe, it, expect, spyOn, afterEach, beforeEach } from 'bun:test'
import { clearDb, makeUser, makePlugin } from '../helpers'
import { db } from '../../src/db'
import { persistRelease } from '../../src/lib/release-ingest'
import type { NormalizedRelease } from '../../src/lib/webhook'
import { resolveManifestFromReleaseAssets, fetchReadmeAtTag } from '../../src/lib/manifest'
import { manifestPatch, readmePayloadOf } from '../../src/lib/manifest-apply'
import type { RepoRef } from '../../src/lib/providers'

const MANIFEST = JSON.stringify({ name: 'alpha', version: '1.0.0', description: 'A test plugin.' })

const ref: RepoRef = {
  instance: {
    id: 'github',
    kind: 'github',
    displayName: 'GitHub',
    baseUrl: 'https://github.com',
    clientId: '',
    clientSecret: '',
    logoUrl: null,
    enabled: true,
  },
  owner: 'alice',
  repo: 'my-plugin',
  fullName: 'alice/my-plugin',
}

const sampleRelease: NormalizedRelease = {
  repoUrl: 'https://github.com/alice/my-plugin',
  published: true,
  tag: 'v1.0.0',
  assets: [],
}

let spy: ReturnType<typeof spyOn> | null = null
let requested: string[] = []

function mockFetch(byUrlContains: Array<[string, string]>) {
  requested = []
  spy = spyOn(global, 'fetch').mockImplementation((async (url: string | URL | Request) => {
    const key = String(typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url)
    requested.push(key)
    const hit = byUrlContains.find(([needle]) => key.includes(needle))
    if (!hit) return new Response('not found', { status: 404 })
    return new Response(hit[1], {
      status: 200,
      headers: { 'content-length': String(new TextEncoder().encode(hit[1]).length) },
    })
  }) as unknown as typeof fetch)
}

afterEach(() => {
  spy?.mockRestore()
  spy = null
})

describe('resolveManifestFromReleaseAssets — README capture', () => {
  beforeEach(clearDb)

  // Regression: the asset path used to return readme: null unconditionally, so
  // every asset-resolved release stored a blank README — and the patch then
  // wrote that null over whatever the plugin already had.
  it('reads the README at the release tag when told where to look', async () => {
    mockFetch([
      ['/default.tabularium', MANIFEST],
      ['contents/README.md', '# Alpha\n\nDocs at this tag.'],
    ])
    const got = await resolveManifestFromReleaseAssets(
      'token',
      [{ name: 'default.tabularium', url: 'https://example.com/default.tabularium' }],
      { ref, tag: 'v1.0.0' },
    )
    expect(got?.readmeMarkdown).toContain('Docs at this tag')
    // pinned to the tag, not to a branch head
    expect(requested.some((u) => u.includes('contents/README.md') && u.includes('ref=v1.0.0'))).toBe(true)
  })

  it('leaves the README null when the caller gives no tag', async () => {
    mockFetch([['/default.tabularium', MANIFEST]])
    const got = await resolveManifestFromReleaseAssets('token', [
      { name: 'default.tabularium', url: 'https://example.com/default.tabularium' },
    ])
    expect(got?.parsed.name).toBe('alpha')
    expect(got?.readmeMarkdown).toBeNull()
  })

  it('prefers the localized readmes map over the root fallback', async () => {
    const withLocales = JSON.stringify({
      name: 'alpha',
      version: '1.0.0',
      readmes: { en: 'docs/en.md', de: 'docs/de.md' },
    })
    mockFetch([
      ['/default.tabularium', withLocales],
      ['docs%2Fen.md', '# English'],
      ['docs%2Fde.md', '# Deutsch'],
    ])
    const got = await resolveManifestFromReleaseAssets(
      'token',
      [{ name: 'default.tabularium', url: 'https://example.com/default.tabularium' }],
      { ref, tag: 'v1.0.0' },
    )
    expect(got?.readmeLocales?.en).toContain('English')
    expect(got?.readmeLocales?.de).toContain('Deutsch')
    expect(readmePayloadOf(got!)).toContain('"de"')
  })
})

describe('manifestPatch — README is never blanked', () => {
  const base = { raw: MANIFEST, parsed: JSON.parse(MANIFEST) }

  it('omits readme entirely when this pass resolved none', () => {
    const patch = manifestPatch(
      { ...base, readmeMarkdown: null, readmeLocales: null },
      {
        pluginId: base.parsed.name,
        repoBase: 'https://raw.example/',
        version: '1.0.0',
      },
    )
    // absent, not null — an explicit null would overwrite the stored README
    expect('readme' in patch).toBe(false)
  })

  it('sets readme when one was resolved', () => {
    const patch = manifestPatch(
      { ...base, readmeMarkdown: '# Hi', readmeLocales: null },
      {
        pluginId: base.parsed.name,
        repoBase: 'https://raw.example/',
        version: '1.0.0',
      },
    )
    expect(patch.readme).toBe('# Hi')
  })

  it('stores a locale map as JSON', () => {
    const patch = manifestPatch(
      { ...base, readmeMarkdown: null, readmeLocales: { en: '# Hi' } },
      {
        pluginId: base.parsed.name,
        repoBase: 'https://raw.example/',
        version: '1.0.0',
      },
    )
    expect(JSON.parse(patch.readme as string)).toEqual({ en: '# Hi' })
  })
})

describe('persistRelease — manifest fields reach the release row', () => {
  beforeEach(clearDb)

  // Regression: min_runtime_version was declared in the manifest, validated by
  // the schema and echoed back by the submit preview, but no ingest path ever
  // wrote it to the release row — so /latest served null and clients could
  // install a plugin their runtime was too old for.
  it('stores min_runtime_version from the manifest', async () => {
    const user = await makeUser({ username: 'alice' })
    const plugin = await makePlugin(user.id, { id: 'alpha' })
    await persistRelease({ id: plugin.id, latestVersion: null }, sampleRelease, {
      minRuntimeVersion: '0.20.0',
    })
    const row = await db.query.releases.findFirst({ where: { pluginId: plugin.id, version: '1.0.0' } })
    expect(row?.minRuntimeVersion).toBe('0.20.0')
  })

  it('leaves a stored min_runtime_version alone on an asset-only re-ingest', async () => {
    const user = await makeUser({ username: 'alice' })
    const plugin = await makePlugin(user.id, { id: 'alpha' })
    await persistRelease({ id: plugin.id, latestVersion: null }, sampleRelease, {
      minRuntimeVersion: '0.20.0',
    })
    // rehash and asset backfills re-persist without a manifest in hand
    await persistRelease({ id: plugin.id, latestVersion: '1.0.0' }, sampleRelease)
    const row = await db.query.releases.findFirst({ where: { pluginId: plugin.id, version: '1.0.0' } })
    expect(row?.minRuntimeVersion).toBe('0.20.0')
  })

  it('keeps the newest release when a slower ingest uses an older plugin snapshot', async () => {
    const user = await makeUser()
    const plugin = await makePlugin(user.id, { id: 'alpha' })
    await persistRelease(plugin, { ...sampleRelease, tag: 'v1.2.4' })
    await persistRelease(plugin, { ...sampleRelease, tag: 'v1.2.3' })
    expect((await db.query.plugins.findFirst({ where: { id: plugin.id } }))?.latestVersion).toBe('1.2.4')
    expect(await db.query.releases.findFirst({ where: { pluginId: plugin.id, version: '1.2.3' } })).toBeDefined()
  })
})

describe('fetchReadmeAtTag — unauthenticated fallback', () => {
  beforeEach(clearDb)

  // The backfill has to work for plugins whose owner has no usable OAuth token
  // left. A README in a public repo needs no credentials, so it reads from the
  // raw-content host instead of the authenticated contents API.
  it('reads from the raw host when no token is given', async () => {
    mockFetch([['raw.githubusercontent.com', '# Public docs']])
    const got = await fetchReadmeAtTag(null, ref, 'v1.0.0', { name: 'alpha', version: '1.0.0' } as never)
    expect(got.readmeMarkdown).toContain('Public docs')
    expect(requested.every((u) => !u.includes('api.github.com'))).toBe(true)
    expect(requested.some((u) => u.includes('/v1.0.0/README.md'))).toBe(true)
  })

  it('yields nothing when the repo is not public', async () => {
    mockFetch([])
    const got = await fetchReadmeAtTag(null, ref, 'v1.0.0', { name: 'alpha', version: '1.0.0' } as never)
    expect(got.readmeMarkdown).toBeNull()
    expect(got.readmeLocales).toBeNull()
  })
})
