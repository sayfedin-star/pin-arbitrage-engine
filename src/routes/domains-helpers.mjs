/**
 * src/routes/domains-helpers.mjs
 *
 * Workspace domain allowlist resolution (`workspace_watchlist`, `folder_pinned_domains`,
 * `campaign_tracked_pins`, `keyword_serp_positions`, `workspace_newborn_pins`,
 * `workspace_creator_tracked_pins`, `competitor_board_pins`), scope validators,
 * overview KPI recomputation, and cache invalidation helpers for `src/routes/domains.mjs`.
 */

import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { assertKeywordInWorkspace } from '../modules/keywords/displaced-and-tombstones.mjs';
import { invalidateWorkspaceEdgeCache } from '../http/security-and-response.mjs';

export function isOrganicVaultName(rawValue) {
  const s = String(rawValue || '').trim().toLowerCase();
  return s === 'uploaded by user' || s === 'uploaded-by-user' || s === 'organic';
}

export function normalizeDomainKey(rawValue) {
  return String(rawValue || '').trim().toLowerCase().replace(/^www\./, '');
}

export function getErrorStatus(err, fallback = 500) {
  const status = Number(err?.status);
  return Number.isInteger(status) && status >= 400 && status < 600 ? status : fallback;
}

export async function validateFolderScope(sql, rawFolderId, numericWid) {
  if (rawFolderId === null || rawFolderId === undefined) return null;
  const trimmed = String(rawFolderId).trim();
  if (!trimmed) return null;
  const fid = Number(trimmed);
  if (!Number.isInteger(fid) || fid <= 0) {
    const err = new Error('Valid numeric folder_id is required.');
    err.status = 400;
    throw err;
  }
  await assertFolderInWorkspace(sql, fid, numericWid);
  return fid;
}

export async function validateKeywordScope(sql, rawKeywordId, numericWid) {
  if (rawKeywordId === null || rawKeywordId === undefined) return null;
  const trimmed = String(rawKeywordId).trim();
  if (!trimmed) return null;
  const kid = Number(trimmed);
  if (!Number.isInteger(kid) || kid <= 0) {
    const err = new Error('Valid numeric keyword_id is required.');
    err.status = 400;
    throw err;
  }
  await assertKeywordInWorkspace(sql, kid, numericWid);
  return kid;
}

export async function queryAllowedDomainSet(sql, numericWid) {
  const runSafe = async (label, promise) => {
    try {
      return await promise;
    } catch (err) {
      console.warn(`[domains-route] ${label} query error:`, err?.message || err);
      throw err;
    }
  };

  const [
    watchRows,
    pinnedRows,
    trackedRows,
    serpRows,
    newbornRows,
    creatorTrackedRows,
    creatorRows
  ] = await Promise.all([
    runSafe('workspace_watchlist', sql`
      SELECT LOWER(TRIM(entity_key)) AS dom
      FROM workspace_watchlist
      WHERE workspace_id = ${numericWid}
        AND entity_type = 'domain'
        AND entity_key IS NOT NULL;
    `),
    runSafe('folder_pinned_domains', sql`
      SELECT DISTINCT LOWER(TRIM(fpd.domain)) AS dom
      FROM folder_pinned_domains fpd
      JOIN keyword_folders kf ON kf.id = fpd.folder_id
      WHERE kf.workspace_id = ${numericWid}
        AND fpd.domain IS NOT NULL;
    `),
    runSafe('campaign_tracked_pins', sql`
      SELECT DISTINCT LOWER(TRIM(COALESCE(ump.clean_domain, ''))) AS dom
      FROM campaign_tracked_pins ctp
      JOIN universal_master_pins ump ON ump.pin_id = ctp.pin_id
      WHERE ctp.workspace_id = ${numericWid}
        AND ctp.is_active = TRUE
        AND ump.clean_domain IS NOT NULL
        AND ump.clean_domain <> '';
    `),
    runSafe('keyword_serp_positions', sql`
      SELECT DISTINCT LOWER(TRIM(COALESCE(ump.clean_domain, ''))) AS dom
      FROM keyword_serp_positions ksp
      JOIN universal_master_pins ump ON ump.pin_id = ksp.pin_id
      WHERE ksp.workspace_id = ${numericWid}
        AND (
          EXISTS (
            SELECT 1 FROM keyword_folder_items kfi
            JOIN keyword_folders kf ON kf.id = kfi.folder_id
            WHERE kfi.keyword_id = ksp.keyword_id AND kf.workspace_id = ${numericWid}
          )
          OR EXISTS (
            SELECT 1 FROM workspace_keywords wk
            WHERE wk.workspace_id = ${numericWid} AND wk.keyword_id = ksp.keyword_id
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM keyword_ignored_pins kip
          WHERE kip.workspace_id = ${numericWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id
        )
        AND ump.clean_domain IS NOT NULL
        AND ump.clean_domain <> '';
    `),
    runSafe('workspace_newborn_pins', sql`
      SELECT DISTINCT LOWER(TRIM(COALESCE(ump.clean_domain, ''))) AS dom
      FROM workspace_newborn_pins wnp
      JOIN universal_master_pins ump ON ump.pin_id = wnp.pin_id
      WHERE wnp.workspace_id = ${numericWid}
        AND ump.clean_domain IS NOT NULL
        AND ump.clean_domain <> '';
    `),
    runSafe('workspace_creator_tracked_pins', sql`
      SELECT DISTINCT LOWER(TRIM(COALESCE(ump.clean_domain, ''))) AS dom
      FROM workspace_creator_tracked_pins wctp
      JOIN universal_master_pins ump ON ump.pin_id = wctp.pin_id
      WHERE wctp.workspace_id = ${numericWid}
        AND wctp.is_active = TRUE
        AND ump.clean_domain IS NOT NULL
        AND ump.clean_domain <> '';
    `),
    runSafe('competitor_board_pins', sql`
      SELECT DISTINCT LOWER(TRIM(COALESCE(ump.clean_domain, ''))) AS dom
      FROM keyword_folders kf
      JOIN folder_competitor_items fci ON fci.folder_id = kf.id
      JOIN competitor_board_pins cbp ON cbp.competitor_id = fci.competitor_id
      JOIN universal_master_pins ump ON ump.pin_id = cbp.pin_id
      WHERE kf.workspace_id = ${numericWid}
        AND ump.clean_domain IS NOT NULL
        AND ump.clean_domain <> '';
    `)
  ]);

  const allowed = new Set();
  for (const list of [watchRows, pinnedRows, trackedRows, serpRows, newbornRows, creatorTrackedRows, creatorRows]) {
    for (const r of (list || [])) {
      const d = normalizeDomainKey(r?.dom);
      if (d) allowed.add(d);
    }
  }
  return allowed;
}

export async function queryPinnedDomainSet(sql, numericWid, validatedFolderId) {
  try {
    const rows = validatedFolderId
      ? await sql`
          SELECT DISTINCT LOWER(TRIM(fpd.domain)) AS dom
          FROM folder_pinned_domains fpd
          WHERE fpd.folder_id = ${validatedFolderId}
            AND fpd.domain IS NOT NULL;
        `
      : await sql`
          SELECT DISTINCT LOWER(TRIM(fpd.domain)) AS dom
          FROM folder_pinned_domains fpd
          JOIN keyword_folders kf ON kf.id = fpd.folder_id
          WHERE kf.workspace_id = ${numericWid}
            AND fpd.domain IS NOT NULL;
        `;
    const pinned = new Set();
    for (const r of (rows || [])) {
      const d = normalizeDomainKey(r?.dom);
      if (d) pinned.add(d);
    }
    return pinned;
  } catch (err) {
    console.warn('[domains-route] queryPinnedDomainSet error:', err?.message || err);
    throw err;
  }
}

export function recomputeOverviewFromDomains(domains) {
  const list = Array.isArray(domains) ? domains : [];
  if (list.length === 0) {
    return { total_domains: 0, top5_monopoly_pct: 0, baby_giants_count: 0, multi_account_count: 0, avg_pins_per_url: 1.0 };
  }

  const globalTop10Raw = list.reduce((acc, d) => acc + Number(d?.top10_pins || 0), 0);
  let top5MonopolyPct = 0;
  if (globalTop10Raw > 0) {
    const sortedByVis = [...list].sort(
      (a, b) =>
        (Number(b?.visibility_score || 0) - Number(a?.visibility_score || 0)) ||
        (Number(b?.total_saves || 0) - Number(a?.total_saves || 0))
    );
    const top5Share = sortedByVis.slice(0, 5).reduce((acc, d) => acc + Number(d?.top10_pins || 0), 0);
    top5MonopolyPct = Number(Math.min(100, Math.max(0, (top5Share / globalTop10Raw) * 100)).toFixed(1));
  }

  let babyGiants = 0;
  let multiAccount = 0;
  let sumMultiplier = 0;
  for (const d of list) {
    const ageYears = d?.age_years != null ? Number(d.age_years) : null;
    if (ageYears !== null && Number.isFinite(ageYears) && ageYears <= 2.0 && (Number(d?.top10_pins || 0) >= 1 || Number(d?.total_saves || 0) >= 1000)) {
      babyGiants++;
    }
    if (Number(d?.accounts_count || 0) >= 2) multiAccount++;
    sumMultiplier += Number(d?.pins_per_url || 1.0);
  }

  return {
    total_domains: list.length,
    top5_monopoly_pct: top5MonopolyPct,
    baby_giants_count: babyGiants,
    multi_account_count: multiAccount,
    avg_pins_per_url: Number((sumMultiplier / list.length).toFixed(2))
  };
}

export function buildEmptyDomainsResponse({ page, limit, workspaceId, workspaceScoped, pinnedScoped = false }) {
  return {
    overview: { total_domains: 0, top5_monopoly_pct: 0, baby_giants_count: 0, multi_account_count: 0, avg_pins_per_url: 1.0 },
    domains: [],
    missing_age_domains: [],
    missing_ad_domains: [],
    page,
    limit,
    total: 0,
    total_domains: 0,
    total_pages: 1,
    workspace_id: workspaceId,
    workspace_scoped: Boolean(workspaceScoped),
    pinned_scoped: Boolean(pinnedScoped)
  };
}

export function extractMissingEnrichmentDomains(domains) {
  const list = Array.isArray(domains) ? domains : [];
  return {
    missing_age_domains: list
      .filter((r) => (!r?.age_status || r.age_status === 'unchecked') && r?.domain && !isOrganicVaultName(r.domain))
      .map((r) => r.domain)
      .slice(0, 8),
    missing_ad_domains: list
      .filter((r) => (!r?.ad_network || r.ad_network === 'unchecked') && r?.domain && !isOrganicVaultName(r.domain))
      .map((r) => r.domain)
      .slice(0, 10)
  };
}

export async function bustDomainCaches(workspaceId = null) {
  await invalidateWorkspaceEdgeCache(workspaceId, 'domains:leaderboard', 'domains:dossier');
}
