/**
 * scripts/lib/keyword-velocity-db.mjs
 *
 * Phase 1A SERP Orchestration Helpers & Top-N Inheritance:
 * - `classifyFatalSerpSqlError`, `stampPhase1ABarrierToken`
 * - `resolveKeywordMaxSerpTopN` (`COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 20)`)
 * - `syncKeywordTopNIntoCampaigns`, `resolveSerpCookieForKeyword`, `runPhase1ASerpHarvestForKeyword`
 */

import {
  withDbRetry,
  runInTx,
  isTransientPgConnectionError,
  isStatementTimeoutError
} from '../../src/db/client.mjs';
import { crawlKeywordSERP } from '../../src/modules/keywords/service.mjs';
import { DEFAULT_WORKSPACE_ID, resolveActivePinterestCookie } from '../../src/modules/workspaces/context.mjs';
import { activeSerpCampaignFilterSql } from '../../src/lib/sql-guards.mjs';

export {
  fetchCampaignTrackedPinsForWorker,
  fetchWatchlistPinsForWorker,
  fetchNewbornInboxPinsForWorker
} from './keyword-velocity-pools.mjs';

export function classifyFatalSerpSqlError(err) {
  if (isTransientPgConnectionError(err) || isStatementTimeoutError(err)) {
    return false;
  }
  const sqlState = String(err?.code || '');
  return /^(22|42|23)/.test(sqlState) || /jsonb_to_recordset|syntax error|column .* does not exist/i.test(String(err?.message || ''));
}

export async function stampPhase1ABarrierToken(sql, kid, token, leaseToken) {
  const barrierSql = sql?.noRetry || sql;
  await withDbRetry(() => barrierSql`
    UPDATE tracked_keywords
    SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{phase1a_completed_token}', to_jsonb(${token}::text)),
        updated_at = NOW(),
        crawl_lease_token = CASE WHEN crawl_lease_token = ${leaseToken}::uuid THEN NULL ELSE crawl_lease_token END,
        crawl_lease_until = CASE WHEN crawl_lease_token = ${leaseToken}::uuid THEN NULL ELSE crawl_lease_until END
    WHERE id = ${kid};
  `, { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 2000 });
}

/**
 * Resolves dynamic Daily Pulse SERP fetch depth for a keyword via
 * `MAX(COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 20))`
 * across all active SERP campaigns containing it, clamped strictly within `[5, 100]`.
 */
export async function resolveKeywordMaxSerpTopN(targetSql, keywordId, { min = 5, max = 100 } = {}) {
  const kid = Number(keywordId);
  if (!targetSql || typeof targetSql !== 'function' || !kid) return null;
  const lo = Math.max(1, Number(min) || 5);
  const hi = Math.max(lo, Number(max) || 100);
  const rows = await targetSql`
    SELECT MAX(COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 20))::int AS max_top_n
    FROM keyword_folder_items kfi
    JOIN keyword_folders kf ON kf.id = kfi.folder_id
    LEFT JOIN workspace_settings ws ON ws.workspace_id = COALESCE(kf.workspace_id, 1)
    WHERE kfi.keyword_id = ${kid}
      AND ${activeSerpCampaignFilterSql(targetSql, 'kf')};
  `;
  const raw = rows?.[0]?.max_top_n;
  if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) {
    return null;
  }
  return Math.min(hi, Math.max(lo, Math.round(Number(raw))));
}

/**
 * After Daily Pulse harvests SERP positions for a keyword, syncs each active SERP
 * campaign's inherited Top `serp_top_n` active SERP pins into `campaign_tracked_pins`
 * (`source_type = 'search'`).
 */
async function syncKeywordTopNIntoCampaigns(targetSql, keywordId) {
  const kid = Number(keywordId);
  if (!targetSql || typeof targetSql !== 'function' || !kid) {
    return { campaigns: 0, synced: 0 };
  }
  const campaigns = await targetSql`
    SELECT
      kf.id AS folder_id,
      COALESCE(kf.workspace_id, 1)::int AS workspace_id,
      LEAST(100, GREATEST(5, COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 20)))::int AS serp_top_n
    FROM keyword_folder_items kfi
    JOIN keyword_folders kf ON kf.id = kfi.folder_id
    LEFT JOIN workspace_settings ws ON ws.workspace_id = COALESCE(kf.workspace_id, 1)
    WHERE kfi.keyword_id = ${kid}
      AND ${activeSerpCampaignFilterSql(targetSql, 'kf')}
    ORDER BY kf.id ASC;
  `;
  if (!Array.isArray(campaigns) || campaigns.length === 0) {
    return { campaigns: 0, synced: 0 };
  }
  let totalSynced = 0;
  const sourceRef = `kw:${kid}`;
  const [kwMeta] = await targetSql`
    SELECT keyword FROM tracked_keywords WHERE id = ${kid} LIMIT 1;
  `;
  const kwTerm = kwMeta?.keyword ? String(kwMeta.keyword).trim() : null;
  for (const c of campaigns) {
    const fid = Number(c.folder_id);
    const wid = Number(c.workspace_id) || 1;
    const topN = Math.min(100, Math.max(5, Math.round(Number(c.serp_top_n || 20))));
    const inserted = await runInTx(targetSql, async (tx) => {
      if (typeof targetSql.begin === 'function') {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`sync_kw_topn_${fid}`}));`;
      }
      const rows = await tx`
        WITH top_pins AS (
          SELECT ksp.pin_id, ksp.rank_position
          FROM keyword_serp_positions ksp
          WHERE ksp.keyword_id = ${kid}
            AND ksp.is_displaced = FALSE
            AND ksp.rank_position IS NOT NULL
            AND ksp.rank_position >= 1
            AND ksp.pin_id IS NOT NULL
            AND ksp.pin_id <> ''
          ORDER BY ksp.rank_position ASC, ksp.pin_id ASC
          LIMIT ${topN}
        )
        INSERT INTO campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, source_ref, seed_query, is_active, added_at)
        SELECT ${fid}, ${wid}, tp.pin_id, 'search', ${sourceRef}, ${kwTerm}, TRUE, NOW()
        FROM top_pins tp
        WHERE tp.rank_position <= ${topN}
        ORDER BY tp.pin_id ASC
        ON CONFLICT (folder_id, pin_id, source_type) DO UPDATE SET
          is_active = TRUE,
          source_ref = EXCLUDED.source_ref,
          seed_query = COALESCE(NULLIF(EXCLUDED.seed_query, ''), campaign_tracked_pins.seed_query)
        WHERE campaign_tracked_pins.is_active IS DISTINCT FROM TRUE
           OR campaign_tracked_pins.source_ref IS DISTINCT FROM EXCLUDED.source_ref
           OR campaign_tracked_pins.seed_query IS DISTINCT FROM EXCLUDED.seed_query
        RETURNING pin_id;
      `;
      await tx`
        UPDATE campaign_tracked_pins ctp
        SET is_active = FALSE
        WHERE ctp.folder_id = ${fid}
          AND ctp.workspace_id = ${wid}
          AND ctp.source_type = 'search'
          AND (ctp.source_ref = ${sourceRef} OR ctp.source_ref IS NULL)
          AND ctp.is_active = TRUE
          AND NOT EXISTS (
            SELECT 1
            FROM keyword_folder_items kfi
            JOIN keyword_serp_positions ksp
              ON ksp.keyword_id = kfi.keyword_id
             AND ksp.pin_id = ctp.pin_id
            WHERE kfi.folder_id = ${fid}
              AND ksp.is_displaced = FALSE
              AND ksp.rank_position IS NOT NULL
              AND ksp.rank_position >= 1
              AND ksp.rank_position <= ${topN}
          );
      `;
      return rows;
    });
    totalSynced += Array.isArray(inserted) ? inserted.length : 0;
  }
  return { campaigns: campaigns.length, synced: totalSynced };
}

/**
 * Resolves the Zone A cookie strictly per workspace for a keyword SERP harvest.
 * Keywords belonging ONLY to Workspace 2+ NEVER fall back to Workspace 1 / global `PINTEREST_COOKIE`.
 */
export async function resolveSerpCookieForKeyword(
  targetSql,
  keywordId,
  { defaultCookie = null, explicitFolderId = null, explicitWorkspaceId = null, cookieCache = null } = {}
) {
  const kid = Number(keywordId);
  const fid = Number(explicitFolderId);
  const widExplicit = Number.isInteger(Number(explicitWorkspaceId)) && Number(explicitWorkspaceId) > 0
    ? Number(explicitWorkspaceId)
    : null;
  const cache = cookieCache instanceof Map ? cookieCache : new Map();

  let workspaceIds = widExplicit !== null ? [widExplicit] : [];
  if (workspaceIds.length === 0 && targetSql && typeof targetSql === 'function') {
    if (Number.isInteger(fid) && fid > 0) {
      const rows = await targetSql`
        SELECT COALESCE(workspace_id, 1)::int AS workspace_id
        FROM keyword_folders
        WHERE id = ${fid}
        LIMIT 1;
      `;
      workspaceIds = (rows || []).map((r) => Number(r.workspace_id)).filter((n) => Number.isInteger(n) && n > 0);
    } else if (Number.isInteger(kid) && kid > 0) {
      const rows = await targetSql`
        SELECT DISTINCT COALESCE(kf.workspace_id, 1)::int AS workspace_id
        FROM keyword_folder_items kfi
        JOIN keyword_folders kf ON kf.id = kfi.folder_id
        WHERE kfi.keyword_id = ${kid}
        ORDER BY workspace_id ASC;
      `;
      workspaceIds = (rows || []).map((r) => Number(r.workspace_id)).filter((n) => Number.isInteger(n) && n > 0);
    }
  }

  const isWs2PlusOnly = workspaceIds.length > 0 && !workspaceIds.includes(DEFAULT_WORKSPACE_ID);
  const targetWorkspaceId = isWs2PlusOnly ? workspaceIds[0] : DEFAULT_WORKSPACE_ID;

  if (cache.has(targetWorkspaceId)) {
    return cache.get(targetWorkspaceId);
  }

  const resolved = (targetSql && typeof targetSql === 'function')
    ? await resolveActivePinterestCookie(targetSql, {
        workspaceId: targetWorkspaceId,
        env: typeof process !== 'undefined' ? process.env : null,
        runtimeCookie: isWs2PlusOnly ? '' : (defaultCookie || '')
      }).catch(() => ({ rawCookie: '' }))
    : { rawCookie: isWs2PlusOnly ? '' : (defaultCookie || '') };
  const finalCookie = String(resolved?.rawCookie || '').trim();

  const result = {
    cookie: finalCookie || '',
    workspaceId: targetWorkspaceId,
    disableGlobalCookieFallback: isWs2PlusOnly
  };
  cache.set(targetWorkspaceId, result);
  return result;
}

/**
 * Shared Phase 1A SERP harvest + Top-N campaign sync executor across Modes A, B, and C.
 */
export async function runPhase1ASerpHarvestForKeyword(
  targetSql,
  keywordId,
  {
    cookie = null,
    explicitMaxSerpPins = null,
    leaseToken = null,
    crawlFn = crawlKeywordSERP,
    explicitFolderId = null,
    explicitWorkspaceId = null,
    cookieCache = null,
    resolveWorkspaceCookie = false
  } = {}
) {
  const dynamicMaxTopN = explicitMaxSerpPins === null
    ? await resolveKeywordMaxSerpTopN(targetSql, keywordId, { min: 5, max: 100 }).catch(() => null)
    : null;
  const resolvedSerpQuota = explicitMaxSerpPins !== null ? explicitMaxSerpPins : dynamicMaxTopN;
  const cookieResolution = resolveWorkspaceCookie
    ? await resolveSerpCookieForKeyword(targetSql, keywordId, {
        defaultCookie: cookie,
        explicitFolderId,
        explicitWorkspaceId,
        cookieCache
      })
    : { cookie, disableGlobalCookieFallback: false };
  const crawlRes = await crawlFn(targetSql, keywordId, {
    cookie: cookieResolution.cookie,
    ...(cookieResolution.disableGlobalCookieFallback ? { disableGlobalCookieFallback: true } : {}),
    ...(resolvedSerpQuota !== null ? { max_serp_pins: resolvedSerpQuota } : {}),
    skip_top_enrich: true,
    force: true,
    ...(leaseToken ? { lease_token: leaseToken } : {})
  });
  let syncRes = { campaigns: 0, synced: 0 };
  let syncWarning = null;
  try {
    syncRes = await syncKeywordTopNIntoCampaigns(targetSql, keywordId);
  } catch (syncErr) {
    syncWarning = syncErr?.message || String(syncErr);
  }
  return {
    crawlRes,
    dynamicMaxTopN,
    resolvedSerpQuota,
    syncRes,
    syncWarning
  };
}
