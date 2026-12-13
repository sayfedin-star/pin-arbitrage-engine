/**
 * src/modules/domains/domain-official-owners-cache.mjs
 *
 * Workspace Verified Domain Owner Materialization & `< 0.1 ms` `trends_cache` Store (`< 360 LOC`).
 *
 * Zero-DDL persistence in `public.trends_cache`:
 * - Composite PK: `(cache_kind = 'ws_domain_owners', country = 'GL', filter_key = String(workspaceId))`
 * - `expires_at = NOW() + INTERVAL '30 days'`
 * - `payload`: `{ by_domain, by_creator, updated_at }`
 *
 * Strictly delegates every ownership decision to `L0` `resolveVerifiedDomainOwner` &
 * `isSharedMultiTenantHost` so shared multi-tenant hosts are NEVER assigned a single owner.
 */

import { jsonbParam } from '../../db/client.mjs';
import { parseStrictPositiveInt as parseOptionalWorkspaceId } from '../../lib/validators.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import {
  isSharedMultiTenantHost,
  normalizeDomainOfficialUser,
  resolveVerifiedDomainOwner
} from '../../domain/verified-domain-ownership.mjs';
import {
  canonicalExternalDomainSql,
  canonicalExternalDomainSqlExpr
} from './domain-constants.mjs';
import { sqlFrag } from './rollup-workspace-scope.mjs';

export const WS_DOMAIN_OWNERS_CACHE_KIND = 'ws_domain_owners';
export const WS_DOMAIN_OWNERS_COUNTRY = 'GL';

const CP_CANON_DOMAIN_FRAG = sqlFrag([canonicalExternalDomainSqlExpr('cp.website_url')]);

function parseJsonObjectSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed[0] !== '{') return null;
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch (_) {
      return null;
    }
  }
  return null;
}

function parseJsonArraySafe(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || trimmed[0] !== '[') return [];
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

function normalizeProfileVerifiedCandidate(row) {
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
 * Composable SQL CTE fragment attached inside `refreshSingleWorkspaceRollup`'s single atomic
 * CTE statement to collect pin-level `domain_official_user` and verified `competitor_profiles`
 * signals with zero redundant table scans and zero shared-host literals.
 */
export function buildRollupOwnerSignalsCtesFrag() {
  return sqlFrag`
    pin_official_agg AS (
      SELECT
        dp.clean_domain AS domain,
        jsonb_agg(DISTINCT ump.metadata->'domain_official_user') AS pin_official_users
      FROM deduped_pins dp
      JOIN universal_master_pins ump ON ump.pin_id = dp.pin_id
      WHERE LOWER(dp.clean_domain) <> 'uploaded by user'
        AND jsonb_typeof(ump.metadata->'domain_official_user') = 'object'
        AND NULLIF(BTRIM(ump.metadata->'domain_official_user'->>'username'), '') IS NOT NULL
      GROUP BY dp.clean_domain
    ),
    profile_verified_agg AS (
      SELECT
        cp_dom.domain,
        jsonb_agg(
          jsonb_build_object(
            'username', cp_dom.username,
            'display_name', cp_dom.display_name,
            'website_url', cp_dom.website_url,
            'follower_count', cp_dom.follower_count,
            'metadata', cp_dom.metadata
          )
        ) AS profile_verified_owners
      FROM (
        SELECT
          ${CP_CANON_DOMAIN_FRAG} AS domain,
          cp.username,
          cp.display_name,
          cp.website_url,
          cp.follower_count,
          cp.metadata
        FROM competitor_profiles cp
        WHERE cp.website_url IS NOT NULL
          AND BTRIM(cp.website_url) <> ''
          AND cp.metadata->'domain_verified' = 'true'::jsonb
      ) cp_dom
      WHERE cp_dom.domain IN (SELECT e2.domain FROM enriched e2)
      GROUP BY cp_dom.domain
    )
  `;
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
  const sortedCreators = Array.from(creatorDomainsMap.keys()).sort((a, b) => a.localeCompare(b));
  for (const handle of sortedCreators) {
    byCreator[handle] = Array.from(creatorDomainsMap.get(handle)).sort((a, b) => a.localeCompare(b));
  }

  return {
    by_domain: byDomain,
    by_creator: byCreator,
    updated_at: updatedAt
  };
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
      if (cachedObj.source === 'profile_verified') {
        effProfiles.push(normalizedCached);
      } else {
        effPinUsers.push(normalizedCached);
      }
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

/**
 * Persists materialized `ws_domain_owners` into `public.trends_cache` (using `jsonbParam`),
 * prioritizes verified non-shared owners at index `0` of `domain_intelligence_rollup.sample_accounts`,
 * and additively syncs `claimed_domains` on existing `competitor_profiles` rows.
 */
export async function persistWorkspaceDomainOwnersTx(execSql, workspaceId, rollupRows = [], {
  referenceTime = new Date().toISOString()
} = {}) {
  const wid = parseOptionalWorkspaceId(workspaceId);
  if (!wid || !Array.isArray(rollupRows) || rollupRows.length === 0) {
    return { by_domain: {}, by_creator: {}, updated_at: referenceTime };
  }

  const domains = [];
  const pinOfficialRows = [];
  const profileVerifiedRows = [];
  for (const r of rollupRows) {
    const dom = String(r?.domain || '').trim().toLowerCase();
    if (!dom) continue;
    domains.push(dom);
    for (const u of parseJsonArraySafe(r.pin_official_users)) {
      pinOfficialRows.push({ domain: dom, official_user: u });
    }
    for (const p of parseJsonArraySafe(r.profile_verified_owners)) {
      profileVerifiedRows.push(p);
    }
  }

  const payload = buildWorkspaceDomainOwnersPayload({
    domains,
    pinOfficialRows,
    profileVerifiedRows,
    updatedAt: referenceTime
  });

  await execSql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    VALUES (
      ${WS_DOMAIN_OWNERS_CACHE_KIND},
      ${WS_DOMAIN_OWNERS_COUNTRY},
      ${String(wid)},
      ${jsonbParam(execSql, payload)},
      NOW() + INTERVAL '30 days',
      NOW()
    )
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = EXCLUDED.payload,
      expires_at = EXCLUDED.expires_at,
      updated_at = NOW();
  `;

  const ownerPairs = Object.entries(payload.by_domain)
    .map(([domain, info]) => ({ domain, owner_username: info.username }))
    .sort((a, b) => a.domain.localeCompare(b.domain));

  if (ownerPairs.length > 0) {
    await execSql`
      UPDATE domain_intelligence_rollup dir
      SET sample_accounts = (
        SELECT COALESCE(jsonb_agg(acct ORDER BY ord), '[]'::jsonb)
        FROM (
          SELECT acct, MIN(ord) AS ord
          FROM (
            SELECT x.owner_username AS acct, 0 AS ord
            UNION ALL
            SELECT LOWER(BTRIM(elem)) AS acct, idx::int AS ord
            FROM jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(dir.sample_accounts) = 'array' THEN dir.sample_accounts ELSE '[]'::jsonb END
            ) WITH ORDINALITY AS t(elem, idx)
            WHERE NULLIF(BTRIM(elem), '') IS NOT NULL
          ) combined
          GROUP BY acct
          ORDER BY MIN(ord) ASC
          LIMIT 5
        ) ranked
      )
      FROM jsonb_to_recordset(${jsonbParam(execSql, ownerPairs)}) AS x(domain text, owner_username text)
      WHERE dir.workspace_id = ${wid}
        AND REGEXP_REPLACE(LOWER(dir.domain), '^www\\.', '') = x.domain
        AND COALESCE(dir.sample_accounts->>0, '') IS DISTINCT FROM x.owner_username;
    `;
  }

  const creatorClaimRows = Object.entries(payload.by_creator)
    .map(([username, domainsList]) => ({ username, domains: domainsList }))
    .filter((r) => r.username && Array.isArray(r.domains) && r.domains.length > 0)
    .sort((a, b) => a.username.localeCompare(b.username));

  if (creatorClaimRows.length > 0) {
    await execSql`
      UPDATE competitor_profiles cp
      SET
        metadata = (CASE WHEN jsonb_typeof(cp.metadata) = 'object' THEN cp.metadata ELSE '{}'::jsonb END)
          || jsonb_build_object(
            'claimed_domains',
            COALESCE((
              SELECT jsonb_agg(DISTINCT d ORDER BY d)
              FROM (
                SELECT LOWER(BTRIM(elem)) AS d
                FROM jsonb_array_elements_text(
                  CASE WHEN jsonb_typeof(cp.metadata->'claimed_domains') = 'array' THEN cp.metadata->'claimed_domains' ELSE '[]'::jsonb END
                ) AS elem
                WHERE NULLIF(BTRIM(elem), '') IS NOT NULL
                UNION
                SELECT LOWER(BTRIM(elem)) AS d
                FROM jsonb_array_elements_text(x.domains) AS elem
                WHERE NULLIF(BTRIM(elem), '') IS NOT NULL
              ) merged
            ), '[]'::jsonb)
          ),
        updated_at = NOW()
      FROM jsonb_to_recordset(${jsonbParam(execSql, creatorClaimRows)}) AS x(username text, domains jsonb)
      WHERE LOWER(cp.username) = x.username
        AND NOT (
          CASE WHEN jsonb_typeof(cp.metadata->'claimed_domains') = 'array' THEN cp.metadata->'claimed_domains' ELSE '[]'::jsonb END
          @> x.domains
        );
    `;
  }

  return payload;
}

/**
 * Fast `< 0.1 ms` PK lookup of `ws_domain_owners` (`trends_cache`) + verified `competitor_profiles`
 * for a single domain dossier. Immediately short-circuits with 0 DB calls on organic/shared hosts.
 */
export async function readDossierDomainOwnerSignals(sql, {
  workspaceId = null,
  cleanDomain = '',
  guardQueryTimeout = null
} = {}) {
  const dom = normalizeExternalDomain(cleanDomain);
  if (!dom || isSharedMultiTenantHost(dom)) {
    return { cachedOwnerEntry: null, profileVerifiedOwners: [] };
  }
  const wid = parseOptionalWorkspaceId(workspaceId);
  const catchTimeout = (name) => (err) => (typeof guardQueryTimeout === 'function' ? guardQueryTimeout(err, name) : (() => { throw err; })());

  const [cacheRows, profileRows] = await Promise.all([
    wid !== null
      ? sql`
          SELECT payload->'by_domain'->${dom} AS owner_entry
          FROM trends_cache
          WHERE cache_kind = ${WS_DOMAIN_OWNERS_CACHE_KIND}
            AND country = ${WS_DOMAIN_OWNERS_COUNTRY}
            AND filter_key = ${String(wid)}
            AND expires_at > NOW()
          LIMIT 1;
        `.catch(catchTimeout('ws_domain_owners_cache'))
      : Promise.resolve([]),
    sql`
      SELECT
        cp.username,
        cp.display_name,
        cp.website_url,
        cp.follower_count,
        cp.metadata
      FROM competitor_profiles cp
      WHERE cp.website_url IS NOT NULL
        AND BTRIM(cp.website_url) <> ''
        AND cp.metadata->'domain_verified' = 'true'::jsonb
        AND ${canonicalExternalDomainSql(sql, 'cp.website_url')} = ${dom}
      ORDER BY cp.follower_count DESC NULLS LAST, cp.id ASC
      LIMIT 5;
    `.catch(catchTimeout('domain_verified_profiles'))
  ]);

  const cachedOwnerEntry = parseJsonObjectSafe(cacheRows?.[0]?.owner_entry ?? null);
  const profileVerifiedOwners = (Array.isArray(profileRows) ? profileRows : [])
    .map((r) => normalizeProfileVerifiedCandidate(r)?.entry)
    .filter(Boolean);

  return { cachedOwnerEntry, profileVerifiedOwners };
}
