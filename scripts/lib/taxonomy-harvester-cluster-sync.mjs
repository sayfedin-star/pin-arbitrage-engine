/**
 * scripts/lib/taxonomy-harvester-cluster-sync.mjs
 *
 * Stage-2 `cluster_sync` back-sync helper extracted from `taxonomy-harvester-sync.mjs`
 * (`<= 120 NL`, 0 SCCs, zero hardcoded `'US'`).
 */

import { jsonbParam } from '../../src/db/client.mjs';
import { normalizePinterestInterestId } from '../../src/domain/interest-slug.mjs';
import { parseJsonArray, parseJsonObject, sanitizeForJsonb } from '../../src/utils.mjs';
import { persistTermKnowledgeWriteThrough } from '../../src/modules/keywords/taxonomy-knowledge-ssot.mjs';
import { computeClusterKeywordScore } from '../../src/modules/newborn/cluster-score-ssot.mjs';
import { getClusterKeywordCounts, listClusterKeywordsForWork } from '../../src/modules/newborn/cluster-keywords-repo.mjs';
import { normalizeClusterTerm, syncSeedIdeaPageFromCanonicalRow } from '../../src/modules/newborn/cluster-builder-scoring.mjs';

const CLUSTER_SYNC_BATCH_SIZE = 500;

export async function finalizeClusterSyncScope(sql, {
  clusterScope,
  resolvedEntries = [],
  touchedSlugs = [],
  effCountry,
  rateLimited = false
} = {}) {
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
