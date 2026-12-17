/**
 * src/modules/creators/creator-verified-domains-sql.mjs
 *
 * Shared SSOT for resolving `1 Creator -> N Claimed Independent Domains` from DB + cache,
 * building creator-identity SQL predicates (strictly rejecting shared multi-tenant hosts
 * and unverified bio links), and loading active workspace campaigns (`fci.is_active = TRUE`).
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import { makeRawSqlFragment as makeRawFrag } from '../../lib/sql-guards.mjs';
import {
  decodeHtmlEntities,
  normalizePinterestUsername,
  toSafePrimitiveString
} from '../../domain/normalizers.mjs';
import {
  SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY,
  isSharedMultiTenantHost,
  resolveCreatorVerifiedDomains
} from '../../domain/verified-domain-ownership.mjs';
import { parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';

const CLEAN_CREATOR_EXPR = "LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, ''), '@', '')))";

function parseMetaObj(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const p = JSON.parse(raw);
      return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
    } catch (_) {
      return {};
    }
  }
  return {};
}

export function deriveBrandPreviewAliasForDomain(domain) {
  const clean = toSafePrimitiveString(domain)
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/(www\.)?/, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./, '');
  if (!clean || !clean.includes('.')) return '';
  return 'preview_' + clean.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/**
 * Resolves `1 Creator -> N Claimed Independent Domains` by uniting:
 * 1. Profile `website_url` ONLY when `metadata.domain_verified === true` AND `!isSharedMultiTenantHost`
 * 2. Materialized `trends_cache` `ws_domain_owners` `by_creator[handle]`
 * 3. Creator's indexed pins carrying `metadata->'domain_official_user'->>'username' = handle`
 * 4. `competitor_profiles.metadata.claimed_domains`
 */
export async function resolveCreatorVerifiedDomainsFromDb(sql, {
  compId = null,
  username = '',
  websiteUrl = '',
  metadata = {},
  wid = null,
  effectiveFullSweep = false
} = {}) {
  const cleanUsername = normalizePinterestUsername(username);
  const safeWid = parsePositiveWorkspaceId(wid);
  const numericCompId = Number.isInteger(Number(compId)) && Number(compId) > 0 ? Number(compId) : null;
  const meta = parseMetaObj(metadata);
  const metadataClaimed = Array.isArray(meta.claimed_domains) ? meta.claimed_domains : [];
  const preResolved = resolveCreatorVerifiedDomains({
    username: cleanUsername,
    websiteUrl: toSafePrimitiveString(websiteUrl),
    domainVerified: meta.domain_verified === true,
    isVerifiedMerchant: Boolean(meta.is_verified_merchant),
    metadataClaimedDomains: metadataClaimed
  });
  const alreadyKnownDomains = preResolved.verifiedDomains;

  let cachedDomains = [];
  let pinClaimedDomains = [];

  if (typeof sql === 'function' && cleanUsername) {
    const scopePinFilterForUnnestSql = safeWid !== null ? workspaceOwnsVisiblePinSql(sql, safeWid, 'u') : sql`TRUE`;
    const isUnscoped = safeWid === null;
    const useBoardSweep = Boolean(effectiveFullSweep && numericCompId);
    const boardCompId = numericCompId || 0;
    try {
      const [cacheRows, pinClaimRows] = await Promise.all([
        safeWid !== null
          ? sql`
              SELECT payload
              FROM trends_cache
              WHERE cache_kind = 'ws_domain_owners'
                AND country = 'GL'
                AND filter_key = ${String(safeWid)}
                AND expires_at > NOW()
              LIMIT 1;
            `
          : Promise.resolve([]),
        sql`
          WITH board_pin_ids AS MATERIALIZED (
            SELECT DISTINCT cbp.pin_id
            FROM competitor_board_pins cbp
            WHERE ${useBoardSweep} = TRUE
              AND cbp.competitor_id = ${boardCompId}
          ),
          creator_pins AS MATERIALIZED (
            SELECT
              ump.pin_id,
              REGEXP_REPLACE(LOWER(BTRIM(COALESCE(ump.clean_domain, ''))), '^www\\.', '') AS norm_domain,
              CASE
                WHEN ump.clean_domain IS NOT NULL
                  AND ump.clean_domain <> ''
                  AND NOT (REGEXP_REPLACE(LOWER(BTRIM(ump.clean_domain)), '^www\\.', '') = ANY(${SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY}::text[]))
                  AND NOT (REGEXP_REPLACE(LOWER(BTRIM(ump.clean_domain)), '^www\\.', '') = ANY(${alreadyKnownDomains}::text[]))
                  AND jsonb_typeof(ump.metadata) = 'object'
                  AND (ump.metadata ? 'domain_official_user')
                THEN LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.metadata->'domain_official_user'->>'username', ''), '@', '')))
                ELSE ''
              END AS official_user
            FROM universal_master_pins ump
            WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, '')::text, '@', ''))) = ${cleanUsername}
              AND ${liveMasterPinPredicateSql(sql, 'ump')}
          ),
          creator_board_claimed AS MATERIALIZED (
            SELECT DISTINCT cp.norm_domain AS claimed_domain
            FROM creator_pins cp
            JOIN board_pin_ids bp ON bp.pin_id = cp.pin_id
            WHERE cp.norm_domain <> ''
              AND cp.official_user = ${cleanUsername}
          ),
          board_only_pin_ids AS MATERIALIZED (
            SELECT bp.pin_id
            FROM board_pin_ids bp
            WHERE NOT EXISTS (SELECT 1 FROM creator_pins cp WHERE cp.pin_id = bp.pin_id)
          ),
          board_only_claimed AS (
            SELECT DISTINCT REGEXP_REPLACE(LOWER(BTRIM(ump.clean_domain)), '^www\\.', '') AS claimed_domain
            FROM universal_master_pins ump
            WHERE EXISTS (SELECT 1 FROM board_only_pin_ids)
              AND ump.pin_id = ANY(ARRAY(SELECT pin_id FROM board_only_pin_ids))
              AND ${liveMasterPinPredicateSql(sql, 'ump')}
              AND ump.clean_domain IS NOT NULL
              AND ump.clean_domain <> ''
              AND NOT (REGEXP_REPLACE(LOWER(BTRIM(ump.clean_domain)), '^www\\.', '') = ANY(${SHARED_MULTI_TENANT_HOSTS_SQL_ARRAY}::text[]))
              AND NOT (REGEXP_REPLACE(LOWER(BTRIM(ump.clean_domain)), '^www\\.', '') = ANY(${alreadyKnownDomains}::text[]))
              AND NOT EXISTS (
                SELECT 1 FROM creator_board_claimed cbc
                WHERE cbc.claimed_domain = REGEXP_REPLACE(LOWER(BTRIM(ump.clean_domain)), '^www\\.', '')
              )
              AND jsonb_typeof(ump.metadata) = 'object'
              AND (ump.metadata ? 'domain_official_user')
              AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.metadata->'domain_official_user'->>'username', ''), '@', ''))) = ${cleanUsername}
          ),
          extra_creator_domains AS (
            SELECT
              cp.norm_domain AS claimed_domain,
              ARRAY_AGG(cp.pin_id) AS pin_ids
            FROM creator_pins cp
            WHERE cp.norm_domain <> ''
              AND cp.official_user = ${cleanUsername}
              AND NOT EXISTS (SELECT 1 FROM creator_board_claimed cbc WHERE cbc.claimed_domain = cp.norm_domain)
              AND NOT EXISTS (SELECT 1 FROM board_pin_ids bp WHERE bp.pin_id = cp.pin_id)
            GROUP BY cp.norm_domain
          ),
          extra_creator_claimed AS (
            SELECT ecd.claimed_domain
            FROM extra_creator_domains ecd
            WHERE ${isUnscoped} = TRUE
               OR EXISTS (
                 SELECT 1
                 FROM UNNEST(ecd.pin_ids) AS u(pin_id)
                 WHERE ${scopePinFilterForUnnestSql}
               )
          )
          SELECT claimed_domain FROM creator_board_claimed
          UNION
          SELECT claimed_domain FROM board_only_claimed
          UNION
          SELECT claimed_domain FROM extra_creator_claimed
          LIMIT 50;
        `
      ]);
      const cachePayload = cacheRows?.[0] ? parseMetaObj(cacheRows[0].payload) : null;
      if (Array.isArray(cachePayload?.by_creator?.[cleanUsername])) {
        cachedDomains = cachePayload.by_creator[cleanUsername];
      }
      if (Array.isArray(pinClaimRows)) {
        pinClaimedDomains = pinClaimRows.map((r) => toSafePrimitiveString(r?.claimed_domain).trim()).filter(Boolean);
      }
    } catch (err) {
      if (isFatalPgSqlError(err)) throw err;
    }
  }

  const resolved = resolveCreatorVerifiedDomains({
    username: cleanUsername,
    websiteUrl: toSafePrimitiveString(websiteUrl),
    domainVerified: meta.domain_verified === true,
    isVerifiedMerchant: Boolean(meta.is_verified_merchant),
    pinClaimedDomains: [...cachedDomains, ...pinClaimedDomains],
    metadataClaimedDomains: metadataClaimed
  });

  const brandPreviewAliases = resolved.verifiedDomains
    .filter((d) => !isSharedMultiTenantHost(d))
    .map((d) => deriveBrandPreviewAliasForDomain(d))
    .filter(Boolean);

  return {
    ...resolved,
    brandPreviewAliases
  };
}

/**
 * Loads active workspace campaigns (`fci.is_active = TRUE`) for a creator.
 */
export async function fetchActiveWorkspaceCampaignsForCreator(sql, wid, compId) {
  const safeWid = parsePositiveWorkspaceId(wid);
  const numericCompId = Number.isInteger(Number(compId)) && Number(compId) > 0 ? Number(compId) : null;
  if (typeof sql !== 'function' || !safeWid || !numericCompId) return [];
  try {
    const rows = await sql`
      SELECT
        fci.folder_id,
        kf.name,
        COALESCE(fci.tracking_mode, 'metrics_only') AS tracking_mode,
        COALESCE(fci.source, 'manual') AS source
      FROM folder_competitor_items fci
      JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
      WHERE fci.workspace_id = ${safeWid}
        AND fci.competitor_id = ${numericCompId}
        AND fci.is_active = TRUE
      ORDER BY kf.name ASC;
    `;
    return (Array.isArray(rows) ? rows : [])
      .filter((r) => r && r.folder_id != null)
      .map((r) => ({
        folder_id: Number(r.folder_id),
        name: decodeHtmlEntities(toSafePrimitiveString(r.name)).trim(),
        tracking_mode: toSafePrimitiveString(r.tracking_mode || 'metrics_only').trim(),
        source: toSafePrimitiveString(r.source || 'manual').trim()
      }));
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return [];
  }
}

export function buildWsNonBoardVisiblePinIdsSubquerySql(sql, wid) {
  return sql`
    SELECT ksp_v.pin_id FROM keyword_serp_positions ksp_v
    WHERE ksp_v.workspace_id = ${wid}
      AND NOT EXISTS (SELECT 1 FROM keyword_ignored_pins kip_v WHERE kip_v.workspace_id = ${wid} AND kip_v.keyword_id = ksp_v.keyword_id AND kip_v.pin_id = ksp_v.pin_id)
    UNION
    SELECT ctp_v.pin_id FROM campaign_tracked_pins ctp_v WHERE ctp_v.workspace_id = ${wid} AND ctp_v.is_active = TRUE
    UNION
    SELECT wnp_v.pin_id FROM workspace_newborn_pins wnp_v WHERE wnp_v.workspace_id = ${wid} AND wnp_v.stage <> 'discarded'
    UNION
    SELECT ww_v.entity_key AS pin_id FROM workspace_watchlist ww_v WHERE ww_v.workspace_id = ${wid} AND ww_v.entity_type = 'pin'
    UNION
    SELECT wctp_v.pin_id FROM workspace_creator_tracked_pins wctp_v WHERE wctp_v.workspace_id = ${wid} AND wctp_v.is_active = TRUE
    UNION
    SELECT kspp_v.pin_id FROM keyword_serp_promoted_pins kspp_v WHERE kspp_v.workspace_id = ${wid} AND kspp_v.is_active_latest = TRUE AND kspp_v.pin_id IS NOT NULL
  `;
}

export function buildWsNonCatalogVisiblePinIdsSql(sql, { wid, numericId, fullSweep }) {
  const wsVisSql = buildWsNonBoardVisiblePinIdsSubquerySql(sql, wid);
  if (!fullSweep) return wsVisSql;
  return sql`
    SELECT wv.pin_id FROM (${wsVisSql}) wv
    WHERE NOT EXISTS (SELECT 1 FROM competitor_board_pins cbp_skip WHERE cbp_skip.competitor_id = ${numericId} AND cbp_skip.pin_id = wv.pin_id)
  `;
}

/**
 * Creator identity predicate for `universal_master_pins`.
 * CRITICAL `@amazon` & unverified creator law: when `verifiedDomains.length === 0`,
 * emits strictly direct `creator_username = normCreatorUser` (zero authorless/domain pins!).
 */
export function buildCreatorIdentityMatchSql(sql, {
  normCreatorUser = '',
  verifiedDomains = [],
  brandPreviewAliases = []
} = {}) {
  const creatorExpr = makeRawFrag(sql, CLEAN_CREATOR_EXPR);
  const hasUser = Boolean(normCreatorUser && String(normCreatorUser) !== '');
  const cleanVerified = (Array.isArray(verifiedDomains) ? verifiedDomains : [])
    .filter((d) => typeof d === 'string' && d.trim() !== '' && !isSharedMultiTenantHost(d));
  const cleanAliases = (Array.isArray(brandPreviewAliases) ? brandPreviewAliases : [])
    .filter((a) => typeof a === 'string' && a.trim() !== '');

  const userSql = hasUser ? sql`${creatorExpr} = ${normCreatorUser}` : null;
  const aliasSql = cleanAliases.length > 0 ? sql` OR ${creatorExpr} = ANY(${cleanAliases}::text[])` : sql``;
  const domainSql = cleanVerified.length > 0
    ? sql`(ump.clean_domain IS NOT NULL AND ump.clean_domain <> '' AND ump.clean_domain = ANY(${cleanVerified}::text[])
      AND (${creatorExpr} IN ('', 'uploaded by user', 'uploaded by pinner', 'anonymous', 'community_curator')${aliasSql}))`
    : null;

  if (userSql && domainSql) return sql`((${userSql}) OR ${domainSql})`;
  if (userSql) return sql`(${userSql})`;
  if (domainSql) return sql`(${domainSql})`;
  return makeRawFrag(sql, 'FALSE');
}
