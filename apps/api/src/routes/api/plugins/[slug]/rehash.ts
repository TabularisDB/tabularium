import { Elysia, t } from 'elysia'
import { and, eq } from 'drizzle-orm'
import { authMiddleware } from '$middleware/auth'
import { rateLimit } from '$middleware/rate-limit'
import { db } from '$db'
import { releases } from '$db/schema'
import { recordAudit, actorFromUser } from '$lib/audit'
import { parseRepoUrl } from '$lib/providers'
import { fetchLatestRelease } from '$lib/release-fetch'
import { persistRelease, hashReleaseAssetsAsync, refreshManifestAtRelease } from '$lib/release-ingest'
import { compareSemver, InvalidVersionError, tagToVersion } from '$lib/semver'
import { getValidAccessToken, OAuthExpiredError, UpstreamUnauthorizedError, reauthErrorBody } from '$lib/oauth-tokens'
import { rehashRelease } from '$lib/rehash'
import { logger } from '$lib/logger'

const log = logger.child({ module: 'author-refetch' })

export default new Elysia()
  .use(authMiddleware)
  .use(
    rateLimit({
      bucket: 'plugin.author.rehash',
      limit: 1,
      windowSeconds: 60,
      keyFn: ({ user, request }) => {
        const url = new URL(request.url)
        const slug = url.pathname.split('/')[3] ?? 'unknown'
        return `plugin:${slug}:${user?.sub ?? 'anon'}`
      },
    }),
  )
  .post(
    '/',
    async ({ params, body, set, user, request }) => {
      const plugin = await db.query.plugins.findFirst({ where: { id: params.slug } })
      if (!plugin) {
        set.status = 404
        return { error: 'Plugin not found' }
      }
      if (plugin.ownerId !== user.sub) {
        set.status = 403
        return { error: 'Only the plugin owner can re-hash this release' }
      }
      const version = body.version ?? plugin.latestVersion
      // Refetch sends an empty body. Explicit rehash requests use the stored release.
      if (!version || (body.version === undefined && body.force === undefined)) {
        const ref = parseRepoUrl(plugin.repoUrl)
        if (!ref) {
          set.status = 422
          return { error: 'Repo URL no longer parses to a configured provider instance' }
        }
        const ownerIdentity = await db.query.identities.findFirst({
          where: { userId: plugin.ownerId, providerInstanceId: ref.instance.id },
        })
        if (!ownerIdentity?.accessToken) {
          set.status = 412
          return { error: 'No stored access token — re-link your provider account first' }
        }
        let token: string
        try {
          token = await getValidAccessToken(ownerIdentity, ref.instance)
        } catch (e) {
          if (e instanceof OAuthExpiredError) {
            set.status = 401
            return reauthErrorBody(e)
          }
          throw e
        }
        let fetched
        try {
          fetched = await fetchLatestRelease(token, ref)
        } catch (e) {
          if (e instanceof UpstreamUnauthorizedError) {
            set.status = 401
            return reauthErrorBody(e)
          }
          log.warn({ err: e, slug: plugin.id }, 'fetch latest release failed')
          set.status = 502
          return { error: 'Could not fetch the latest release from the forge' }
        }
        if (!fetched || !fetched.published) {
          set.status = 404
          return { error: 'No published release found on the forge yet' }
        }
        let fetchedVersion: string
        let assetMap: Awaited<ReturnType<typeof persistRelease>>['assetMap']
        try {
          fetchedVersion = tagToVersion(fetched.tag)
          if (plugin.latestVersion && compareSemver(fetchedVersion, plugin.latestVersion) < 0) {
            set.status = 409
            return {
              error: `The latest forge release (${fetchedVersion}) is older than the registry release (${plugin.latestVersion})`,
            }
          }
          ;({ assetMap } = await persistRelease(plugin, fetched))
        } catch (err) {
          if (err instanceof InvalidVersionError) {
            set.status = 422
            return { error: err.message }
          }
          throw err
        }
        queueMicrotask(() => hashReleaseAssetsAsync(plugin, fetched, assetMap, fetchedVersion))
        const manifest = await refreshManifestAtRelease(plugin, fetched.tag, fetchedVersion, fetched.assets, {
          onlyIfLatest: true,
        })
        if (manifest) {
          await db
            .update(releases)
            .set({
              manifestSha256: manifest.sha,
              manifestRaw: manifest.raw,
              readme: manifest.readme ?? undefined,
              minRuntimeVersion: manifest.minRuntimeVersion,
            })
            .where(and(eq(releases.pluginId, plugin.id), eq(releases.version, fetchedVersion)))
        }
        await recordAudit({
          ...actorFromUser(user, request),
          action: 'plugin.rehash',
          target: `plugin:${plugin.id}`,
          meta: { version: fetchedVersion, by: 'author', source: 'forge-fetch' },
        })
        const results: Record<string, { sha256?: string; size?: number; reason?: string }> = {}
        for (const [platform, entry] of Object.entries(assetMap)) {
          results[platform] = { sha256: entry.sha256, size: entry.size }
        }
        return { ok: true, slug: plugin.id, version: fetchedVersion, results }
      }
      const result = await rehashRelease(plugin.id, version, { force: body.force })
      if (!result.ok) {
        set.status = result.status
        return { error: result.error }
      }
      await recordAudit({
        ...actorFromUser(user, request),
        action: 'plugin.rehash',
        target: `plugin:${plugin.id}`,
        meta: { version, force: Boolean(body.force), by: 'author' },
      })
      return { ok: true, slug: plugin.id, version, results: result.results }
    },
    {
      detail: {
        tags: ['Plugins'],
        summary: 'Sync the latest forge release or re-hash stored release assets (plugin owner)',
        description:
          'An empty body syncs the latest published release from the forge. Set `version` to re-hash a stored release, or set `force` without `version` to re-hash the latest stored release. `force: true` includes assets that already have a sha256. Authenticated plugin owners only; rate-limited to 1/min per plugin.',
        operationId: 'authorRehashRelease',
        security: [{ bearerAuth: [] }, { cookieAuth: [] }],
      },
      params: t.Object({ slug: t.String() }),
      body: t.Object({
        version: t.Optional(t.String()),
        force: t.Optional(t.Boolean()),
      }),
      response: {
        200: t.Object({
          ok: t.Boolean(),
          slug: t.String(),
          version: t.String(),
          results: t.Record(
            t.String(),
            t.Object({
              sha256: t.Optional(t.String()),
              size: t.Optional(t.Number()),
              reason: t.Optional(t.String()),
            }),
          ),
        }),
        400: t.Object({ error: t.String() }),
        401: t.Object({ error: t.String(), reauthFor: t.String() }),
        403: t.Object({ error: t.String() }),
        404: t.Object({ error: t.String() }),
        409: t.Object({ error: t.String() }),
        412: t.Object({ error: t.String() }),
        422: t.Object({ error: t.String() }),
        502: t.Object({ error: t.String() }),
      },
    },
  )
