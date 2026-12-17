/**
 * src/modules/creators/quick-peek-admission.mjs
 *
 * Sub-3ms Indexed Workspace-Visibility Admission Gate, Role Classification,
 * and Quick Peek 50 Pin Annotation for `GET /api/creators/:username/latest-pins`.
 *
 * Hard guarantees:
 * - Zero full-table or JSONB `universal_master_pins.metadata` scans across workspace/table.
 * - Strict 5-step indexed admission order (< 1 ms with pin_id/domain context, < 3 ms without).
 * - Preserves `creator_workspaces` CTE shape for Step 1 enrolled-creator checks.
 * - Uses `jsonbParam(sql, obj)` exclusively for 30-day `trends_cache` (`country = 'GL'`) writes.
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { liveMasterPinPredicateSql } from '../../lib/live-pin-sql.mjs';
import {
  normalizePinterestUsername,
  toSafePrimitiveString
} from '../../domain/normalizers.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import {
  extractDomainOfficialUser,
  isSharedMultiTenantHost,
  resolveCreatorVerifiedDomains
} from '../../domain/verified-domain-ownership.mjs';
import { DEFAULT_WORKSPACE_ID, parsePositiveWorkspaceId } from '../workspaces/context.mjs';
import { pinVisibleLinksSql } from '../workspaces/ownership-sql.mjs';
import { workspaceOwnsVisiblePinSql } from '../workspaces/pin-admission-sql.mjs';

const PIN_ID_RE = /^[0-9]{10,30}$/;

function parseMetaObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  return {};
}

function isVerifiedCachedOwnerEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (entry.verified === false || entry.domain_verified === false || entry.domainVerified === false) return false;
  if (entry.source === 'unverified' || entry.source === 'shared_host_rejected') return false;
  if (Object.prototype.hasOwnProperty.call(entry, 'verified') && entry.verified !== true) return false;
  return Boolean(normalizePinterestUsername(entry.username));
}

function pinRowAttributesHandle(row, cleanHandle) {
  if (!row || !cleanHandle) return false;
  const meta = parseMetaObject(row.metadata);
  const rowDomain = normalizeExternalDomain(toSafePrimitiveString(row.clean_domain || row.domain || row.destination_url));
  const allowOfficialUser = !rowDomain || !isSharedMultiTenantHost(rowDomain);
  const official = allowOfficialUser ? extractDomainOfficialUser({ ...row, metadata: meta }) : null;
  const candidates = [
    row.creator_username,
    row.pinner_username,
    row.origin_creator_username,
    row.meta_pinner,
    row.meta_native,
    row.meta_origin,
    meta?.pinner?.username,
    meta?.native_creator?.username,
    meta?.origin_pinner?.username,
    ...(allowOfficialUser ? [row.meta_official, meta?.domain_official_user?.username, official?.username] : [])
  ];
  for (const c of candidates) {
    if (normalizePinterestUsername(c) === cleanHandle) return true;
  }
  return false;
}

async function loadWsDomainOwnersPayload(sql, wid) {
  if (typeof sql !== 'function') return null;
  try {
    const rows = await sql`
      SELECT payload
      FROM trends_cache
      WHERE cache_kind = 'ws_domain_owners'
        AND country = 'GL'
        AND filter_key = ${String(wid)}
        AND expires_at > NOW()
      LIMIT 1;
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    return row ? parseMetaObject(row.payload) : null;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return null;
  }
}

async function checkProfileVerifiedOwnerForDomain(sql, cleanHandle, cleanDomain) {
  if (!cleanHandle || !cleanDomain || isSharedMultiTenantHost(cleanDomain) || typeof sql !== 'function') return false;
  try {
    const rows = await sql`
      SELECT website_url, metadata
      FROM competitor_profiles
      WHERE LOWER(username) = ${cleanHandle}
      LIMIT 1;
    `;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return false;
    const meta = parseMetaObject(row.metadata);
    const info = resolveCreatorVerifiedDomains({
      username: cleanHandle,
      websiteUrl: row.website_url || '',
      domainVerified: meta.domain_verified === true,
      isVerifiedMerchant: Boolean(meta.is_verified_merchant),
      metadataClaimedDomains: Array.isArray(meta.claimed_domains) ? meta.claimed_domains : []
    });
    return info.verifiedDomains.includes(cleanDomain);
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return false;
  }
}

async function step1CheckEnrolledCreator(sql, wid, cleanHandle) {
  const rows = await sql`
    WITH target AS (
      SELECT cp.* FROM competitor_profiles cp WHERE LOWER(cp.username) = ${cleanHandle} LIMIT 1
    ),
    creator_workspaces AS (
      SELECT fci.workspace_id
      FROM folder_competitor_items fci
      JOIN keyword_folders kf ON kf.id = fci.folder_id AND kf.workspace_id = fci.workspace_id
      JOIN target t ON t.id = fci.competitor_id
      WHERE fci.workspace_id = ${wid} AND fci.is_active = TRUE
      UNION
      SELECT ww.workspace_id
      FROM workspace_watchlist ww
      WHERE ww.workspace_id = ${wid}
        AND ww.entity_type = 'creator'
        AND LOWER(ww.entity_key) = ${cleanHandle}
    )
    SELECT
      t.*,
      EXISTS (SELECT 1 FROM creator_workspaces cw WHERE cw.workspace_id = ${wid}) AS owned
    FROM (SELECT 1) _anchor
    LEFT JOIN target t ON TRUE
    LIMIT 1;
  `;
  const row = Array.isArray(rows) ? (rows[0] || null) : null;
  if (!row || (row.owned !== true && row.direct_owned !== true)) return null;
  const compId = row.id != null && Number.isInteger(Number(row.id)) && Number(row.id) > 0 ? Number(row.id) : null;
  return {
    admitted: true,
    admission_source: 'enrolled_workspace',
    is_tracked_in_workspace: true,
    is_enrolled_competitor: compId !== null,
    competitor_id: compId,
    profileRow: compId !== null ? row : null
  };
}

async function step2CheckPinContext(sql, wid, cleanHandle, cleanPinId, getWsDomainOwners) {
  if (!PIN_ID_RE.test(cleanPinId)) return null;
  const visLinks = pinVisibleLinksSql(sql, wid, cleanPinId, { includeAnchorTs: false });
  const rows = await sql`
    SELECT
      ump.pin_id,
      ump.creator_username,
      ump.pinner_username,
      ump.origin_creator_username,
      ump.clean_domain,
      ump.metadata
    FROM universal_master_pins ump
    WHERE ump.pin_id = ${cleanPinId}
      AND ${liveMasterPinPredicateSql(sql, 'ump')}
      AND (
        ${workspaceOwnsVisiblePinSql(sql, wid, 'ump')}
        OR EXISTS (${visLinks})
      )
    LIMIT 1;
  `;
  const row = Array.isArray(rows) ? (rows[0] || null) : null;
  if (!row) return null;
  if (pinRowAttributesHandle(row, cleanHandle)) {
    return { admitted: true, admission_source: 'pin_context' };
  }
  const pinDomain = normalizeExternalDomain(toSafePrimitiveString(row.clean_domain));
  if (pinDomain && !isSharedMultiTenantHost(pinDomain)) {
    const ownersCache = await getWsDomainOwners();
    const cachedEntry = ownersCache?.by_domain?.[pinDomain];
    const cachedOwner = isVerifiedCachedOwnerEntry(cachedEntry) ? normalizePinterestUsername(cachedEntry.username) : '';
    if (cachedOwner === cleanHandle) {
      return { admitted: true, admission_source: 'pin_context_domain_owner' };
    }
    if (await checkProfileVerifiedOwnerForDomain(sql, cleanHandle, pinDomain)) {
      return { admitted: true, admission_source: 'pin_context_verified_owner' };
    }
  }
  return null;
}

async function step3CheckDomainContext(sql, wid, cleanHandle, cleanDomain, getWsDomainOwners) {
  if (!cleanDomain) return null;
  const isShared = isSharedMultiTenantHost(cleanDomain);
  if (!isShared) {
    const ownersCache = await getWsDomainOwners();
    const cachedEntry = ownersCache?.by_domain?.[cleanDomain];
    const byDomUser = isVerifiedCachedOwnerEntry(cachedEntry) ? normalizePinterestUsername(cachedEntry.username) : '';
    const byCreatorDoms = Array.isArray(ownersCache?.by_creator?.[cleanHandle]) ? ownersCache.by_creator[cleanHandle] : [];
    if (byDomUser === cleanHandle || byCreatorDoms.includes(cleanDomain)) {
      return { admitted: true, admission_source: 'domain_owners_cache' };
    }
  }

  const domainPinRows = await sql`
    SELECT
      ump.clean_domain,
      ump.creator_username,
      ump.pinner_username,
      ump.origin_creator_username,
      ump.metadata->'pinner'->>'username' AS meta_pinner,
      ump.metadata->'native_creator'->>'username' AS meta_native,
      ump.metadata->'origin_pinner'->>'username' AS meta_origin,
      ump.metadata->'domain_official_user'->>'username' AS meta_official
    FROM universal_master_pins ump
    WHERE ump.clean_domain IS NOT NULL
      AND ump.clean_domain <> ''
      AND ump.clean_domain = ${cleanDomain}
      AND ${liveMasterPinPredicateSql(sql, 'ump')}
      AND ${workspaceOwnsVisiblePinSql(sql, wid, 'ump')}
    LIMIT 25;
  `;
  for (const r of (Array.isArray(domainPinRows) ? domainPinRows : [])) {
    if (pinRowAttributesHandle(r, cleanHandle)) {
      return { admitted: true, admission_source: 'domain_context' };
    }
  }

  if (!isShared) {
    const domVisRows = await sql`
      SELECT (
        EXISTS (SELECT 1 FROM domain_intelligence_rollup dir WHERE dir.workspace_id = ${wid} AND dir.domain = ${cleanDomain})
        OR EXISTS (SELECT 1 FROM folder_pinned_domains fpd WHERE fpd.workspace_id = ${wid} AND LOWER(fpd.domain) = ${cleanDomain})
        OR EXISTS (SELECT 1 FROM workspace_watchlist ww WHERE ww.workspace_id = ${wid} AND ww.entity_type = 'domain' AND LOWER(ww.entity_key) = ${cleanDomain})
      ) AS domain_visible;
    `;
    if (domVisRows?.[0]?.domain_visible === true && await checkProfileVerifiedOwnerForDomain(sql, cleanHandle, cleanDomain)) {
      return { admitted: true, admission_source: 'domain_verified_owner' };
    }
  }
  return null;
}

async function step5CheckIndexedCreatorVisibility(sql, wid, cleanHandle) {
  const rows = await sql`
    SELECT (
      EXISTS (
        SELECT 1
        FROM universal_master_pins ump
        WHERE LOWER(TRIM(BOTH FROM REPLACE(COALESCE(ump.creator_username, '')::text, '@', ''))) = ${cleanHandle}
          AND ${liveMasterPinPredicateSql(sql, 'ump')}
          AND ${workspaceOwnsVisiblePinSql(sql, wid, 'ump')}
        LIMIT 1
      )
      OR EXISTS (
        SELECT 1
        FROM keyword_serp_guest_unresolved gu
        WHERE gu.workspace_id = ${wid}
          AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(gu.creator_username, ''), '@', ''))) = ${cleanHandle}
        LIMIT 1
      )
      OR EXISTS (
        SELECT 1
        FROM keyword_serp_promoted_pins pp
        WHERE pp.workspace_id = ${wid}
          AND LOWER(TRIM(BOTH FROM REPLACE(COALESCE(pp.promoter_username, ''), '@', ''))) = ${cleanHandle}
        LIMIT 1
      )
    ) AS visible;
  `;
  return rows?.[0]?.visible === true ? { admitted: true, admission_source: 'workspace_indexed_creator' } : null;
}

/**
 * Runs the 5-step Sub-3ms Indexed Workspace-Visibility Admission Gate for Quick Peek 50.
 * Never scans or decompresses `universal_master_pins.metadata` across the workspace or table.
 */
export async function admitQuickPeekCreator(sql, {
  workspaceId = DEFAULT_WORKSPACE_ID,
  username = '',
  pinId = '',
  domain = ''
} = {}) {
  const wid = parsePositiveWorkspaceId(workspaceId) || DEFAULT_WORKSPACE_ID;
  const cleanHandle = normalizePinterestUsername(username);
  if (!cleanHandle) {
    return { admitted: false, status: 400, error: 'BAD_REQUEST', message: 'Valid Pinterest username is required.' };
  }
  if (typeof sql !== 'function') {
    return { admitted: false, status: 503, error: 'DB_UNAVAILABLE', message: 'Database connection unavailable.' };
  }

  let wsDomainOwnersLoaded = false;
  let wsDomainOwnersPayload = null;
  const getWsDomainOwners = async () => {
    if (!wsDomainOwnersLoaded) {
      wsDomainOwnersLoaded = true;
      wsDomainOwnersPayload = await loadWsDomainOwnersPayload(sql, wid);
    }
    return wsDomainOwnersPayload;
  };

  // 1. Active workspace creator or creator watchlist
  const s1 = await step1CheckEnrolledCreator(sql, wid, cleanHandle);
  if (s1) return { ...s1, username: cleanHandle, wsDomainOwnersPayload: null };

  // 2. Pin-ID PK context (< 1 ms Day-0)
  const cleanPinId = toSafePrimitiveString(pinId).trim();
  if (cleanPinId) {
    const s2 = await step2CheckPinContext(sql, wid, cleanHandle, cleanPinId, getWsDomainOwners);
    if (s2) return { ...s2, username: cleanHandle, is_tracked_in_workspace: false, is_enrolled_competitor: false, competitor_id: null, profileRow: null, wsDomainOwnersPayload };
  }

  // 3. Domain context (< 1 ms Day-0)
  const cleanDomain = normalizeExternalDomain(toSafePrimitiveString(domain).trim());
  if (cleanDomain) {
    const s3 = await step3CheckDomainContext(sql, wid, cleanHandle, cleanDomain, getWsDomainOwners);
    if (s3) return { ...s3, username: cleanHandle, is_tracked_in_workspace: false, is_enrolled_competitor: false, competitor_id: null, profileRow: null, wsDomainOwnersPayload };
  }

  // 4. Materialized workspace domain-to-official-creator cache PK lookup
  const ownersCache = await getWsDomainOwners();
  const rawClaimedList = Array.isArray(ownersCache?.by_creator?.[cleanHandle]) ? ownersCache.by_creator[cleanHandle] : [];
  const claimedList = rawClaimedList.filter((d) => {
    const norm = normalizeExternalDomain(toSafePrimitiveString(d));
    return Boolean(norm && !isSharedMultiTenantHost(norm));
  });
  if (claimedList.length > 0) {
    return {
      admitted: true,
      admission_source: 'ws_domain_owners',
      username: cleanHandle,
      is_tracked_in_workspace: false,
      is_enrolled_competitor: false,
      competitor_id: null,
      profileRow: null,
      wsDomainOwnersPayload: ownersCache
    };
  }

  // 5. Indexed idx_ump_creator_clean + guest_unresolved + promoted_pins
  const s5 = await step5CheckIndexedCreatorVisibility(sql, wid, cleanHandle);
  if (s5) {
    return {
      ...s5,
      username: cleanHandle,
      is_tracked_in_workspace: false,
      is_enrolled_competitor: false,
      competitor_id: null,
      profileRow: null,
      wsDomainOwnersPayload: ownersCache
    };
  }

  // 6. Fail-closed 404
  return {
    admitted: false,
    status: 404,
    error: 'NOT_FOUND',
    message: 'Creator not found in current workspace'
  };
}
