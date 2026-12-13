/**
 * src/modules/fanout/creator-metrics-due-sql.mjs
 *
 * Shared Prong 1 (`creator-profile-metrics`) due-eligibility predicate, valid-handle filter,
 * `trends_cache` negative-tombstone cooldown (`cache_kind = 'creator_profile_neg'`, `country = 'GL'`),
 * and `competitor_profiles.metadata.profile_metrics_attempted_at` cooldown stamping (`< 150 LOC`).
 *
 * Imported by BOTH `src/modules/fanout/fanout-due-probes.mjs` and
 * `scripts/lib/creator-profile-metrics-queries.mjs` + `scripts/creator-profile-metrics.mjs`
 * to guarantee strict 1-to-1 due-predicate parity and zero `cp.id IS NULL` / transient loops.
 */

import { jsonbParam } from '../../db/client.mjs';
import { assertSafeTableAlias } from '../../lib/sql-guards.mjs';
import {
  RESERVED_PINTEREST_HANDLES,
  INVALID_CREATOR_HANDLE_PREFIXES,
  normalizePinterestUsername
} from '../../domain/normalizers.mjs';

const CREATOR_METRICS_DUE_HOURS = 20;
const CREATOR_PROFILE_NEG_CACHE_KIND = 'creator_profile_neg';
const CREATOR_PROFILE_NEG_COUNTRY = 'GL';
export const CREATOR_NON_BUSINESS_CACHE_KIND = 'creator_non_business';
const CREATOR_HANDLE_PG_RE = '^[a-z0-9][a-z0-9._-]{1,49}$';
const escapeRegexLiteral = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const BLOCKED_CREATOR_PREFIX_RE = `^(${INVALID_CREATOR_HANDLE_PREFIXES.map(escapeRegexLiteral).join('|')})`;
const BLOCKED_HANDLE_ARRAY = Object.freeze([...RESERVED_PINTEREST_HANDLES].sort());
const ISO_TS_PREFIX_RE = '^[0-9]{4}-[0-9]{2}-[0-9]{2}T';

export const CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS = 24 * 3600;
export const CREATOR_PROFILE_NEG_TRANSIENT_TTL_SECONDS = 60 * 60;

/**
 * Canonical predicate excluding `Removed · 404` business tombstones from routine 20h sweeps
 * and 20-worker background probes (`cp.id IS NULL` rows pass cleanly on `LEFT JOIN`).
 */
export function creatorNotRemoved404Sql(sql, cpAlias = 'cp') {
  const a = assertSafeTableAlias(cpAlias);
  if (typeof sql === 'function' && typeof sql.unsafe === 'function') {
    const actCol = sql.unsafe(`${a}.activity_status`);
    const metaCol = sql.unsafe(`${a}.metadata`);
    return sql`(
      COALESCE(${actCol}, 'active') <> 'removed_404'
      AND COALESCE(${metaCol}->>'profile_status', '') NOT IN ('removed_404', 'not_found', 'gone')
    )`;
  }
  const raw = `(COALESCE(${a}.activity_status, 'active') <> 'removed_404' AND COALESCE(${a}.metadata->>'profile_status', '') NOT IN ('removed_404', 'not_found', 'gone'))`;
  return { __sqlFrag: true, strings: [raw], raw: [raw], args: [], toString: () => raw };
}

/**
 * Canonical valid-handle filter over CTE alias `vh.username`
 * (must be normalized lowercase without leading `@`).
 */
export function buildValidCreatorHandleWhereSql(sql) {
  return sql`(
    vh.username !~ ${BLOCKED_CREATOR_PREFIX_RE}
    AND vh.username ~ ${CREATOR_HANDLE_PG_RE}
    AND NOT (vh.username = ANY(${BLOCKED_HANDLE_ARRAY}::text[]))
  )`;
}

/**
 * Canonical 1-to-1 Prong 1 due-eligibility predicate over `vh.username` + `LEFT JOIN competitor_profiles cp`:
 * - Unified `20 hours` refresh cadence for all synced profiles (incl. Watchlist-protected `(0,0,0)` rows)
 * - Strict `60 minutes` `metadata.profile_metrics_attempted_at` retry cooldown on existing `cp` rows
 * - Excludes handles with an active `trends_cache` `'creator_profile_neg'` (`country = 'GL'`, `expires_at > NOW()`)
 *   tombstone/cooldown when `!forceRefresh`
 */
export function buildCreatorProfileDueWhereSql(sql, { forceRefresh = false } = {}) {
  if (forceRefresh) return sql`TRUE`;
  const notRemovedSql = creatorNotRemoved404Sql(sql, 'cp');
  return sql`(
    CASE
      WHEN (
        ${notRemovedSql}
        AND (
          cp.id IS NULL
          OR cp.last_synced_at IS NULL
          OR cp.last_synced_at <= NOW() - make_interval(hours => ${CREATOR_METRICS_DUE_HOURS})
        )
      ) THEN (
        (
          cp.id IS NULL
          OR cp.metadata IS NULL
          OR jsonb_typeof(cp.metadata) <> 'object'
          OR NOT (cp.metadata ? 'profile_metrics_attempted_at')
          OR (
            CASE
              WHEN COALESCE(cp.metadata->>'profile_metrics_attempted_at', '') ~ ${ISO_TS_PREFIX_RE}
                THEN (cp.metadata->>'profile_metrics_attempted_at')::timestamptz <= NOW() - INTERVAL '60 minutes'
              ELSE TRUE
            END
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM trends_cache tc_neg
          WHERE tc_neg.cache_kind IN (${CREATOR_PROFILE_NEG_CACHE_KIND}, ${CREATOR_NON_BUSINESS_CACHE_KIND})
            AND tc_neg.country = ${CREATOR_PROFILE_NEG_COUNTRY}
            AND tc_neg.filter_key = vh.username
            AND tc_neg.expires_at > NOW()
        )
      )
      ELSE FALSE
    END
  )`;
}

/**
 * Batch-upserts dead/404 (`24h`) or transient (`60m`) negative cooldown rows into `trends_cache`
 * (`cache_kind = 'creator_profile_neg'`, `country = 'GL'`) for `cp.id IS NULL` / pruned handles.
 */
export async function upsertCreatorProfileNegCacheBatch(sql, entries = []) {
  if (typeof sql !== 'function' || !Array.isArray(entries) || entries.length === 0) return 0;
  const attemptedAt = new Date().toISOString();
  const deduped = new Map();
  for (const entry of entries) {
    const clean = normalizePinterestUsername(entry?.username);
    if (!clean) continue;
    const status = String(entry?.status || 'transient_error').trim().toLowerCase() || 'transient_error';
    const rawTtl = Number(entry?.ttlSeconds);
    const ttlSeconds = Number.isFinite(rawTtl) && rawTtl >= 60
      ? Math.min(7 * 86400, Math.trunc(rawTtl))
      : CREATOR_PROFILE_NEG_TRANSIENT_TTL_SECONDS;
    const prev = deduped.get(clean);
    if (!prev || ttlSeconds >= prev.ttl_seconds) {
      deduped.set(clean, {
        filter_key: clean.slice(0, 255),
        payload: { status, attempted_at: attemptedAt },
        ttl_seconds: ttlSeconds
      });
    }
  }
  if (deduped.size === 0) return 0;
  const rows = Array.from(deduped.values()).sort((a, b) => a.filter_key.localeCompare(b.filter_key));
  await sql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    SELECT
      ${CREATOR_PROFILE_NEG_CACHE_KIND},
      ${CREATOR_PROFILE_NEG_COUNTRY},
      r.filter_key,
      r.payload,
      NOW() + make_interval(secs => r.ttl_seconds::double precision),
      NOW()
    FROM jsonb_to_recordset(${jsonbParam(sql, rows)}) AS r(
      filter_key text,
      payload jsonb,
      ttl_seconds double precision
    )
    WHERE r.filter_key IS NOT NULL AND r.filter_key <> ''
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = EXCLUDED.payload,
      expires_at = EXCLUDED.expires_at,
      updated_at = NOW();
  `;
  return rows.length;
}

/**
 * Clears any prior `'creator_profile_neg'` cooldown entries after live profile hydration succeeds.
 */
export async function deleteCreatorProfileNegCacheBatch(sql, usernames = []) {
  if (typeof sql !== 'function' || !Array.isArray(usernames) || usernames.length === 0) return 0;
  const cleanUsers = Array.from(new Set(
    usernames
      .map((u) => normalizePinterestUsername(u))
      .filter(Boolean)
      .map((u) => u.slice(0, 255))
  )).sort();
  if (cleanUsers.length === 0) return 0;
  await sql`
    DELETE FROM trends_cache
    WHERE cache_kind = ${CREATOR_PROFILE_NEG_CACHE_KIND}
      AND country = ${CREATOR_PROFILE_NEG_COUNTRY}
      AND filter_key = ANY(${cleanUsers}::text[]);
  `;
  return cleanUsers.length;
}

/**
 * Stamps `metadata.profile_metrics_attempted_at` on existing `competitor_profiles` rows
 * after transient fetch failures to enforce the 60-minute retry cooldown.
 */
export async function stampCreatorProfileAttemptedBatch(sql, competitorIds = [], attemptedAt = new Date().toISOString()) {
  if (typeof sql !== 'function' || !Array.isArray(competitorIds) || competitorIds.length === 0) return 0;
  const cleanIds = Array.from(new Set(
    competitorIds.map(Number).filter((id) => Number.isInteger(id) && id > 0)
  )).sort((a, b) => a - b);
  if (cleanIds.length === 0) return 0;
  const patch = { profile_metrics_attempted_at: String(attemptedAt || new Date().toISOString()) };
  await sql`
    UPDATE competitor_profiles
    SET metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END)
          || ${jsonbParam(sql, patch)},
        updated_at = NOW()
    WHERE id = ANY(${cleanIds}::int[]);
  `;
  return cleanIds.length;
}

/**
 * Classifies a zero-cookie `fetchUserResource` / `fetchUserProfileUnauth` response for the
 * Pre-Insertion Personal Account & Dead-Shell Gate (`business | personal | dead_shell | not_found | transient_error`).
 */
export function classifyFetchedCreatorProfile(res, fallbackHandle = '') {
  const handle = normalizePinterestUsername(res?.username || fallbackHandle) || '';
  if (!res || typeof res !== 'object') {
    return { handle, classification: 'transient_error', is_personal_account: false, eligible: false, shouldCache30d: false, httpStatus: null, payload: null };
  }
  if (!res.ok) {
    const rawStatus = Number(res.httpStatus ?? res.status ?? 0) || null;
    if (res.notFound === true || rawStatus === 404 || rawStatus === 410 || res.error === 'user_not_found') {
      const httpStatus = rawStatus === 410 ? 410 : 404;
      return {
        handle,
        classification: 'not_found',
        is_personal_account: false,
        eligible: false,
        shouldCache30d: true,
        httpStatus,
        payload: {
          handle,
          classification: 'not_found',
          is_personal_account: false,
          http_status: httpStatus
        }
      };
    }
    return { handle, classification: 'transient_error', is_personal_account: false, eligible: false, shouldCache30d: false, httpStatus: rawStatus, payload: null };
  }

  const monthlyReach = Number(res.monthly_reach ?? res.total_audience ?? 0) || 0;
  const profileViews = Number(res.profile_views ?? res.monthly_views ?? 0) || 0;
  const totalPins = Number(res.total_pins ?? res.pin_count ?? 0) || 0;
  const totalBoards = Number(res.total_boards ?? res.board_count ?? 0) || 0;
  const followerCount = Number(res.follower_count ?? 0) || 0;
  const accountType = String(res.account_type || '').trim().toLowerCase();
  const hasNoBusinessReach = monthlyReach <= 0 && profileViews <= 0;
  const isOneOneSentinel = monthlyReach === 1 && profileViews === 1;
  const isZeroOrOneShellCounts = (totalPins === 0 && totalBoards === 0) || (totalPins === 1 && totalBoards === 1);

  const buildCachePayload = (classification) => ({
    handle,
    classification,
    is_personal_account: classification === 'personal',
    http_status: 200,
    display_name: res.display_name || null,
    avatar_url: res.avatar_url || null,
    website_url: res.website_url || null,
    domain_verified: res.domain_verified === true,
    is_verified_merchant: res.is_verified_merchant === true,
    follower_count: followerCount,
    total_pins: totalPins,
    total_boards: totalBoards
  });

  if (accountType === 'personal') {
    return { handle, classification: 'personal', is_personal_account: true, eligible: false, shouldCache30d: true, httpStatus: 200, payload: buildCachePayload('personal') };
  }
  if (
    (isZeroOrOneShellCounts && (hasNoBusinessReach || isOneOneSentinel) && followerCount <= 1) ||
    isOneOneSentinel
  ) {
    return { handle, classification: 'dead_shell', is_personal_account: false, eligible: false, shouldCache30d: true, httpStatus: 200, payload: buildCachePayload('dead_shell') };
  }
  if (hasNoBusinessReach) {
    return { handle, classification: 'personal', is_personal_account: true, eligible: false, shouldCache30d: true, httpStatus: 200, payload: buildCachePayload('personal') };
  }
  return { handle, classification: 'business', is_personal_account: false, eligible: true, shouldCache30d: false, httpStatus: 200, payload: null };
}

/**
 * Batch PK lookup of active 30-day `'creator_non_business'` cache rows in `public.trends_cache`.
 */
export async function lookupCreatorNonBusinessCacheBatch(sql, usernames = []) {
  const result = new Map();
  if (typeof sql !== 'function' || !Array.isArray(usernames) || usernames.length === 0) return result;
  const cleanUsers = Array.from(new Set(
    usernames.map((u) => normalizePinterestUsername(u)).filter(Boolean).map((u) => u.slice(0, 255))
  )).sort();
  if (cleanUsers.length === 0) return result;

  const rows = await sql`
    SELECT filter_key, payload, expires_at
    FROM trends_cache
    WHERE cache_kind = ${CREATOR_NON_BUSINESS_CACHE_KIND}
      AND country = ${CREATOR_PROFILE_NEG_COUNTRY}
      AND filter_key = ANY(${cleanUsers}::text[])
      AND expires_at > NOW();
  `;
  for (const r of (Array.isArray(rows) ? rows : [])) {
    const key = normalizePinterestUsername(r?.filter_key);
    if (!key) continue;
    const rawPayload = r?.payload;
    let payload = {};
    if (rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) payload = rawPayload;
    else if (typeof rawPayload === 'string' && rawPayload.trim()) {
      try {
        const parsed = JSON.parse(rawPayload);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) payload = parsed;
      } catch (_) {}
    }
    result.set(key, { ...payload, handle: payload.handle || key, expires_at: r?.expires_at || null });
  }
  return result;
}

/**
 * Batch-upserts 30-day `'creator_non_business'` entries (`personal | dead_shell | not_found`)
 * into `public.trends_cache` (`country = 'GL'`, strict JSON object payload via `jsonbParam`).
 */
export async function upsertCreatorNonBusinessCacheBatch(sql, entries = []) {
  if (typeof sql !== 'function' || !Array.isArray(entries) || entries.length === 0) return 0;
  const cachedAt = new Date().toISOString();
  const deduped = new Map();
  for (const entry of entries) {
    const clean = normalizePinterestUsername(entry?.handle || entry?.username);
    if (!clean) continue;
    const classification = String(entry?.classification || entry?.payload?.classification || 'personal').trim().toLowerCase();
    const basePayload = (entry?.payload && typeof entry.payload === 'object' && !Array.isArray(entry.payload))
      ? entry.payload
      : entry;
    const payloadObj = {
      handle: clean,
      classification,
      is_personal_account: classification === 'personal' || basePayload?.is_personal_account === true,
      http_status: Number(basePayload?.http_status ?? entry?.httpStatus ?? (classification === 'not_found' ? 404 : 200)) || 200,
      ...(basePayload?.display_name !== undefined ? { display_name: basePayload.display_name } : {}),
      ...(basePayload?.avatar_url !== undefined ? { avatar_url: basePayload.avatar_url } : {}),
      ...(basePayload?.website_url !== undefined ? { website_url: basePayload.website_url } : {}),
      ...(basePayload?.domain_verified !== undefined ? { domain_verified: Boolean(basePayload.domain_verified) } : {}),
      ...(basePayload?.is_verified_merchant !== undefined ? { is_verified_merchant: Boolean(basePayload.is_verified_merchant) } : {}),
      ...(basePayload?.follower_count !== undefined ? { follower_count: Number(basePayload.follower_count || 0) } : {}),
      ...(basePayload?.total_pins !== undefined ? { total_pins: Number(basePayload.total_pins || 0) } : {}),
      ...(basePayload?.total_boards !== undefined ? { total_boards: Number(basePayload.total_boards || 0) } : {}),
      cached_at: cachedAt
    };
    deduped.set(clean, { filter_key: clean.slice(0, 255), payload: payloadObj });
  }
  if (deduped.size === 0) return 0;
  const rows = Array.from(deduped.values()).sort((a, b) => a.filter_key.localeCompare(b.filter_key));
  await sql`
    INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
    SELECT
      ${CREATOR_NON_BUSINESS_CACHE_KIND},
      ${CREATOR_PROFILE_NEG_COUNTRY},
      r.filter_key,
      r.payload,
      NOW() + INTERVAL '30 days',
      NOW()
    FROM jsonb_to_recordset(${jsonbParam(sql, rows)}) AS r(
      filter_key text,
      payload jsonb
    )
    WHERE r.filter_key IS NOT NULL AND r.filter_key <> ''
    ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET
      payload = EXCLUDED.payload,
      expires_at = EXCLUDED.expires_at,
      updated_at = NOW();
  `;
  return rows.length;
}

/**
 * Clears `'creator_non_business'` rows when a handle proves to be a live business account.
 */
export async function deleteCreatorNonBusinessCacheBatch(sql, usernames = []) {
  if (typeof sql !== 'function' || !Array.isArray(usernames) || usernames.length === 0) return 0;
  const cleanUsers = Array.from(new Set(
    usernames.map((u) => normalizePinterestUsername(u)).filter(Boolean).map((u) => u.slice(0, 255))
  )).sort();
  if (cleanUsers.length === 0) return 0;
  await sql`
    DELETE FROM trends_cache
    WHERE cache_kind = ${CREATOR_NON_BUSINESS_CACHE_KIND}
      AND country = ${CREATOR_PROFILE_NEG_COUNTRY}
      AND filter_key = ANY(${cleanUsers}::text[]);
  `;
  return cleanUsers.length;
}
