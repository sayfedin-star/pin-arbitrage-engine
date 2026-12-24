/**
 * scripts/lib/taxonomy-harvester-sync.mjs
 *
 * Cache batch flush, consolidated domain & `cluster_sync` back-sync finalization,
 * and VPS cache invalidation helpers (`<= 380 NL`, zero hardcoded `'US'`).
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError, isStatementTimeoutError } from '../../src/db/retry.mjs';
import { interestSlugPgExprSql, interestSlugNoAmpPgExprSql, normalizePinterestInterestId } from '../../src/domain/interest-slug.mjs';
import { toSafePrimitiveString } from '../../src/domain/normalizers.mjs';
import { sanitizeHttpUrl } from '../../src/domain/wire-sanitizer.mjs';
import { parseJsonArray, parseJsonObject, sanitizeForJsonb, sleepAbortable } from '../../src/utils.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { cancelResponseBody } from '../../src/lib/bounded-response.mjs';
import { assertSafeAuthenticatedUrl } from '../../src/lib/safe-callback-url.mjs';
import { buildCanonicalTaxonomyChain, reconcileTrackedKeywordsFromTaxonomy } from '../../src/modules/keywords/taxonomy-service.mjs';
import { persistTermKnowledgeWriteThrough } from '../../src/modules/keywords/taxonomy-knowledge-ssot.mjs';
import { getInterestTaxonomyCacheEntries, setInterestTaxonomyCacheBatch, invalidateTaxonomyCache, isPgProgrammingError } from '../../src/modules/keywords/trends-cache.mjs';
import { computeClusterKeywordScore } from '../../src/modules/newborn/cluster-score-ssot.mjs';
import { getClusterKeywordCounts, listClusterKeywordsForWork } from '../../src/modules/newborn/cluster-keywords-repo.mjs';
import { normalizeClusterTerm, syncSeedIdeaPageFromCanonicalRow } from '../../src/modules/newborn/cluster-builder-scoring.mjs';
import { toPositiveIntOrNull } from './fleet-matrix.mjs';
import { DEFAULT_MAX_TAXONOMY_AUTO_RESUMES, normalizeHarvestCountry, resolveHarvestScopes, evaluateTaxonomyAutoResume, queryFolderTaxonomyTotals, stampFolderTaxonomySyncMetadata } from './taxonomy-harvester-queries.mjs';

const DEFAULT_BATCH_FLUSH_SIZE = 100;
const CLUSTER_SYNC_BATCH_SIZE = 500;
const DEFAULT_APP_PUBLIC_URL = 'https://app.hymum.com';
const TAXONOMY_HARVESTER_INVALIDATE_SCOPES = Object.freeze(['taxonomy', 'trends', 'folders', 'keywords', 'pins', 'newborn']);

export async function flushCacheEntries(writeSql, cacheEntries, batchSize, { country = 'US' } = {}) {
  const effCountry = normalizeHarvestCountry(country);
  const safeChunk = Math.max(1, Math.min(500, Math.trunc(Number(batchSize) || DEFAULT_BATCH_FLUSH_SIZE)));
  let written = 0;
  for (let i = 0; i < cacheEntries.length; i += safeChunk) {
    written += Number(await setInterestTaxonomyCacheBatch(writeSql, cacheEntries.slice(i, i + safeChunk), { country: effCountry }) || 0);
  }
  return written;
}

function buildDomainSyncPayload({ slug, term, mappedData, workspaceId = null } = {}) {
  const interestId = normalizePinterestInterestId(mappedData?.interest_id ?? mappedData?.id);
  const rawVol = mappedData?.internal_search_count !== undefined ? mappedData.internal_search_count : mappedData?.search_volume;
  const parsedVol = (rawVol !== null && rawVol !== undefined && !(typeof rawVol === 'string' && rawVol.trim() === '') && Number.isFinite(Number(rawVol)) && Number(rawVol) >= 0) ? Math.round(Number(rawVol)) : null;
  const vol = (parsedVol === 0 && mappedData?.has_explicit_volume !== true) ? null : parsedVol;
  const ideaUrl = interestId ? (sanitizeHttpUrl(toSafePrimitiveString(mappedData?.canonical_url || ''), { pinterestBase: true }) || null) : null;
  const rawCrumbs = Array.isArray(mappedData?.seo_breadcrumb_links) && mappedData.seo_breadcrumb_links.length > 0
    ? mappedData.seo_breadcrumb_links
    : (Array.isArray(mappedData?.seo_breadcrumbs) && mappedData.seo_breadcrumbs.length > 0
      ? mappedData.seo_breadcrumbs
      : (Array.isArray(mappedData?.breadcrumbs) ? mappedData.breadcrumbs : []));
  const chain = interestId ? buildCanonicalTaxonomyChain(rawCrumbs, { keyword: mappedData?.name || term || '', interestId, searchVolume: vol }) : [];
  const wid = toPositiveIntOrNull(workspaceId);
  return { slug: String(slug || '').trim(), vol, interestId, ideaUrl, chain, wid };
}

async function syncMappedTaxonomyBatchToDomainTables(sql, mappedItems = [], { workspaceId = null } = {}) {
  if (typeof sql !== 'function' || !Array.isArray(mappedItems) || mappedItems.length === 0) return { keywordsUpdated: 0, expansionsUpdated: 0 };
  const bySlug = new Map();
  for (const item of mappedItems) {
    if (!item?.slug || !item?.mappedData) continue;
    const p = buildDomainSyncPayload({ ...item, workspaceId: item.workspaceId ?? workspaceId });
    if (p.slug && p.interestId) bySlug.set(p.slug, p);
  }
  if (bySlug.size === 0) return { keywordsUpdated: 0, expansionsUpdated: 0 };
  const sorted = Array.from(bySlug.values()).sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  if (sorted.length === 1) {
    const p = sorted[0];
    const chainParam = jsonbParam(sql, p.chain);
    const [kwNoAmpSql, kwAmpSql] = [interestSlugNoAmpPgExprSql(sql, 'keyword'), interestSlugPgExprSql(sql, 'keyword')];
    const [expNoAmpSql, expAmpSql] = [interestSlugNoAmpPgExprSql(sql, 'expanded_term'), interestSlugPgExprSql(sql, 'expanded_term')];
    const [kwRes, expRes] = await Promise.all([
      sql`UPDATE tracked_keywords
          SET search_volume = COALESCE(${p.vol}, search_volume), interest_id = COALESCE(${p.interestId}, interest_id),
              seo_breadcrumbs = CASE WHEN ${p.chain.length > 0} THEN ${chainParam} ELSE seo_breadcrumbs END,
              taxonomy_checked_at = NOW(), updated_at = NOW()
          WHERE ((POSITION('&' IN COALESCE(keyword, '')) = 0 AND ${kwNoAmpSql} = ${p.slug})
              OR (POSITION('&' IN COALESCE(keyword, '')) > 0 AND ${kwAmpSql} = ${p.slug}))
            AND (COALESCE(${p.vol}, search_volume) IS DISTINCT FROM search_volume OR COALESCE(${p.interestId}, interest_id) IS DISTINCT FROM interest_id
              OR (CASE WHEN ${p.chain.length > 0} THEN ${chainParam} ELSE seo_breadcrumbs END) IS DISTINCT FROM seo_breadcrumbs
              OR taxonomy_checked_at IS NULL OR taxonomy_checked_at <= NOW() - INTERVAL '15 minutes')
          RETURNING id;`,
      sql`UPDATE keyword_expansions
          SET search_volume = COALESCE(${p.vol}, search_volume), interest_id = COALESCE(${p.interestId}, interest_id),
              idea_url = COALESCE(${p.ideaUrl}, idea_url), has_taxonomy = TRUE, updated_at = NOW()
          WHERE ((POSITION('&' IN COALESCE(expanded_term, '')) = 0 AND ${expNoAmpSql} = ${p.slug})
              OR (POSITION('&' IN COALESCE(expanded_term, '')) > 0 AND ${expAmpSql} = ${p.slug}))
            AND (${p.wid}::int IS NULL OR workspace_id = ${p.wid})
            AND (COALESCE(${p.vol}, search_volume) IS DISTINCT FROM search_volume OR COALESCE(${p.interestId}, interest_id) IS DISTINCT FROM interest_id
              OR COALESCE(${p.ideaUrl}, idea_url) IS DISTINCT FROM idea_url OR has_taxonomy IS DISTINCT FROM TRUE)
          RETURNING id;`
    ]);
    return { keywordsUpdated: Array.isArray(kwRes) ? kwRes.length : 0, expansionsUpdated: Array.isArray(expRes) ? expRes.length : 0 };
  }
  const kwRows = sorted.map((p) => ({ slug: p.slug, search_volume: p.vol, interest_id: p.interestId, seo_breadcrumbs: p.chain.length > 0 ? p.chain : null }));
  const expRows = sorted.map((p) => ({ slug: p.slug, search_volume: p.vol, interest_id: p.interestId, idea_url: p.ideaUrl, workspace_id: p.wid }));
  const [kwNoAmpSql, kwAmpSql] = [interestSlugNoAmpPgExprSql(sql, 'tk.keyword'), interestSlugPgExprSql(sql, 'tk.keyword')];
  const [expNoAmpSql, expAmpSql] = [interestSlugNoAmpPgExprSql(sql, 'ke.expanded_term'), interestSlugPgExprSql(sql, 'ke.expanded_term')];
  const [kwRes, expRes] = await Promise.all([
    sql`WITH incoming AS (
          SELECT slug, search_volume, interest_id, seo_breadcrumbs
          FROM jsonb_to_recordset(${jsonbParam(sql, kwRows)}) AS r(slug text, search_volume bigint, interest_id text, seo_breadcrumbs jsonb)
        ), matched AS (
          SELECT tk.id, inc.search_volume, inc.interest_id, inc.seo_breadcrumbs FROM incoming inc
          JOIN tracked_keywords tk ON POSITION('&' IN COALESCE(tk.keyword, '')) = 0 AND ${kwNoAmpSql} = inc.slug
          UNION ALL
          SELECT tk.id, inc.search_volume, inc.interest_id, inc.seo_breadcrumbs FROM incoming inc
          JOIN tracked_keywords tk ON POSITION('&' IN COALESCE(tk.keyword, '')) > 0 AND ${kwAmpSql} = inc.slug
        )
        UPDATE tracked_keywords tk
        SET search_volume = COALESCE(m.search_volume, tk.search_volume), interest_id = COALESCE(m.interest_id, tk.interest_id),
            seo_breadcrumbs = CASE WHEN m.seo_breadcrumbs IS NOT NULL AND jsonb_array_length(m.seo_breadcrumbs) > 0 THEN m.seo_breadcrumbs ELSE tk.seo_breadcrumbs END,
            taxonomy_checked_at = NOW(), updated_at = NOW()
        FROM matched m
        WHERE tk.id = m.id
          AND (COALESCE(m.search_volume, tk.search_volume) IS DISTINCT FROM tk.search_volume OR COALESCE(m.interest_id, tk.interest_id) IS DISTINCT FROM tk.interest_id
            OR (CASE WHEN m.seo_breadcrumbs IS NOT NULL AND jsonb_array_length(m.seo_breadcrumbs) > 0 THEN m.seo_breadcrumbs ELSE tk.seo_breadcrumbs END) IS DISTINCT FROM tk.seo_breadcrumbs
            OR tk.taxonomy_checked_at IS NULL OR tk.taxonomy_checked_at <= NOW() - INTERVAL '15 minutes')
        RETURNING tk.id;`,
    sql`WITH incoming AS (
          SELECT slug, search_volume, interest_id, idea_url, workspace_id
          FROM jsonb_to_recordset(${jsonbParam(sql, expRows)}) AS r(slug text, search_volume bigint, interest_id text, idea_url text, workspace_id integer)
        ), matched AS (
          SELECT ke.id, inc.search_volume, inc.interest_id, inc.idea_url FROM incoming inc
          JOIN keyword_expansions ke ON POSITION('&' IN COALESCE(ke.expanded_term, '')) = 0 AND ${expNoAmpSql} = inc.slug
            AND (inc.workspace_id IS NULL OR ke.workspace_id = inc.workspace_id)
          UNION ALL
          SELECT ke.id, inc.search_volume, inc.interest_id, inc.idea_url FROM incoming inc
          JOIN keyword_expansions ke ON POSITION('&' IN COALESCE(ke.expanded_term, '')) > 0 AND ${expAmpSql} = inc.slug
            AND (inc.workspace_id IS NULL OR ke.workspace_id = inc.workspace_id)
        )
        UPDATE keyword_expansions ke
        SET search_volume = COALESCE(m.search_volume, ke.search_volume), interest_id = COALESCE(m.interest_id, ke.interest_id),
            idea_url = COALESCE(m.idea_url, ke.idea_url), has_taxonomy = TRUE, updated_at = NOW()
        FROM matched m
        WHERE ke.id = m.id
          AND (COALESCE(m.search_volume, ke.search_volume) IS DISTINCT FROM ke.search_volume OR COALESCE(m.interest_id, ke.interest_id) IS DISTINCT FROM ke.interest_id
            OR COALESCE(m.idea_url, ke.idea_url) IS DISTINCT FROM ke.idea_url OR ke.has_taxonomy IS DISTINCT FROM TRUE)
        RETURNING ke.id;`
  ]);
  return { keywordsUpdated: Array.isArray(kwRes) ? kwRes.length : 0, expansionsUpdated: Array.isArray(expRes) ? expRes.length : 0 };
}

export async function flushDomainSyncItems(writeSql, mappedItems, { batchSize, workspaceId }) {
  let keywordsSynced = 0;
  let expansionsSynced = 0;
  const safeChunk = Math.max(1, Math.min(500, Math.trunc(Number(batchSize) || DEFAULT_BATCH_FLUSH_SIZE)));
  for (let i = 0; i < mappedItems.length; i += safeChunk) {
    const slice = mappedItems.slice(i, i + safeChunk);
    const synced = await syncMappedTaxonomyBatchToDomainTables(writeSql, slice, { workspaceId });
    keywordsSynced += Number(synced?.keywordsUpdated || 0);
    expansionsSynced += Number(synced?.expansionsUpdated || 0);
  }
  return { keywordsSynced, expansionsSynced };
}

async function finalizeClusterSyncScope(sql, { clusterScope, resolvedEntries = [], touchedSlugs = [], effCountry, rateLimited = false } = {}) {
  const cid = clusterScope.clusterId;
  const wid = clusterScope.workspaceId;
  let clusterKeywordsSynced = 0;
  if (resolvedEntries.length > 0) {
    const wt = await persistTermKnowledgeWriteThrough(sql, resolvedEntries, { country: effCountry, workspaceId: wid, clusterId: cid });
    clusterKeywordsSynced = Number(wt.clusterKeywordsUpdated || 0);
  }
  const nowIso = new Date().toISOString();
  const touchedArr = Array.from(new Set((Array.isArray(touchedSlugs) ? touchedSlugs : []).map((s) => String(s || '').trim()).filter(Boolean))).sort();
  const touchedChunks = [];
  for (let i = 0; i < touchedArr.length; i += CLUSTER_SYNC_BATCH_SIZE) touchedChunks.push(touchedArr.slice(i, i + CLUSTER_SYNC_BATCH_SIZE));
  if (touchedChunks.length === 0) touchedChunks.push([]);
  const updatedByKey = new Map();
  for (let idx = 0; idx < touchedChunks.length; idx++) {
    const slugChunk = touchedChunks[idx];
    const isFinalPass = idx === touchedChunks.length - 1;
    const matchPredSql = isFinalPass
      ? sql`((${slugChunk.length > 0}::boolean AND nck.slug = ANY(${slugChunk}::text[])) OR nck.volume_error = TRUE
          OR COALESCE((nck.metadata->>'volume_enriched')::boolean, FALSE) = FALSE
          OR nck.interest_id IS DISTINCT FROM (CASE WHEN pit.mapped = TRUE AND pit.interest_id ~ '^[1-9][0-9]*$' THEN pit.interest_id ELSE NULL END)
          OR COALESCE((nck.metadata->>'has_taxonomy')::boolean, FALSE) IS DISTINCT FROM (pit.mapped = TRUE AND pit.interest_id ~ '^[1-9][0-9]*$'))`
      : sql`(nck.slug = ANY(${slugChunk}::text[]))`;
    const batchRows = await sql`
      UPDATE newborn_cluster_keywords nck
      SET interest_id = CASE WHEN pit.mapped = TRUE AND pit.interest_id ~ '^[1-9][0-9]*$' THEN pit.interest_id ELSE NULL END,
          idea_url = CASE WHEN pit.mapped = TRUE AND pit.interest_id ~ '^[1-9][0-9]*$' THEN COALESCE(pit.canonical_url, nck.idea_url) ELSE NULL END,
          volume_error = FALSE, volume_error_reason = NULL,
          metadata = (CASE WHEN pit.mapped = TRUE AND pit.interest_id ~ '^[1-9][0-9]*$' THEN COALESCE(nck.metadata, '{}'::jsonb) ELSE (COALESCE(nck.metadata, '{}'::jsonb) - 'volume') END)
            || jsonb_build_object('volume_enriched', TRUE, 'has_taxonomy', (pit.mapped = TRUE AND pit.interest_id ~ '^[1-9][0-9]*$'),
              'last_enriched_at', to_char(COALESCE(pit.updated_at, NOW()) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
            || CASE WHEN pit.mapped = TRUE AND pit.interest_id ~ '^[1-9][0-9]*$' AND pit.search_volume IS NOT NULL AND pit.search_volume > 0
                    THEN jsonb_build_object('volume', pit.search_volume) ELSE '{}'::jsonb END,
          updated_at = NOW()
      FROM pinterest_interest_taxonomy pit
      WHERE nck.cluster_id = ${cid}::bigint AND nck.workspace_id = ${wid}::int AND pit.country = ${effCountry} AND pit.slug = nck.slug AND ${matchPredSql}
      RETURNING nck.normalized_keyword, nck.interest_id, nck.sources, nck.weekly_change, nck.monthly_change,
                nck.yearly_change, nck.predicted_90d_growth, nck.predicted_peak_date, nck.sort_score, nck.metadata,
                CASE WHEN pit.mapped = TRUE AND pit.interest_id ~ '^[1-9][0-9]*$' THEN pit.search_volume ELSE NULL END AS pit_search_volume;`;
    for (const row of (Array.isArray(batchRows) ? batchRows : [])) {
      const nk = normalizeClusterTerm(row?.normalized_keyword);
      if (nk) updatedByKey.set(nk, row);
    }
  }
  const scoreUpdates = [];
  for (const [nk, row] of updatedByKey.entries()) {
    const meta = parseJsonObject(row.metadata, { fallback: {} });
    const nextScore = computeClusterKeywordScore({
      volume: row.pit_search_volume ?? meta.volume ?? null,
      weekly_change: row.weekly_change, monthly_change: row.monthly_change, yearly_change: row.yearly_change,
      sources: parseJsonArray(row.sources), interest_id: row.interest_id,
      has_taxonomy: meta.has_taxonomy === true || Boolean(normalizePinterestInterestId(row.interest_id)),
      has_prediction: meta.has_prediction, predicted_90d_growth: row.predicted_90d_growth,
      predicted_peak_date: row.predicted_peak_date, is_predicted_peak_rising: meta.is_predicted_peak_rising === true,
      metadata: meta
    });
    const prevScore = Number(row.sort_score);
    if (!Number.isFinite(prevScore) || Math.abs(nextScore - prevScore) >= 0.05) {
      scoreUpdates.push({ normalized_keyword: nk, sort_score: nextScore });
    }
  }
  scoreUpdates.sort((a, b) => (a.normalized_keyword < b.normalized_keyword ? -1 : a.normalized_keyword > b.normalized_keyword ? 1 : 0));
  for (let i = 0; i < scoreUpdates.length; i += CLUSTER_SYNC_BATCH_SIZE) {
    const scoreChunk = scoreUpdates.slice(i, i + CLUSTER_SYNC_BATCH_SIZE);
    await sql`
      WITH incoming AS (
        SELECT r.normalized_keyword, r.sort_score
        FROM jsonb_to_recordset(${jsonbParam(sql, scoreChunk)}) AS r(normalized_keyword text, sort_score double precision)
      )
      UPDATE newborn_cluster_keywords nck
      SET sort_score = inc.sort_score, updated_at = NOW()
      FROM incoming inc
      WHERE nck.cluster_id = ${cid}::bigint AND nck.workspace_id = ${wid}::int AND nck.normalized_keyword = inc.normalized_keyword;`;
  }

  const [clusterRows, counts, seedRows] = await Promise.all([
    sql`SELECT id, workspace_id, seed_keyword, idea_page, metadata FROM newborn_keyword_clusters WHERE id = ${cid}::bigint AND workspace_id = ${wid}::int LIMIT 1;`,
    getClusterKeywordCounts(sql, { clusterId: cid, workspaceId: wid, country: effCountry }),
    clusterScope.seedKeyword
      ? listClusterKeywordsForWork(sql, { clusterId: cid, workspaceId: wid, country: effCountry, keywordsFilter: [clusterScope.seedKeyword] })
      : Promise.resolve([])
  ]);
  const header = Array.isArray(clusterRows) ? clusterRows[0] : null;
  if (header) {
    const seedTerm = normalizeClusterTerm(header.seed_keyword);
    const seedRow = seedRows.find((r) => normalizeClusterTerm(r.keyword) === seedTerm) || null;
    const syncedIdea = sanitizeForJsonb(syncSeedIdeaPageFromCanonicalRow(header.idea_page, seedTerm, seedRow));
    const updatedMeta = sanitizeForJsonb({
      ...(header.metadata && typeof header.metadata === 'object' ? header.metadata : {}),
      remaining_unenriched_count: counts.remaining, failed_volume_count: counts.failed,
      unattempted_volume_count: counts.unattempted, last_batch_rate_limited: Boolean(rateLimited),
      last_enriched_at: counts.last_enriched_at || nowIso
    });
    await sql`UPDATE newborn_keyword_clusters SET idea_page = ${jsonbParam(sql, syncedIdea)}, keyword_count = GREATEST(keyword_count, ${counts.total}),
        enriched_count = ${counts.enriched}, metadata = ${jsonbParam(sql, updatedMeta)}, updated_at = NOW()
      WHERE id = ${cid}::bigint AND workspace_id = ${wid}::int;`;
  }
  return { clusterKeywordsSynced, counts };
}

/** Stage-2 finalizer: 1 consolidated set-based domain back-sync + true folder/cluster summary stamping. */
export async function finalizeTaxonomyHarvest(sql, {
  slugs = [], mode = 'scheduled_due', workspaceId = null, folderId = null, keywordId = null, clusterId = null,
  country = '', processed = null, transientErrors = 0, rateLimited = false, batchSize = 500,
  autoResume = false, maxAutoResumes = DEFAULT_MAX_TAXONOMY_AUTO_RESUMES,
  triggerSource = '', stage1Result = '', softWallClockHit = false, aborted = false, logger = console
} = {}) {
  const explicitCountry = String(country || '').trim();
  const { scopes } = await resolveHarvestScopes(sql, { mode, workspaceId, folderId, keywordId, clusterId, country: explicitCountry });
  const clusterScopes = scopes.filter((sc) => sc.kind === 'cluster' && sc.clusterId);
  const effCountry = normalizeHarvestCountry(explicitCountry || clusterScopes[0]?.country || 'US');
  const termsBySlug = new Map();
  const uniqueSlugsSet = new Set();
  for (const rawItem of (Array.isArray(slugs) ? slugs : [])) {
    const slug = String(typeof rawItem === 'string' ? rawItem : (rawItem?.slug ?? '')).trim();
    if (!slug) continue;
    uniqueSlugsSet.add(slug);
    const rawTerm = typeof rawItem === 'object' && rawItem !== null ? String(rawItem.term ?? rawItem.normalizedKeyword ?? '').trim() : '';
    if (rawTerm) {
      if (!termsBySlug.has(slug)) termsBySlug.set(slug, new Set());
      termsBySlug.get(slug).add(rawTerm);
    }
  }
  const uniqueSlugs = Array.from(uniqueSlugsSet);
  let [keywordsSynced, expansionsSynced, clusterKeywordsSynced] = [0, 0, 0];
  const safeChunk = Math.max(1, Math.min(500, Math.trunc(Number(batchSize) || 500)));
  const resolvedEntries = [];

  if (uniqueSlugs.length > 0) {
    const mappedItems = [];
    for (let i = 0; i < uniqueSlugs.length; i += safeChunk) {
      const entries = await getInterestTaxonomyCacheEntries(sql, uniqueSlugs.slice(i, i + safeChunk), { country: effCountry });
      for (const [slug, entry] of entries.entries()) {
        if (!entry?.hit || !entry.payload) continue;
        const origTerms = termsBySlug.has(slug) ? Array.from(termsBySlug.get(slug)) : [entry.payload.name || slug];
        for (const origTerm of origTerms) {
          resolvedEntries.push({ ...entry.payload, slug, keyword: origTerm });
        }
        if (entry.payload.mapped === false || !normalizePinterestInterestId(entry.payload.interest_id ?? entry.payload.id)) continue;
        mappedItems.push({ slug, term: origTerms[0] || entry.payload.name || slug, mappedData: entry.payload, workspaceId });
      }
    }
    if (mappedItems.length > 0) {
      const synced = await flushDomainSyncItems(sql, mappedItems, { batchSize: safeChunk, workspaceId });
      keywordsSynced = synced.keywordsSynced;
      expansionsSynced = synced.expansionsSynced;
    }
  }
  keywordsSynced += await reconcileTrackedKeywordsFromTaxonomy(sql, { country: effCountry });
  for (const cs of clusterScopes) {
    try {
      const cRes = await finalizeClusterSyncScope(sql, {
        clusterScope: cs, resolvedEntries, touchedSlugs: uniqueSlugs, effCountry: cs.country || effCountry, rateLimited
      });
      clusterKeywordsSynced += cRes.clusterKeywordsSynced;
    } catch (err) {
      if (isPgProgrammingError(err) || isStatementTimeoutError(err)) throw err;
      logger?.warn?.(`[taxonomy-harvester] finalize cluster_sync failed (${cs.clusterId}):`, redactSecrets(err?.message || String(err)));
    }
  }

  const campaignScopes = scopes.filter((sc) => sc.kind === 'campaign' && sc.folderId);
  const isSingleFolderScope = campaignScopes.length === 1 && Boolean(folderId);
  const folderTotals = [];
  let foldersStamped = 0;
  for (const s of campaignScopes) {
    try {
      const totals = await queryFolderTaxonomyTotals(sql, { workspaceId: s.workspaceId, folderId: s.folderId, includeRelated: s.includeRelated, country: s.country || effCountry });
      const folderProcessed = (isSingleFolderScope && processed !== null && processed !== undefined)
        ? Number(processed)
        : (totals.mapped + totals.standalone + totals.unmapped);
      await stampFolderTaxonomySyncMetadata(sql, {
        workspaceId: s.workspaceId, folderId: s.folderId,
        summary: {
          total: totals.total, processed: folderProcessed, mapped: totals.mapped, standalone: totals.standalone,
          unmapped: totals.unmapped, pending: totals.pending, transient_errors: Number(transientErrors || 0), rate_limited: Boolean(rateLimited)
        }
      });
      foldersStamped += 1;
      folderTotals.push({ folder_id: s.folderId, workspace_id: s.workspaceId, ...totals });
    } catch (err) {
      if (isPgProgrammingError(err) || isStatementTimeoutError(err)) throw err;
      logger?.warn?.(`[taxonomy-harvester] finalize folder stamp failed (${s.folderId}):`, redactSecrets(err?.message || String(err)));
    }
  }
  let autoResumeResult = null;
  if (autoResume) {
    try {
      autoResumeResult = await evaluateTaxonomyAutoResume(sql, {
        slugs: uniqueSlugs, mode, workspaceId, folderId, keywordId, clusterId, country: effCountry,
        rateLimited, triggerSource, stage1Result, softWallClockHit, aborted, maxResumes: maxAutoResumes
      });
    } catch (err) {
      if (isFatalPgSqlError(err) || isPgProgrammingError(err) || isStatementTimeoutError(err)) throw err;
      logger?.warn?.('[taxonomy-harvester] auto-resume evaluation failed (non-fatal):', redactSecrets(err?.message || String(err)));
    }
  }
  invalidateTaxonomyCache(workspaceId, { folderId, keywordId });
  return {
    slugs_checked: uniqueSlugs.length, keywords_synced: keywordsSynced, expansions_synced: expansionsSynced,
    cluster_keywords_synced: clusterKeywordsSynced, folders_stamped: foldersStamped, folder_totals: folderTotals,
    ...(autoResumeResult ? { auto_resume: autoResumeResult } : {})
  };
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
  const targetUrl = `${baseUrl}/api/cache/invalidate`;
  try { assertSafeAuthenticatedUrl(targetUrl, { label: 'APP_PUBLIC_URL' }); } catch (err) {
    logger?.warn?.('[taxonomy-harvester] Refusing insecure VPS cache invalidate URL:', redactSecrets(err?.message || String(err)));
    return { ok: false, skipped: false, status: 0, reason: 'insecure_callback_url' };
  }
  const parsedWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const parsedFid = Number.isInteger(Number(folderId)) && Number(folderId) > 0 ? Number(folderId) : null;
  const primaryScope = String(scope || 'taxonomy').trim() || 'taxonomy';
  const rawScopes = Array.isArray(scopes) && scopes.length > 0 ? scopes : TAXONOMY_HARVESTER_INVALIDATE_SCOPES;
  const effectiveScopes = Array.from(new Set([primaryScope, ...rawScopes].map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)));
  const payload = {
    scope: primaryScope, scopes: effectiveScopes, event,
    workspace_id: parsedWid !== null ? parsedWid : 'all',
    ...(parsedFid !== null ? { folder_id: parsedFid } : {})
  };
  let lastStatus = 0;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetchImpl(targetUrl, {
        method: 'POST', headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload), redirect: 'error', signal: AbortSignal.timeout(25_000)
      });
      lastStatus = Number(res?.status || 0);
      await cancelResponseBody(res);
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
