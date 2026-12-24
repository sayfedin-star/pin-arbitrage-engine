/**
 * src/routes/domains-helpers.mjs
 *
 * Workspace discovery-only domain allowlist resolution (`workspace_watchlist`, `folder_pinned_domains`,
 * `campaign_tracked_pins`, `keyword_serp_positions`, `workspace_newborn_pins`,
 * `workspace_creator_tracked_pins`, and hydrated linkless `uploaded by user`), scope validators,
 * overview KPI recomputation, and cache invalidation helpers for `src/routes/domains.mjs`.
 */

import { isFatalPgSqlError } from '../db/retry.mjs';
import { safeDecodeUriParam } from '../domain/keyword-slug.mjs';
import { domainIntelligenceCache, invalidateWorkspaceCaches } from '../lib/cache-registry.mjs';
import { liveMasterPinPredicateSql } from '../lib/live-pin-sql.mjs';
import { queryEligibleDomainFactsBatch } from '../modules/domains/enrichment-due-sql.mjs';
import { creatorNotPersonalStatusSql, creatorNotRemoved404StatusSql } from '../modules/workspaces/entity-status-sql.mjs';
import { assertFolderInWorkspace } from '../modules/workspaces/context.mjs';
import { assertKeywordInWorkspace } from '../modules/keywords/displaced-and-tombstones.mjs';
import {
  buildCanonicalCacheKey,
  invalidateWorkspaceEdgeCache,
  redactSecrets,
  safeWaitUntil
} from '../http/security-and-response.mjs';
import { classifyRouteError } from './route-contract.mjs';

const DOMAINS_CACHE_TTL_MS = 5 * 60 * 1000;
const DOMAINS_CACHE_STALE_MS = 15 * 60 * 1000;

export function isOrganicVaultName(rawValue) {
  const dec = safeDecodeUriParam(rawValue);
  const s = (dec.ok ? dec.value : String(rawValue || '')).trim().toLowerCase();
  return s === 'uploaded by user' || s === 'uploaded-by-user' || s === 'organic';
}

function normalizeDomainKey(rawValue) {
  const dec = safeDecodeUriParam(rawValue);
  const clean = (dec.ok ? dec.value : String(rawValue || '')).trim().toLowerCase();
  if (!clean) return '';
  if (clean === 'uploaded by user' || clean === 'uploaded-by-user' || clean === 'organic') return 'uploaded by user';
  const host = clean.replace(/^https?:\/\//, '').split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/\.+$/, '');
  return host.replace(/^www\./, '');
}

export function getErrorStatus(err, fallback = 500) {
  return classifyRouteError(err, { fallbackStatus: fallback }).status;
}

async function validateScopedEntityId(sql, rawId, numericWid, label, assertFn) {
  if (rawId === null || rawId === undefined) return null;
  const trimmed = String(rawId).trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    const err = new Error(`Valid numeric ${label} is required.`);
    err.status = 400;
    throw err;
  }
  await assertFn(sql, parsed, numericWid);
  return parsed;
}

export const validateFolderScope = (sql, rawFolderId, numericWid) =>
  validateScopedEntityId(sql, rawFolderId, numericWid, 'folder_id', assertFolderInWorkspace);

export const validateKeywordScope = (sql, rawKeywordId, numericWid) =>
  validateScopedEntityId(sql, rawKeywordId, numericWid, 'keyword_id', assertKeywordInWorkspace);

/**
 * Single-query membership probe verifying whether `cleanDomain` belongs to `numericWid`:
 * - External domains delegate strictly to canonical SSOT `queryEligibleDomainFactsBatch`
 *   (enforcing personal/404 creator guards, `is_linkless = FALSE`, & external visibility policy).
 * - Linkless organic vault (`'uploaded by user'`) checks hydrated linkless workspace pins
 *   with aligned personal/404 creator exclusion.
 */
export async function queryIsDomainAllowedInWorkspace(sql, numericWid, cleanDomain) {
  const rawKey = normalizeDomainKey(cleanDomain);
  if (!rawKey) return false;
  if (rawKey !== 'uploaded by user') {
    const allowedSet = await queryEligibleDomainFactsBatch(sql, [rawKey], { workspaceId: numericWid });
    return allowedSet.has(rawKey);
  }
  const livePinSql = liveMasterPinPredicateSql(sql, 'ump');
  const notPersonalSql = creatorNotPersonalStatusSql(sql, 'cp');
  const notRemovedSql = creatorNotRemoved404StatusSql(sql, 'cp');
  const rows = await sql`
    SELECT EXISTS (
      SELECT 1 FROM universal_master_pins ump
      WHERE ${livePinSql}
        AND ump.deleted_at IS NULL
        AND ump.clean_domain IS NULL
        AND COALESCE(ump.is_linkless, FALSE) = TRUE
        AND COALESCE(ump.is_hydrated, FALSE) = TRUE
        AND (
          EXISTS (SELECT 1 FROM workspace_watchlist ww_p WHERE ww_p.workspace_id = ${numericWid} AND ww_p.entity_type = 'pin' AND ww_p.entity_key = ump.pin_id)
          OR EXISTS (SELECT 1 FROM campaign_tracked_pins ctp WHERE ctp.workspace_id = ${numericWid} AND ctp.pin_id = ump.pin_id AND ctp.is_active = TRUE)
          OR EXISTS (
            SELECT 1 FROM keyword_serp_positions ksp
            WHERE ksp.workspace_id = ${numericWid} AND ksp.pin_id = ump.pin_id
              AND (
                EXISTS (SELECT 1 FROM keyword_folder_items kfi WHERE kfi.workspace_id = ${numericWid} AND kfi.keyword_id = ksp.keyword_id)
                OR EXISTS (SELECT 1 FROM workspace_keywords wk WHERE wk.workspace_id = ${numericWid} AND wk.keyword_id = ksp.keyword_id)
              )
              AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip WHERE kip.workspace_id = ${numericWid} AND kip.keyword_id = ksp.keyword_id AND kip.pin_id = ksp.pin_id)
          )
          OR EXISTS (SELECT 1 FROM workspace_newborn_pins wnp WHERE wnp.workspace_id = ${numericWid} AND wnp.pin_id = ump.pin_id AND wnp.stage <> 'discarded')
          OR EXISTS (
            SELECT 1 FROM workspace_creator_tracked_pins wctp
            JOIN competitor_profiles cp ON cp.id = wctp.competitor_id
            WHERE wctp.workspace_id = ${numericWid} AND wctp.pin_id = ump.pin_id AND wctp.is_active = TRUE
              AND ${notPersonalSql} AND ${notRemovedSql} AND cp.deleted_at IS NULL
          )
        )
    ) AS allowed;
  `;
  return Boolean(Array.isArray(rows) && rows[0]?.allowed);
}

export async function queryPinnedDomainSet(sql, numericWid, validatedFolderId) {
  try {
    const rows = validatedFolderId
      ? await sql`
          SELECT DISTINCT fpd.domain AS dom
          FROM folder_pinned_domains fpd
          WHERE fpd.folder_id = ${validatedFolderId} AND fpd.domain IS NOT NULL;
        `
      : await sql`
          SELECT DISTINCT fpd.domain AS dom
          FROM folder_pinned_domains fpd
          JOIN keyword_folders kf ON kf.id = fpd.folder_id
          WHERE kf.workspace_id = ${numericWid} AND fpd.domain IS NOT NULL;
        `;
    const pinned = new Set();
    for (const r of (rows || [])) {
      const d = normalizeDomainKey(r?.dom);
      if (d) pinned.add(d);
    }
    return pinned;
  } catch (err) {
    console.warn('[domains-route] queryPinnedDomainSet error:', redactSecrets(err?.message || String(err)));
    throw err;
  }
}

export function buildEmptyDomainsResponse({ page, limit, workspaceId, workspaceScoped, pinnedScoped = false }) {
  return {
    overview: { total_domains: 0, top5_monopoly_pct: 0, baby_giants_count: 0, avg_pins_per_url: null },
    linkless_summary: null,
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

export async function bustDomainCaches(workspaceId = null, { scopeToWorkspace = false } = {}) {
  const hasWid = workspaceId !== null && workspaceId !== undefined;
  // Shared domain_facts mutations invalidate across workspaces; workspace-scoped rollups stay isolated to workspaceId.
  const targetWid = scopeToWorkspace && hasWid ? workspaceId : null;
  invalidateWorkspaceCaches(targetWid, { scopes: ['domains', 'pins', 'folders', 'pulse', 'search'] });
  if (hasWid) {
    await invalidateWorkspaceEdgeCache(workspaceId, 'domains:leaderboard', 'domains:dossier');
  }
}

export async function bustDomainDossierCache(workspaceId, { cacheKey = null } = {}) {
  if (cacheKey) {
    domainIntelligenceCache.delete(cacheKey);
  }
  if (workspaceId !== null && workspaceId !== undefined) {
    await invalidateWorkspaceEdgeCache(workspaceId, 'domains:dossier');
  }
}

export function buildDomainsLeaderboardCacheKey(numericWid, validatedFolderId, cacheParams) {
  const prefix = validatedFolderId
    ? `ws:${numericWid}:folder:${validatedFolderId}:domains:leaderboard`
    : 'domains:leaderboard';
  return buildCanonicalCacheKey(prefix, cacheParams);
}

export function buildDomainDossierCacheKey(numericWid, parsedFolderId, params) {
  const prefix = parsedFolderId
    ? `ws:${numericWid}:folder:${parsedFolderId}:domains:dossier`
    : 'domains:dossier';
  return buildCanonicalCacheKey(prefix, params);
}

export async function invalidateDomainsLeaderboardScope(numericWid, validatedFolderId = null) {
  if (validatedFolderId) {
    domainIntelligenceCache.invalidate(`ws:${numericWid}:folder:${validatedFolderId}:domains:leaderboard`);
    invalidateWorkspaceCaches(numericWid, {
      folderId: validatedFolderId,
      scopes: ['domains'],
      skipFolderDirty: true
    });
    return;
  }
  domainIntelligenceCache.invalidateWorkspace(numericWid, 'domains:leaderboard');
  await invalidateWorkspaceEdgeCache(numericWid, 'domains:leaderboard');
}

export function buildDomainsSwrCacheOptions({ wid, folderId = null, label = 'domains', forceRefresh = false, shouldCache }) {
  const storeCtx = globalThis.__requestContextStorage?.getStore?.()?.ctx || null;
  const scopeTag = folderId ? `ws${wid}:f${folderId}` : `ws${wid}`;
  return {
    ttlMs: DOMAINS_CACHE_TTL_MS,
    staleMs: DOMAINS_CACHE_STALE_MS,
    forceRefresh: Boolean(forceRefresh),
    shouldCache,
    onBackgroundPromise: (p) => safeWaitUntil(storeCtx, () => p, `domainsSwr:${label}:${scopeTag}`),
    onSwrError: (err) => {
      if (isFatalPgSqlError(err)) throw err;
      console.warn(`[domains-route] SWR refresh warning (${label}, ${scopeTag}):`, redactSecrets(err?.message || String(err)));
    }
  };
}
