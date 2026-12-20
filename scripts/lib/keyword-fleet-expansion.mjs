/**
 * scripts/lib/keyword-fleet-expansion.mjs
 *
 * Stage 0 Zero-Cookie 4-Source Keyword Expansion Runner (`< 160 LOC`).
 * Runs bounded `Semaphore(3)` fan-out across Typeahead (`AdvancedTypeaheadResource`),
 * Interest (`InterestResource` `seo_related_objects` + `ideas_pivots`), and Pinterest Trends
 * (`trends_cache` + `keyword_expansions`) on GitHub Actions runners (zero VPS egress).
 */

import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { Semaphore, parseJsonObject } from '../../src/utils.mjs';
import { activeCampaignFolderFilterSql } from '../../src/lib/sql-guards.mjs';
import { fetchKeywordTypeahead } from '../../src/modules/keywords/typeahead.mjs';
import {
  normalizeTrendCountry,
  fetchPinterestInterestVolume,
  fetchPinterestTrends
} from '../../src/modules/keywords/trends-service.mjs';
import {
  persistTypeaheadExpansions,
  persistInterestExpansions
} from '../../src/modules/keywords/expansion-engine.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { redactKeyword, redactText } from '../../src/lib/ci-redaction.mjs';
import { runSettledFatalSafe } from './fleet-runner.mjs';
import { shouldExpandKeywordRow } from './keyword-fleet-dispatch-config.mjs';

async function runStage0KeywordExpansions(
  sql,
  { keywords = [], workspaceId = null, folderId = null, clusterId = null, country = 'US', force = false } = {}
) {
  const wid = Number.isSafeInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const fid = folderId !== null && folderId !== undefined && Number(folderId) > 0 ? Number(folderId) : null;
  const cid = clusterId !== null && clusterId !== undefined && Number(clusterId) > 0 ? Number(clusterId) : null;
  const safeCountry = normalizeTrendCountry(country, { defaultCountry: 'US' }) || 'US';

  const summary = {
    enabled: true,
    typeahead_upserted: 0,
    interest_upserted: 0,
    trends_fetched: 0,
    trends_upserted: 0,
    total_upserted: 0,
    errors: []
  };

  if (!sql || typeof sql !== 'function' || wid === null) return summary;

  const cleanTargets = [];
  const seen = new Set();
  for (const raw of (Array.isArray(keywords) ? keywords : [])) {
    const kwText = String(typeof raw === 'string' ? raw : (raw?.keyword || '')).trim().toLowerCase();
    if (kwText.length < 2 || seen.has(kwText)) continue;
    seen.add(kwText);
    const idNum = typeof raw === 'object' && raw?.id != null && Number(raw.id) > 0 ? Number(raw.id) : null;
    cleanTargets.push({ id: idNum, keyword: kwText });
  }
  if (cleanTargets.length === 0) return summary;

  const sem = new Semaphore(3);
  await runSettledFatalSafe(cleanTargets.map((kw) => sem.run(async () => {
    try {
      const taRes = await fetchKeywordTypeahead(kw.keyword);
      if (taRes?.success && Array.isArray(taRes.suggestions) && taRes.suggestions.length > 0) {
        const up = await persistTypeaheadExpansions(sql, {
          workspaceId: wid,
          folderId: fid,
          seedKeywordId: kw.id,
          seedTerm: kw.keyword,
          suggestions: taRes.suggestions,
          country: safeCountry
        });
        summary.typeahead_upserted += Number(up?.upserted_count || 0);
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      summary.errors.push(`typeahead:${redactKeyword(kw.keyword, { id: kw.id })}:${redactSecrets(redactText(err?.message || String(err), { keywords: [kw.keyword] }))}`);
    }

    try {
      const intRes = await fetchPinterestInterestVolume(kw.keyword, {
        sql,
        workspaceId: wid,
        folderId: fid,
        ...(cid !== null ? { clusterId: cid } : {}),
        seedKeywordId: kw.id,
        country: safeCountry,
        persistExpansions: false
      });
      if (
        intRes &&
        (Array.isArray(intRes.seo_related_objects) ||
          Array.isArray(intRes.seo_related_interests) ||
          Array.isArray(intRes.ideas_pivots))
      ) {
        const up = await persistInterestExpansions(sql, {
          workspaceId: wid,
          folderId: fid,
          ...(cid !== null ? { clusterId: cid } : {}),
          seedKeywordId: kw.id,
          seedTerm: kw.keyword,
          relatedInterests: intRes.seo_related_objects || intRes.seo_related_interests || [],
          ideasPivots: (intRes.ideas_pivots || []).map((p) => ({
            name: p.full_name || p.label,
            id: p.id,
            url: p.url
          })),
          country: safeCountry
        });
        summary.interest_upserted += Number(up?.upserted_count || 0);
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      summary.errors.push(`interest:${redactKeyword(kw.keyword, { id: kw.id })}:${redactSecrets(redactText(err?.message || String(err), { keywords: [kw.keyword] }))}`);
    }

    try {
      const trRes = await fetchPinterestTrends(kw.keyword, safeCountry, Boolean(force), {
        sql,
        workspaceId: wid,
        folderId: fid,
        seedKeywordId: kw.id,
        includeCollage: true
      });
      if (trRes?.success) {
        summary.trends_fetched += 1;
        summary.trends_upserted += Number(trRes.expansions_upserted || 0);
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
      summary.errors.push(`trends:${redactKeyword(kw.keyword, { id: kw.id })}:${redactSecrets(redactText(err?.message || String(err), { keywords: [kw.keyword] }))}`);
    }
  })));

  summary.total_upserted = summary.typeahead_upserted + summary.interest_upserted + summary.trends_upserted;
  return summary;
}

/**
 * Resolves and executes a Stage-1 worker's independently partitioned expansion-keyword slice
 * (either explicit `expansionKeywordIds` or compact PG16 `ROW_NUMBER()` modulo slice).
 */
export async function runStage1ExpansionSlice(sql, {
  expansionKeywordIds = [],
  expansionKeywords = null,
  workspaceId = null,
  folderId = null,
  country = '',
  compactMode = false,
  intakeBatchId = '',
  scopedTerms = [],
  workerIndex = 0,
  workerTotal = 1,
  force = false,
  signal = null
} = {}) {
  if (signal?.aborted || !sql || typeof sql !== 'function') return null;
  const wid = Number.isSafeInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  if (wid === null) return null;
  const fid = folderId !== null && folderId !== undefined && Number(folderId) > 0 ? Number(folderId) : null;
  const safeTotal = Math.max(1, Math.trunc(Number(workerTotal) || 1));
  const safeIndex = Math.max(0, Math.min(safeTotal - 1, Math.trunc(Number(workerIndex) || 0)));
  const cleanBatchId = String(intakeBatchId || '').trim();
  const cleanScopedTerms = Array.isArray(scopedTerms)
    ? Array.from(new Set(scopedTerms.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean)))
    : [];

  let targetRows = [];
  if (Array.isArray(expansionKeywords) && expansionKeywords.length > 0) {
    targetRows = expansionKeywords;
  } else if (Array.isArray(expansionKeywordIds) && expansionKeywordIds.length > 0) {
    const cleanIds = Array.from(new Set(
      expansionKeywordIds.map((id) => Number(id)).filter((n) => Number.isInteger(n) && n > 0)
    ));
    if (cleanIds.length > 0) {
      targetRows = await sql`
        SELECT tk.id, tk.keyword, tk.metadata, wk.metadata AS wk_metadata
        FROM tracked_keywords tk
        LEFT JOIN workspace_keywords wk ON wk.workspace_id = ${wid} AND wk.keyword_id = tk.id
        WHERE tk.id = ANY(${cleanIds}::int[])
        ORDER BY tk.id ASC;
      `;
    }
  } else if (compactMode) {
    const folderExpansionGuardSql = fid !== null
      ? sql`EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_f
          JOIN keyword_folders kf_f ON kf_f.id = kfi_f.folder_id
          WHERE kfi_f.folder_id = ${fid}
            AND kfi_f.workspace_id = ${wid}
            AND kf_f.workspace_id = ${wid}
            AND kfi_f.keyword_id = tk.id
            AND kfi_f.is_active = TRUE
            AND ${activeCampaignFolderFilterSql(sql, 'kf_f')}
        )`
      : sql`(
          NOT EXISTS (
            SELECT 1 FROM keyword_folder_items kfi_l
            JOIN keyword_folders kf_l ON kf_l.id = kfi_l.folder_id
            WHERE kfi_l.keyword_id = tk.id
              AND kf_l.workspace_id = ${wid}
          )
          OR EXISTS (
            SELECT 1 FROM keyword_folder_items kfi_a
            JOIN keyword_folders kf_a ON kf_a.id = kfi_a.folder_id
            WHERE kfi_a.keyword_id = tk.id
              AND kf_a.workspace_id = ${wid}
              AND kfi_a.is_active = TRUE
              AND ${activeCampaignFolderFilterSql(sql, 'kf_a')}
          )
        )`;
    if (cleanBatchId) {
      targetRows = await sql`
        WITH ordered_exp AS (
          SELECT
            tk.id, tk.keyword, tk.metadata, wk.metadata AS wk_metadata,
            (ROW_NUMBER() OVER (ORDER BY tk.id ASC) - 1) AS row_idx
          FROM workspace_keywords wk
          JOIN tracked_keywords tk ON tk.id = wk.keyword_id
          WHERE wk.workspace_id = ${wid}
            AND wk.is_active = TRUE
            AND (
              wk.metadata->>'intake_batch_id' = ${cleanBatchId}
              OR (jsonb_typeof(wk.metadata->'intake_batches') = 'object' AND wk.metadata->'intake_batches' ? ${cleanBatchId})
            )
            AND ${folderExpansionGuardSql}
        )
        SELECT id, keyword, metadata, wk_metadata
        FROM ordered_exp
        WHERE (row_idx % ${safeTotal}) = ${safeIndex}
        ORDER BY id ASC;
      `;
    } else if (cleanScopedTerms.length > 0) {
      targetRows = await sql`
        WITH ordered_exp AS (
          SELECT
            tk.id, tk.keyword, tk.metadata, wk.metadata AS wk_metadata,
            (ROW_NUMBER() OVER (ORDER BY tk.id ASC) - 1) AS row_idx
          FROM workspace_keywords wk
          JOIN tracked_keywords tk ON tk.id = wk.keyword_id
          WHERE wk.workspace_id = ${wid}
            AND wk.is_active = TRUE
            AND LOWER(tk.keyword) = ANY(${cleanScopedTerms})
            AND ${folderExpansionGuardSql}
        )
        SELECT id, keyword, metadata, wk_metadata
        FROM ordered_exp
        WHERE (row_idx % ${safeTotal}) = ${safeIndex}
        ORDER BY id ASC;
      `;
    } else if (fid !== null) {
      targetRows = await sql`
        WITH ordered_exp AS (
          SELECT
            tk.id, tk.keyword, tk.metadata, wk.metadata AS wk_metadata,
            (ROW_NUMBER() OVER (ORDER BY tk.id ASC) - 1) AS row_idx
          FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          JOIN workspace_keywords wk
            ON wk.workspace_id = kfi.workspace_id
           AND wk.keyword_id = kfi.keyword_id
          JOIN tracked_keywords tk ON tk.id = kfi.keyword_id
          WHERE kfi.folder_id = ${fid}
            AND kfi.workspace_id = ${wid}
            AND kf.workspace_id = ${wid}
            AND kfi.is_active = TRUE
            AND wk.is_active = TRUE
            AND ${activeCampaignFolderFilterSql(sql, 'kf')}
        )
        SELECT id, keyword, metadata, wk_metadata
        FROM ordered_exp
        WHERE (row_idx % ${safeTotal}) = ${safeIndex}
        ORDER BY id ASC;
      `;
    }
  }

  if (!Array.isArray(targetRows) || targetRows.length === 0) return null;
  targetRows = targetRows.filter((row) => shouldExpandKeywordRow(row, {
    env: typeof process !== 'undefined' ? process.env : {},
    effectiveWid: wid,
    intakeBatchId: cleanBatchId
  }));
  if (targetRows.length === 0) return null;

  const explicitCountry = String(country || '').trim().toUpperCase();
  const widKey = `intake_ws_${wid}`;
  const metaCountry = targetRows
    .map((row) => parseJsonObject(row?.metadata, { fallback: {}, unwrapDoubleEncoded: true })?.[widKey])
    .map((m) => String(m?.country ?? '').trim().toUpperCase())
    .find((c) => /^[A-Z]{2}$/.test(c));
  const resolvedCountry = (/^[A-Z]{2}$/.test(explicitCountry) ? explicitCountry : '') || metaCountry || 'US';

  return await runStage0KeywordExpansions(sql, {
    keywords: targetRows,
    workspaceId: wid,
    folderId: fid,
    country: resolvedCountry,
    force
  });
}
