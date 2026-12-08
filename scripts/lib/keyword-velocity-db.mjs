/**
 * scripts/lib/keyword-velocity-db.mjs
 *
 * Phase 1A SERP Orchestration Helpers & Top-N Inheritance:
 * - `classifyFatalSerpSqlError`, `stampPhase1ABarrierToken`
 * - `resolveKeywordMaxSerpTopN` (`COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)`)
 * - `syncKeywordTopNIntoCampaigns`, `resolveSerpCookieForKeyword`, `runPhase1ASerpHarvestForKeyword`
 */

import {
  jsonbParam,
  withDbRetry,
  runInTx,
  isTransientPgConnectionError,
  isStatementTimeoutError
} from '../../src/db/client.mjs';
import { crawlKeywordSERP } from '../../src/modules/keywords/service.mjs';
import { fetchSerpSearchPages } from '../../src/modules/keywords/serp-crawler-fetch.mjs';
import { getWorkspaceSettingsBundle } from '../../src/modules/workspaces/context.mjs';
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

export async function stampPhase1ABarrierToken(sql, kid, token, leaseToken, workspaceId = null) {
  const barrierSql = sql?.noRetry || sql;
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const cleanToken = String(token || 'default').trim() || 'default';
  const nowIso = new Date().toISOString();
  const entryPatch = { [cleanToken]: { completed_at: nowIso } };
  await withDbRetry(async () => {
    await barrierSql`
      UPDATE tracked_keywords
      SET metadata = jsonb_set(
            (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END),
            '{phase1a_runs}',
            COALESCE(
              (
                SELECT jsonb_object_agg(k, v)
                FROM jsonb_each(
                  CASE WHEN jsonb_typeof(metadata->'phase1a_runs') = 'object' THEN metadata->'phase1a_runs' ELSE '{}'::jsonb END
                ) AS e(k, v)
                WHERE k <> ${cleanToken}
                  AND jsonb_typeof(v) = 'object'
                  AND (v->>'completed_at') ~ '^\\d{4}-\\d{2}-\\d{2}T'
                  AND (v->>'completed_at')::timestamptz >= NOW() - INTERVAL '24 hours'
              ),
              '{}'::jsonb
            ) || ${jsonbParam(barrierSql, entryPatch)},
            true
          ),
          updated_at = NOW()
      WHERE id = ${kid};
    `;
    await barrierSql`
      UPDATE workspace_keywords
      SET crawl_lease_token = NULL,
          crawl_lease_until = NULL,
          updated_at = NOW()
      WHERE keyword_id = ${kid}
        AND crawl_lease_token = ${leaseToken}::uuid
        AND (${cleanWid}::int IS NULL OR workspace_id = ${cleanWid});
    `;
  }, { maxRetries: 2, baseDelayMs: 500, maxDelayMs: 2000 });
}

/**
 * Resolves dynamic Daily Pulse SERP fetch depth for a keyword via
 * `MAX(COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25))`
 * across all active SERP campaigns containing it, clamped strictly within `[5, 100]`.
 */
export async function resolveKeywordMaxSerpTopN(targetSql, keywordId, { min = 5, max = 100, workspaceId = null } = {}) {
  const kid = Number(keywordId);
  if (!targetSql || typeof targetSql !== 'function' || !kid) return null;
  const lo = Math.max(1, Number(min) || 5);
  const hi = Math.max(lo, Number(max) || 100);
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const rows = await targetSql`
    SELECT MAX(top_n)::int AS max_top_n
    FROM (
      SELECT COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)::int AS top_n
      FROM keyword_folder_items kfi
      JOIN keyword_folders kf ON kf.id = kfi.folder_id
      LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
      WHERE kfi.keyword_id = ${kid}
        AND kfi.is_active = TRUE
        AND (${cleanWid}::int IS NULL OR kf.workspace_id = ${cleanWid})
        AND ${activeSerpCampaignFilterSql(targetSql, 'kf')}
      UNION ALL
      SELECT COALESCE(ws_u.default_serp_top_n, 25)::int AS top_n
      FROM workspace_keywords wk_u
      LEFT JOIN workspace_settings ws_u ON ws_u.workspace_id = wk_u.workspace_id
      WHERE wk_u.keyword_id = ${kid}
        AND wk_u.is_active = TRUE
        AND (${cleanWid}::int IS NULL OR wk_u.workspace_id = ${cleanWid})
        AND NOT EXISTS (
          SELECT 1 FROM keyword_folder_items kfi_u
          JOIN keyword_folders kf_u ON kf_u.id = kfi_u.folder_id
          WHERE kfi_u.keyword_id = wk_u.keyword_id
            AND kf_u.workspace_id = wk_u.workspace_id
        )
    ) effective_quotas;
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
async function syncKeywordTopNIntoCampaigns(targetSql, keywordId, { workspaceId = null } = {}) {
  const kid = Number(keywordId);
  if (!targetSql || typeof targetSql !== 'function' || !kid) {
    return { campaigns: 0, synced: 0 };
  }
  const cleanWid = Number.isInteger(Number(workspaceId)) && Number(workspaceId) > 0 ? Number(workspaceId) : null;
  const campaigns = await targetSql`
    SELECT
      kf.id AS folder_id,
      kf.workspace_id::int AS workspace_id,
      LEAST(100, GREATEST(5, COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)))::int AS serp_top_n
    FROM keyword_folder_items kfi
    JOIN keyword_folders kf ON kf.id = kfi.folder_id
    LEFT JOIN workspace_settings ws ON ws.workspace_id = kf.workspace_id
    WHERE kfi.keyword_id = ${kid}
      AND kfi.is_active = TRUE
      AND (${cleanWid}::int IS NULL OR kf.workspace_id = ${cleanWid})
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
    const wid = Number(c.workspace_id);
    const topN = Math.min(100, Math.max(5, Math.round(Number(c.serp_top_n || 25))));
    const inserted = await runInTx(targetSql, async (tx) => {
      if (typeof targetSql.begin === 'function') {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${`sync_kw_topn_${fid}`}));`;
      }
      const rows = await tx`
        WITH top_pins AS (
          SELECT ksp.pin_id,
            LEAST(COALESCE(ksp.rank_position, 9999), COALESCE(ksp.guest_rank_position, 9999)) AS best_rank
          FROM keyword_serp_positions ksp
          WHERE ksp.workspace_id = ${wid}
            AND ksp.keyword_id = ${kid}
            AND ksp.is_displaced = FALSE
            AND (
              (ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1 AND ksp.rank_position <= ${topN})
              OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1 AND ksp.guest_rank_position <= ${topN})
            )
            AND ksp.pin_id IS NOT NULL
            AND ksp.pin_id <> ''
            AND NOT EXISTS (
              SELECT 1 FROM keyword_ignored_pins kip
              WHERE kip.workspace_id = ${wid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
            )
          ORDER BY best_rank ASC, ksp.pin_id ASC
          LIMIT ${topN}
        )
        INSERT INTO campaign_tracked_pins (folder_id, workspace_id, pin_id, source_type, source_ref, seed_query, is_active, added_at)
        SELECT ${fid}, ${wid}, tp.pin_id, 'search', ${sourceRef}, ${kwTerm}, TRUE, NOW()
        FROM top_pins tp
        WHERE tp.best_rank <= ${topN}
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
              ON ksp.workspace_id = ${wid}
             AND ksp.keyword_id = kfi.keyword_id
             AND ksp.pin_id = ctp.pin_id
            WHERE kfi.folder_id = ${fid}
              AND kfi.workspace_id = ${wid}
              AND kfi.is_active = TRUE
              AND ksp.is_displaced = FALSE
              AND (
                (ksp.rank_position IS NOT NULL AND ksp.rank_position >= 1 AND ksp.rank_position <= ${topN})
                OR (ksp.guest_rank_position IS NOT NULL AND ksp.guest_rank_position >= 1 AND ksp.guest_rank_position <= ${topN})
              )
          );
      `;
      return rows;
    });
    totalSynced += Array.isArray(inserted) ? inserted.length : 0;
  }
  return { campaigns: campaigns.length, synced: totalSynced };
}

async function resolveKeywordOwnerWorkspaces(targetSql, keywordId, { explicitFolderId = null, explicitWorkspaceId = null, activeOnly = false } = {}) {
  const widExplicit = Number.isInteger(Number(explicitWorkspaceId)) && Number(explicitWorkspaceId) > 0
    ? Number(explicitWorkspaceId)
    : null;
  if (widExplicit !== null) return [widExplicit];
  if (!targetSql || typeof targetSql !== 'function') return [];

  const fid = Number(explicitFolderId);
  if (Number.isInteger(fid) && fid > 0) {
    const rows = await targetSql`
      SELECT workspace_id::int AS workspace_id
      FROM keyword_folders
      WHERE id = ${fid}
      LIMIT 1;
    `;
    return (rows || []).map((r) => Number(r.workspace_id)).filter((n) => Number.isInteger(n) && n > 0);
  }

  const kid = Number(keywordId);
  if (!Number.isInteger(kid) || kid <= 0) return [];
  const rows = activeOnly
    ? await targetSql`
        SELECT DISTINCT ws_id::int AS workspace_id
        FROM (
          SELECT kf.workspace_id AS ws_id
          FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          WHERE kfi.keyword_id = ${kid}
            AND kfi.is_active = TRUE
            AND ${activeSerpCampaignFilterSql(targetSql, 'kf')}
          UNION
          SELECT wk.workspace_id AS ws_id
          FROM workspace_keywords wk
          WHERE wk.keyword_id = ${kid}
            AND wk.is_active = TRUE
            AND NOT EXISTS (
              SELECT 1 FROM keyword_folder_items kfi_u
              WHERE kfi_u.workspace_id = wk.workspace_id
                AND kfi_u.keyword_id = wk.keyword_id
            )
        ) owners
        ORDER BY workspace_id ASC;
      `
    : await targetSql`
        SELECT DISTINCT ws_id::int AS workspace_id
        FROM (
          SELECT kf.workspace_id AS ws_id
          FROM keyword_folder_items kfi
          JOIN keyword_folders kf ON kf.id = kfi.folder_id
          WHERE kfi.keyword_id = ${kid}
          UNION
          SELECT wk.workspace_id AS ws_id
          FROM workspace_keywords wk
          WHERE wk.keyword_id = ${kid}
        ) owners
        ORDER BY workspace_id ASC;
      `;
  return (rows || []).map((r) => Number(r.workspace_id)).filter((n) => Number.isInteger(n) && n > 0);
}

/**
 * Resolves the Zone A cookie strictly per workspace from the encrypted cookie vault.
 * Symmetric across ALL workspaces (`WS1 === WSN`) with zero global `PINTEREST_COOKIE` fallback.
 */
export async function resolveSerpCookieForKeyword(
  targetSql,
  keywordId,
  { explicitFolderId = null, explicitWorkspaceId = null, cookieCache = null } = {}
) {
  const cache = cookieCache instanceof Map ? cookieCache : new Map();
  const workspaceIds = await resolveKeywordOwnerWorkspaces(targetSql, keywordId, {
    explicitFolderId,
    explicitWorkspaceId,
    activeOnly: false
  });
  if (workspaceIds.length === 0) {
    return { cookie: '', workspaceId: null };
  }
  const targetWorkspaceId = workspaceIds[0];

  if (cache.has(targetWorkspaceId)) {
    return cache.get(targetWorkspaceId);
  }

  let finalCookie = '';
  let guestOnly = false;
  if (targetSql && typeof targetSql === 'function') {
    const bundle = await getWorkspaceSettingsBundle(targetSql, targetWorkspaceId, {
      includeCookieEnc: true,
      env: typeof process !== 'undefined' ? process.env : null
    });
    guestOnly = bundle?.wsSettings?.guest_only_discovery === true;
    finalCookie = guestOnly ? '' : String(bundle?.resolvedCookie?.rawCookie || '').trim();
  }

  const result = {
    cookie: finalCookie || '',
    workspaceId: targetWorkspaceId,
    guestOnly
  };
  cache.set(targetWorkspaceId, result);
  return result;
}

/**
 * Shared Phase 1A SERP harvest + Top-N campaign sync executor across Modes A, B, and C.
 * Always propagates explicit `workspaceId` & `folderId` and harvests every owning workspace in global mode.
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
  const fid = Number.isInteger(Number(explicitFolderId)) && Number(explicitFolderId) > 0 ? Number(explicitFolderId) : null;
  let ownerWorkspaces = await resolveKeywordOwnerWorkspaces(targetSql, keywordId, {
    explicitFolderId: fid,
    explicitWorkspaceId,
    activeOnly: true
  });
  if (ownerWorkspaces.length === 0) {
    ownerWorkspaces = await resolveKeywordOwnerWorkspaces(targetSql, keywordId, {
      explicitFolderId: fid,
      explicitWorkspaceId,
      activeOnly: false
    });
  }
  if (ownerWorkspaces.length === 0) {
    return {
      crawlRes: null,
      workspaceResults: [],
      dynamicMaxTopN: null,
      resolvedSerpQuota: explicitMaxSerpPins,
      syncRes: { campaigns: 0, synced: 0 },
      syncWarning: null
    };
  }

  const workspaceResults = [];
  let totalCampaigns = 0;
  let totalSynced = 0;
  let firstSyncWarning = null;
  let lastDynamicMaxTopN = null;
  let lastResolvedSerpQuota = explicitMaxSerpPins;

  // When multiple workspaces share a keyword, fetch Zero-Cookie Guest Page 1 once and share it in-memory
  let sharedGuestFetchResult = null;
  if (ownerWorkspaces.length > 1 && crawlFn === crawlKeywordSERP && typeof targetSql === 'function') {
    try {
      const [kwRow] = await targetSql`SELECT keyword FROM tracked_keywords WHERE id = ${keywordId} LIMIT 1;`;
      if (kwRow?.keyword) {
        sharedGuestFetchResult = await fetchSerpSearchPages({
          query: encodeURIComponent(String(kwRow.keyword)),
          rawCookie: '',
          mode: 'guest',
          targetCount: explicitMaxSerpPins || 25,
          maxPages: 1,
          skipTopEnrich: true
        });
      }
    } catch (_) {
      sharedGuestFetchResult = null;
    }
  }

  for (const wid of ownerWorkspaces) {
    const dynamicMaxTopN = explicitMaxSerpPins === null
      ? await resolveKeywordMaxSerpTopN(targetSql, keywordId, { min: 5, max: 100, workspaceId: wid })
      : null;
    const resolvedSerpQuota = explicitMaxSerpPins !== null ? explicitMaxSerpPins : dynamicMaxTopN;
    lastDynamicMaxTopN = dynamicMaxTopN;
    lastResolvedSerpQuota = resolvedSerpQuota;

    const cookieResolution = (resolveWorkspaceCookie || cookie === null || cookie === undefined)
      ? await resolveSerpCookieForKeyword(targetSql, keywordId, {
          explicitFolderId: fid,
          explicitWorkspaceId: wid,
          cookieCache
        })
      : { cookie: String(cookie).trim(), workspaceId: wid };

    const canReuseSharedGuest = Boolean(sharedGuestFetchResult) && (resolvedSerpQuota === null || resolvedSerpQuota <= 25);
    const crawlRes = await crawlFn(targetSql, keywordId, {
      cookie: cookieResolution.guestOnly ? '' : cookieResolution.cookie,
      ...(cookieResolution.guestOnly ? { guest_only_discovery: true } : {}),
      workspaceId: wid,
      ...(fid !== null ? { folderId: fid } : {}),
      ...(resolvedSerpQuota !== null ? { max_serp_pins: resolvedSerpQuota } : {}),
      ...(canReuseSharedGuest ? { sharedGuestFetchResult } : {}),
      skip_top_enrich: true,
      force: true,
      ...(leaseToken ? { lease_token: leaseToken } : {})
    });

    let syncRes = { campaigns: 0, synced: 0 };
    let syncWarning = null;
    try {
      syncRes = await syncKeywordTopNIntoCampaigns(targetSql, keywordId, { workspaceId: wid });
      totalCampaigns += Number(syncRes?.campaigns || 0);
      totalSynced += Number(syncRes?.synced || 0);
    } catch (syncErr) {
      syncWarning = syncErr?.message || String(syncErr);
      if (!firstSyncWarning) firstSyncWarning = syncWarning;
    }
    workspaceResults.push({ workspaceId: wid, crawlRes, dynamicMaxTopN, resolvedSerpQuota, syncRes, syncWarning });
  }

  return {
    crawlRes: workspaceResults[0]?.crawlRes || null,
    workspaceResults,
    dynamicMaxTopN: lastDynamicMaxTopN,
    resolvedSerpQuota: lastResolvedSerpQuota,
    syncRes: { campaigns: totalCampaigns, synced: totalSynced },
    syncWarning: firstSyncWarning
  };
}
