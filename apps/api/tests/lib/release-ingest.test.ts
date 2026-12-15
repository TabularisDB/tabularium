import { beforeEach, describe, expect, it } from 'bun:test'
import { buildApp, clearDb, makePlugin, makeUser } from '../helpers'
import { db } from '../../src/db'
import { parseAssets } from '../../src/lib/asset'
import { hashReleaseAssetsAsync, persistRelease } from '../../src/lib/release-ingest'

describe('release platform downloads', () => {
  beforeEach(clearDb)

  it.each(['before', 'after'])('serves the ZIP with the checksum listed %s the ZIP', async (position) => {
    const user = await makeUser()
    const plugin = await makePlugin(user.id, { id: 'amazon-redshift', status: 'approved' })
    const zipName = 'amazon-redshift-0.1.0-darwin-arm64.zip'
    const checksumName = zipName + '.sha256'
    const zipBody = 'zip fixture'
    const zipHash = new Bun.CryptoHasher('sha256').update(zipBody).digest('hex')
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      routes: {
        [`/${zipName}`]: new Response(zipBody),
        [`/${checksumName}`]: new Response(`${zipHash}  ${zipName}\n`),
      },
    })

    try {
      const zip = { name: zipName, url: new URL(zipName, server.url).href }
      const checksum = { name: checksumName, url: new URL(checksumName, server.url).href }
      const normalized = {
        repoUrl: plugin.repoUrl,
        published: true,
        tag: 'v0.1.0',
        assets: position === 'before' ? [checksum, zip] : [zip, checksum],
      }
      const { assetMap, version } = await persistRelease(plugin, normalized)
      await hashReleaseAssetsAsync(plugin, normalized, assetMap, version)

      const release = await db.query.releases.findFirst({ where: { pluginId: plugin.id, version } })
      expect(parseAssets(release!.assets)).toEqual({
        'darwin-arm64': { url: zip.url, sha256: zipHash, size: zipBody.length },
      })
      const attachments = await db.query.releaseAssets.findMany({ where: { releaseId: release!.id } })
      expect(attachments.map(({ name }) => name).sort()).toEqual([zip.name, checksum.name])

      const app = await buildApp()
      const response = await app.handle(
        new Request('http://localhost/api/plugins/amazon-redshift/releases/0.1.0?os=darwin&arch=arm64&redirect=1'),
      )
      expect(response.status).toBe(302)
      expect(response.headers.get('location')).toBe(zip.url)
    } finally {
      server.stop(true)
    }
  })
})
