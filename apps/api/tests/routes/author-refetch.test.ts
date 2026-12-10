import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { db } from '../../src/db'
import { persistRelease } from '../../src/lib/release-ingest'
import { buildApp, clearDb, makePlugin, makeUser, userHeaders } from '../helpers'

const slug = 'refetch-plugin'
const repoUrl = `https://github.com/testuser/${slug}`
const releaseList = `https://api.github.com/repos/testuser/${slug}/releases?per_page=100`
const manifestUrl = `${repoUrl}/releases/download/v1.2.4/default.tabularium`
const manifest = JSON.stringify({ id: slug, name: 'Refetch Plugin', version: '1.2.4', readme: 'README.md' })
const readme = '# Updated README'
let forgeStatus: number
let forgeCalled: boolean
let fetchMock: ReturnType<typeof spyOn>

beforeEach(async () => {
  await clearDb()
  forgeStatus = 200
  forgeCalled = false
  fetchMock = spyOn(globalThis, 'fetch').mockImplementation((async (request: RequestInfo | URL) => {
    const url = request instanceof Request ? request.url : String(request)
    if (url === releaseList) {
      forgeCalled = true
      return Response.json(
        [{ tag_name: 'v1.2.4', assets: [{ name: 'default.tabularium', browser_download_url: manifestUrl }] }],
        { status: forgeStatus },
      )
    }
    if (url === manifestUrl) return new Response(manifest)
    if (url.endsWith('/contents/README.md?ref=v1.2.4')) return new Response(readme)
    return new Response(null, { status: 404 })
  }) as typeof fetch)
})

afterEach(() => fetchMock.mockRestore())

async function refetch(body: { version?: string; force?: boolean } = {}) {
  const owner = await makeUser()
  const plugin = await makePlugin(owner.id, { id: slug, repoUrl })
  await persistRelease(plugin, { repoUrl, published: true, tag: 'v1.2.3', assets: [] })
  const app = await buildApp()
  return app.handle(
    new Request(`http://localhost/api/plugins/${slug}/rehash`, {
      method: 'POST',
      headers: { ...userHeaders(owner), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

test('Refetch imports a newer forge release and captures its manifest and README', async () => {
  const response = await refetch()
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ ok: true, version: '1.2.4' })
  expect(forgeCalled).toBe(true)
  expect(await db.query.plugins.findFirst({ where: { id: slug } })).toMatchObject({
    latestVersion: '1.2.4',
    readme,
  })
  expect(await db.query.releases.findFirst({ where: { pluginId: slug, version: '1.2.4' } })).toMatchObject({
    manifestRaw: manifest,
    readme,
  })
})

test('Refetch reports upstream failures', async () => {
  forgeStatus = 503
  const response = await refetch()
  expect(response.status).toBe(502)
  expect(await response.json()).toMatchObject({ error: 'Could not fetch the latest release from the forge' })
  expect((await db.query.plugins.findFirst({ where: { id: slug } }))?.latestVersion).toBe('1.2.3')
})

test('an explicit version still rehashes the stored release', async () => {
  const response = await refetch({ version: '1.2.3' })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ ok: true, version: '1.2.3' })
  expect(forgeCalled).toBe(false)
})
