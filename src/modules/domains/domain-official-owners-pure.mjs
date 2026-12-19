/**
 * src/modules/domains/domain-official-owners-pure.mjs
 *
 * Layer-3 pure helpers for Workspace Verified Domain Ownership & Creator Enrollment
 * Status (`loadWorkspaceCreatorStatuses`, `resolveCreatorStatusFlags`).
 *
 * Strictly delegates every ownership decision to `L0` `resolveVerifiedDomainOwner` &
 * `isSharedMultiTenantHost` so shared multi-tenant hosts are NEVER assigned a single owner,
 * and powers zero-404 creator routing across all 6 Domain Intelligence surfaces.
 */

import { parseJsonObject, parseJsonArray } from '../../utils.mjs';
import { normalizePinterestUsername } from '../../domain/normalizers.mjs';
import { parseStrictPositiveInt } from '../../lib/validators.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import {
  normalizeDomainOfficialUser,
  resolveVerifiedDomainOwner
} from '../../domain/verified-domain-ownership.mjs';

export const WS_DOMAIN_OWNERS_CACHE_KIND = 'ws_domain_owners';
export const WS_DOMAIN_OWNERS_COUNTRY = 'GL';

const CREATOR_NON_BUSINESS_CACHE_KIND = 'creator_non_business';
const CREATOR_NON_BUSINESS_COUNTRY = 'GL';

export function parseJsonObjectSafe(raw) {
  return parseJsonObject(raw, { fallback: null });
}

export function parseJsonArraySafe(raw) {
  return parseJsonArray(raw);
}

export function normalizeProfileVerifiedCandidate(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const meta = parseJsonObjectSafe(row.metadata) || {};
  const domainVerified = row.domain_verified === true
    || row.domainVerified === true
    || meta.domain_verified === true
    || meta.domainVerified === true;
  if (!domainVerified) return null;
  const websiteUrl = String(row.website_url ?? row.websiteUrl ?? meta.website_url ?? '').trim();
  const cleanDom = normalizeExternalDomain(websiteUrl);
  if (!cleanDom) return null;
  return {
    domain: cleanDom,
    entry: {
      username: row.username,
      full_name: row.full_name ?? row.display_name ?? '',
      follower_count: row.follower_count ?? 0,
      is_verified_merchant: Boolean(
        row.is_verified_merchant === true ||
        row.isVerifiedMerchant === true ||
        meta.is_verified_merchant === true ||
        meta.isVerifiedMerchant === true
      ),
      website_url: websiteUrl,
      domain_verified: true
    }
  };
}

/**
 * Pure builder producing `{ by_domain, by_creator, updated_at }` for `trends_cache` (`ws_domain_owners`).
 * Every domain is unconditionally evaluated through `resolveVerifiedDomainOwner` so shared multi-tenant
 * hosts (`amazon.com`, `a.co`, `etsy.com`, `linktr.ee`, `myshopify.com`, `blogspot.com`, etc.) are
 * NEVER recorded in `by_domain` or `by_creator`.
 */
export function buildWorkspaceDomainOwnersPayload({
  domains = [],
  pinOfficialRows = [],
  profileVerifiedRows = [],
  updatedAt = new Date().toISOString()
} = {}) {
  const candidateDomains = new Set();
  for (const rawDom of (Array.isArray(domains) ? domains : [])) {
    const clean = normalizeExternalDomain(typeof rawDom === 'string' ? rawDom : String(rawDom || ''));
    if (clean) candidateDomains.add(clean);
  }

  const pinOfficialByDomain = new Map();
  for (const row of (Array.isArray(pinOfficialRows) ? pinOfficialRows : [])) {
    if (!row || typeof row !== 'object') continue;
    const clean = normalizeExternalDomain(String(row.domain ?? row.clean_domain ?? ''));
    if (!clean) continue;
    const officialObj = parseJsonObjectSafe(row.official_user ?? row.domain_official_user);
    const normalized = normalizeDomainOfficialUser(officialObj);
    if (!normalized) continue;
    candidateDomains.add(clean);
    if (!pinOfficialByDomain.has(clean)) pinOfficialByDomain.set(clean, []);
    pinOfficialByDomain.get(clean).push(normalized);
  }

  const profileByDomain = new Map();
  for (const row of (Array.isArray(profileVerifiedRows) ? profileVerifiedRows : [])) {
    const normalized = normalizeProfileVerifiedCandidate(row);
    if (!normalized) continue;
    if (!profileByDomain.has(normalized.domain)) profileByDomain.set(normalized.domain, []);
    profileByDomain.get(normalized.domain).push(normalized.entry);
  }

  const byDomain = {};
  const creatorDomainsMap = new Map();
  const sortedDomains = Array.from(candidateDomains).sort((a, b) => a.localeCompare(b));

  for (const cleanDom of sortedDomains) {
    const resolved = resolveVerifiedDomainOwner({
      domain: cleanDom,
      pinOfficialUsers: pinOfficialByDomain.get(cleanDom) || [],
      profileVerifiedOwners: profileByDomain.get(cleanDom) || []
    });
    if (!resolved.verified || !resolved.username || resolved.isSharedHost) continue;
    byDomain[cleanDom] = {
      username: resolved.username,
      full_name: resolved.full_name || '',
      follower_count: resolved.follower_count ?? 0,
      is_verified_merchant: Boolean(resolved.is_verified_merchant),
      verified: true,
      source: resolved.source
    };
    if (!creatorDomainsMap.has(resolved.username)) {
      creatorDomainsMap.set(resolved.username, new Set());
    }
    creatorDomainsMap.get(resolved.username).add(cleanDom);
  }

  const byCreator = {};
  for (const handle of Array.from(creatorDomainsMap.keys()).sort((a, b) => a.localeCompare(b))) {
    byCreator[handle] = Array.from(creatorDomainsMap.get(handle)).sort((a, b) => a.localeCompare(b));
  }

  return { by_domain: byDomain, by_creator: byCreator, updated_at: updatedAt };
}

/**
 * Resolves the canonical 5-field official-owner envelope for a leaderboard row or domain dossier.
 * Defense-in-depth: ALWAYS passes through `resolveVerifiedDomainOwner` so shared hosts cannot slip in.
 */
export function resolveDomainOwnerFields(rawDomain, {
  cachedOwnerEntry = null,
  pinOfficialUsers = [],
  profileVerifiedOwners = []
} = {}) {
  const domStr = String(rawDomain || '').trim().toLowerCase();
  if (!domStr || domStr === 'uploaded by user' || domStr === 'uploaded-by-user' || domStr === 'organic') {
    return {
      official_owner_username: null,
      official_owner_full_name: null,
      official_owner_verified: false,
      official_owner_source: 'unverified',
      is_shared_host: false
    };
  }

  const effPinUsers = Array.isArray(pinOfficialUsers) ? [...pinOfficialUsers] : [];
  const effProfiles = Array.isArray(profileVerifiedOwners) ? [...profileVerifiedOwners] : [];
  const cachedObj = parseJsonObjectSafe(cachedOwnerEntry);
  const cachedRejected = Boolean(
    cachedObj && (
      cachedObj.source === 'unverified' ||
      cachedObj.source === 'shared_host_rejected' ||
      (Object.hasOwn(cachedObj, 'verified') && cachedObj.verified !== true) ||
      (Object.hasOwn(cachedObj, 'domain_verified') && cachedObj.domain_verified !== true) ||
      (Object.hasOwn(cachedObj, 'domainVerified') && cachedObj.domainVerified !== true)
    )
  );
  if (cachedObj && cachedObj.username && !cachedRejected) {
    const normalizedCached = normalizeDomainOfficialUser(cachedObj);
    if (normalizedCached) {
      if (cachedObj.source === 'profile_verified') effProfiles.push(normalizedCached);
      else effPinUsers.push(normalizedCached);
    }
  }

  const resolved = resolveVerifiedDomainOwner({
    domain: domStr,
    pinOfficialUsers: effPinUsers,
    profileVerifiedOwners: effProfiles
  });

  return {
    official_owner_username: resolved.username || null,
    official_owner_full_name: resolved.full_name || null,
    official_owner_verified: Boolean(resolved.verified),
    official_owner_source: resolved.source,
    is_shared_host: Boolean(resolved.isSharedHost)
  };
}

/**
 * Ensures `sample_accounts` remains a lowercase string array (<= 5 entries, `chk_dir_sample_accounts_arr`
 * compatible) with the verified non-shared `official_owner_username` strictly prioritized at index `0`.
 */
export function prioritizeSampleAccounts(sampleAccounts, ownerFields = null) {
  const seen = new Set();
  const out = [];
  const pushHandle = (raw) => {
    const clean = String(raw || '').trim().replace(/^@+/, '').trim().toLowerCase();
    if (!clean || clean.startsWith('preview_') || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };

  if (
    ownerFields &&
    ownerFields.official_owner_verified === true &&
    ownerFields.official_owner_username &&
    ownerFields.is_shared_host !== true
  ) {
    pushHandle(ownerFields.official_owner_username);
  }
  for (const item of (Array.isArray(sampleAccounts) ? sampleAccounts : [])) {
    pushHandle(item);
    if (out.length >= 5) break;
  }
  return out.slice(0, 5);
}

function isPersonalNonBusinessPayload(rawPayload) {
  const obj = parseJsonObjectSafe(rawPayload);
  if (!obj) return false;
  if (obj.is_personal_account === true) return true;
  const cls = String(obj.classification || '').trim().toLowerCase();
  return cls === 'personal' || cls === 'non_business';
}

function normalizeCreatorStatusHandles(usernames = []) {
  const seen = new Set();
  const out = [];
  for (const raw of (Array.isArray(usernames) ? usernames : [])) {
    const clean = normalizePinterestUsername(raw);
    if (!clean || clean.startsWith('preview_') || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * Single batched indexed SQL lookup returning `Map<handle, { is_tracked_in_workspace: boolean, is_personal_account: boolean }>`
 * for all candidate handles in `workspaceId`, guaranteeing `/creators/@handle` returns HTTP 200.
 */
export async function loadWorkspaceCreatorStatuses(sql, workspaceId, usernames = [], { guardQueryTimeout = null } = {}) {
  const statusMap = new Map();
  const wid = parseStrictPositiveInt(workspaceId);
  const handles = normalizeCreatorStatusHandles(usernames);
  if (typeof sql !== 'function' || !wid || handles.length === 0) return statusMap;

  for (const h of handles) {
    statusMap.set(h, { is_tracked_in_workspace: false, is_personal_account: false, is_removed_404: false, profile_status: 'active' });
  }

  let rows = [];
  try {
    rows = await sql`
      WITH target_handles AS (
        SELECT UNNEST(${handles}::text[]) AS handle
      )
      SELECT
        th.handle,
        tc.payload AS non_business_payload,
        cp.id AS competitor_id,
        cp.profile_status,
        cp.deleted_at,
        cp.last_synced_at,
        cp.monthly_reach,
        cp.profile_views,
        cp.metadata AS profile_metadata,
        (
          cp.id IS NOT NULL
          AND COALESCE(cp.profile_status, 'active') NOT IN ('personal', 'removed_404')
          AND cp.deleted_at IS NULL
          AND (
            cp.last_synced_at IS NULL
            OR (
              (COALESCE(cp.monthly_reach, 0) > 0 OR COALESCE(cp.profile_views, 0) > 0)
              AND NOT (COALESCE(cp.monthly_reach, 0) = 1 AND COALESCE(cp.profile_views, 0) = 1)
            )
          )
          AND (
            EXISTS (
              SELECT 1
              FROM folder_competitor_items fci
              JOIN keyword_folders kf ON kf.id = fci.folder_id
              WHERE fci.competitor_id = cp.id
                AND fci.workspace_id = ${wid}
                AND kf.workspace_id = ${wid}
                AND fci.is_active = TRUE
            )
            OR EXISTS (
              SELECT 1
              FROM workspace_watchlist ww
              WHERE ww.workspace_id = ${wid}
                AND ww.entity_type = 'creator'
                AND ww.entity_key = th.handle
            )
          )
        ) AS is_enrolled_active_business
      FROM target_handles th
      LEFT JOIN competitor_profiles cp ON cp.username = th.handle
      LEFT JOIN trends_cache tc
        ON tc.cache_kind = ${CREATOR_NON_BUSINESS_CACHE_KIND}
       AND tc.country = ${CREATOR_NON_BUSINESS_COUNTRY}
       AND tc.filter_key = th.handle
       AND tc.expires_at > NOW();
    `;
  } catch (err) {
    if (typeof guardQueryTimeout === 'function') {
      guardQueryTimeout(err, 'workspace_creator_statuses');
      return new Map();
    }
    throw err;
  }

  for (const r of (Array.isArray(rows) ? rows : [])) {
    const handle = normalizePinterestUsername(r?.handle);
    if (!handle || !statusMap.has(handle)) continue;
    const isPersonal = Boolean(
      r.is_personal_account === true ||
      r.profile_status === 'personal' ||
      isPersonalNonBusinessPayload(r.non_business_payload)
    );
    const isRemoved = Boolean(
      r.profile_status === 'removed_404' ||
      r.deleted_at != null
    );
    const profileStatus = isRemoved ? 'removed_404' : (isPersonal ? 'personal' : (r.profile_status || 'active'));
    const isTracked = Boolean(!isPersonal && !isRemoved && (r.is_enrolled_active_business === true || r.is_tracked_in_workspace === true));
    statusMap.set(handle, {
      is_tracked_in_workspace: isTracked,
      is_personal_account: isPersonal,
      is_removed_404: isRemoved,
      profile_status: profileStatus
    });
  }

  return statusMap;
}

/**
 * Resolves nullable `{ is_tracked_in_workspace, is_personal_account, is_removed_404, profile_status }` flags for one creator handle.
 */
export function resolveCreatorStatusFlags(rawUsername, statusMap = null, {
  explicitTracked = undefined,
  explicitPersonal = undefined
} = {}) {
  const clean = normalizePinterestUsername(rawUsername);
  if (!clean || clean.startsWith('preview_')) {
    return { is_tracked_in_workspace: null, is_personal_account: null, is_removed_404: false, profile_status: null };
  }
  const hasExplicitTracked = typeof explicitTracked === 'boolean';
  const hasExplicitPersonal = typeof explicitPersonal === 'boolean';
  if (statusMap instanceof Map && statusMap.has(clean)) {
    const entry = statusMap.get(clean);
    const isRemoved = Boolean(entry.is_removed_404 === true || entry.profile_status === 'removed_404');
    const isPersonal = hasExplicitPersonal ? explicitPersonal : Boolean(entry.is_personal_account);
    const isTracked = (isPersonal || isRemoved)
      ? false
      : (hasExplicitTracked ? explicitTracked : Boolean(entry.is_tracked_in_workspace));
    const profileStatus = isRemoved ? 'removed_404' : (isPersonal ? 'personal' : (entry.profile_status || 'active'));
    return {
      is_tracked_in_workspace: isTracked,
      is_personal_account: isPersonal,
      is_removed_404: isRemoved,
      profile_status: profileStatus
    };
  }
  const isPersonal = hasExplicitPersonal ? explicitPersonal : null;
  return {
    is_tracked_in_workspace: hasExplicitTracked ? (explicitPersonal === true ? false : explicitTracked) : null,
    is_personal_account: isPersonal,
    is_removed_404: false,
    profile_status: isPersonal === true ? 'personal' : null
  };
}
