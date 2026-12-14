/**
 * scripts/lib/taxonomy-harvester-sync.mjs
 *
 * Cache batch flush, domain table back-sync finalization, and VPS cache
 * invalidation helpers extracted from `scripts/lib/taxonomy-harvester-core.mjs`.
 */

import { sleepAbortable } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import {
  getInterestTaxonomyCacheEntries,
  setInterestTaxonomyCacheBatch,
  invalidateTaxonomyCache,
  isPgProgrammingError
} from '../../src/modules/keywords/trends-cache.mjs';
import {
  resolveHarvestScopes,
  syncMappedTaxonomyToDomainTables,
  syncMappedTaxonomyBatchToDomainTables,
  queryFolderTaxonomyTotals,
  stampFolderTaxonomySyncMetadata
} from './taxonomy-harvester-queries.mjs';

const DEFAULT_BATCH_FLUSH_SIZE = 100;
const DEFAULT_APP_PUBLIC_URL = 'https://app.hymum.com';
const TAXONOMY_HARVESTER_INVALIDATE_SCOPES = Object.freeze(['taxonomy', 'trends', 'folders', 'keywords', 'pins']);

export async function flushCacheEntries(writeSql, cacheEntries, batchSize) {
  const safeChunk = Math.max(1, Math.min(500, Math.trunc(Number(batchSize) || DEFAULT_BATCH_FLUSH_SIZE)));
  let written = 0;
  for (let i = 0; i < cacheEntries.length; i += safeChunk) {
    written += Number(await setInterestTaxonomyCacheBatch(writeSql, cacheEntries.slice(i, i + safeChunk), { country: 'US' }) || 0);
  }
  return written;
}

export async function flushDomainSyncItems(writeSql, mappedItems, { batchSize, workspaceId }) {
  let keywordsSynced = 0;
  let expansionsSynced = 0;
  const safeChunk = Math.max(1, Math.min(500, Math.trunc(Number(batchSize) || DEFAULT_BATCH_FLUSH_SIZE)));
  for (let i = 0; i < mappedItems.length; i += safeChunk) {
    const slice = mappedItems.slice(i, i + safeChunk);
    const synced = slice.length === 1
      ? await syncMappedTaxonomyToDomainTables(writeSql, slice[0])
      : await syncMappedTaxonomyBatchToDomainTables(writeSql, slice, { workspaceId });
    keywordsSynced += Number(synced?.keywordsUpdated || 0);
    expansionsSynced += Number(synced?.expansionsUpdated || 0);
  }
  return { keywordsSynced, expansionsSynced };
}

/** Stage-2 finalizer: 1 consolidated set-based domain back-sync + true aggregated folder totals. */
export async function finalizeTaxonomyHarvest(sql, {
  slugs = [], mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null,
  processed = null, transientErrors = 0, rateLimited = false, batchSize = 500, logger = console
} = {}) {
  const uniqueSlugs = Array.from(new Set(
    (Array.isArray(slugs) ? slugs : []).map((s) => String(typeof s === 'string' ? s : (s?.slug ?? '')).trim()).filter(Boolean)
  ));
  let keywordsSynced = 0;
  let expansionsSynced = 0;
  const safeChunk = Math.max(1, Math.min(500, Math.trunc(Number(batchSize) || 500)));

  if (uniqueSlugs.length > 0) {
    const mappedItems = [];
    for (let i = 0; i < uniqueSlugs.length; i += safeChunk) {
      const entries = await getInterestTaxonomyCacheEntries(sql, uniqueSlugs.slice(i, i + safeChunk), { country: 'US' });
      for (const [slug, entry] of entries.entries()) {
        if (!entry?.hit || !entry.payload || entry.payload.mapped === false) continue;
        mappedItems.push({ slug, term: entry.payload.name || slug, mappedData: entry.payload, workspaceId });
      }
    }
    if (mappedItems.length > 0) {
      const synced = await flushDomainSyncItems(sql, mappedItems, { batchSize: safeChunk, workspaceId });
      keywordsSynced = synced.keywordsSynced;
      expansionsSynced = synced.expansionsSynced;
    }
  }

  const { scopes } = await resolveHarvestScopes(sql, { mode, workspaceId, folderId, keywordId });
  const campaignScopes = scopes.filter((sc) => sc.kind === 'campaign' && sc.folderId);
  const isSingleFolderScope = campaignScopes.length === 1 && Boolean(folderId);
  const folderTotals = [];
  let foldersStamped = 0;
  for (const s of campaignScopes) {
    try {
      const totals = await queryFolderTaxonomyTotals(sql, { workspaceId: s.workspaceId, folderId: s.folderId, includeRelated: s.includeRelated });
      const folderProcessed = (isSingleFolderScope && processed !== null && processed !== undefined)
        ? Number(processed)
        : (totals.mapped + totals.standalone + totals.unmapped);
      await stampFolderTaxonomySyncMetadata(sql, {
        workspaceId: s.workspaceId,
        folderId: s.folderId,
        summary: {
          total: totals.total, processed: folderProcessed,
          mapped: totals.mapped, standalone: totals.standalone, unmapped: totals.unmapped, pending: totals.pending,
          transient_errors: Number(transientErrors || 0), rate_limited: Boolean(rateLimited)
        }
      });
      foldersStamped += 1;
      folderTotals.push({ folder_id: s.folderId, workspace_id: s.workspaceId, ...totals });
    } catch (err) {
      if (isPgProgrammingError(err)) throw err;
      logger?.warn?.(`[taxonomy-harvester] finalize folder stamp failed (${s.folderId}):`, redactSecrets(err?.message || String(err)));
    }
  }
  invalidateTaxonomyCache(workspaceId, { folderId, keywordId });
  return { slugs_checked: uniqueSlugs.length, keywords_synced: keywordsSynced, expansions_synced: expansionsSynced, folders_stamped: foldersStamped, folder_totals: folderTotals };
}

/** Non-fatal retried VPS `POST /api/cache/invalidate` webhook (atomic multi-scope invalidation). */
export async function notifyVpsCacheInvalidate({
  appPublicUrl = process.env.APP_PUBLIC_URL || DEFAULT_APP_PUBLIC_URL,
  apiSecretKey = process.env.API_SECRET_KEY || process.env.PAE_INTERNAL_SECRET || '',
  workspaceId = null, folderId = null, scope = 'taxonomy', scopes = TAXONOMY_HARVESTER_INVALIDATE_SCOPES,
  event = 'taxonomy_harvester', fetchImpl = globalThis.fetch, retryBaseMs = 3000, logger = console
} = {}) {
  const key = String(apiSecretKey || '').trim();
  if (!key || typeof fetchImpl !== 'function') {
    logger?.log?.('[taxonomy-harvester] API_SECRET_KEY not configured — skipping VPS cache invalidation.');
    return { ok: true, skipped: true, status: 0 };
  }
  const baseUrl = String(appPublicUrl || DEFAULT_APP_PUBLIC_URL).trim().replace(/\/+$/, '');
  const parsedWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const parsedFid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const primaryScope = String(scope || 'taxonomy').trim() || 'taxonomy';
  const rawScopes = Array.isArray(scopes) && scopes.length > 0 ? scopes : TAXONOMY_HARVESTER_INVALIDATE_SCOPES;
  const effectiveScopes = Array.from(new Set(
    [primaryScope, ...rawScopes].map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)
  ));
  const payload = {
    scope: primaryScope,
    scopes: effectiveScopes,
    event,
    workspace_id: parsedWid !== null ? parsedWid : 'all',
    ...(parsedFid !== null ? { folder_id: parsedFid } : {})
  };
  let lastStatus = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetchImpl(`${baseUrl}/api/cache/invalidate`, {
        method: 'POST',
        headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(25_000)
      });
      lastStatus = Number(res?.status || 0);
      if (lastStatus >= 200 && lastStatus < 300) {
        logger?.log?.(`[taxonomy-harvester] VPS cache invalidation returned HTTP ${lastStatus} (attempt ${attempt}/3).`);
        return { ok: true, skipped: false, status: lastStatus };
      }
      if (![502, 503, 504].includes(lastStatus) || attempt === 3) break;
    } catch (err) {
      lastStatus = 0;
      if (attempt === 3) {
        logger?.warn?.('[taxonomy-harvester] VPS cache invalidation failed (non-fatal):', redactSecrets(err?.message || String(err)));
        return { ok: false, skipped: false, status: 0 };
      }
    }
    if (retryBaseMs > 0) await sleepAbortable(attempt * retryBaseMs).catch(() => {});
  }
  logger?.warn?.(`[taxonomy-harvester] Non-2xx response from VPS cache invalidate (non-fatal): HTTP ${lastStatus}`);
  return { ok: false, skipped: false, status: lastStatus };
}
