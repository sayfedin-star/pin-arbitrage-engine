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
import {
  RESERVED_PINTEREST_HANDLES,
  INVALID_CREATOR_HANDLE_PREFIXES,
  normalizePinterestUsername
} from '../../domain/normalizers.mjs';

const CREATOR_METRICS_DUE_HOURS = 20;
const CREATOR_PROFILE_NEG_CACHE_KIND = 'creator_profile_neg';
const CREATOR_PROFILE_NEG_COUNTRY = 'GL';
const CREATOR_HANDLE_PG_RE = '^[a-z0-9][a-z0-9._-]{1,49}$';
const escapeRegexLiteral = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const BLOCKED_CREATOR_PREFIX_RE = `^(${INVALID_CREATOR_HANDLE_PREFIXES.map(escapeRegexLiteral).join('|')})`;
const BLOCKED_HANDLE_ARRAY = Object.freeze([...RESERVED_PINTEREST_HANDLES].sort());
const ISO_TS_PREFIX_RE = '^[0-9]{4}-[0-9]{2}-[0-9]{2}T';

export const CREATOR_PROFILE_NEG_DEAD_TTL_SECONDS = 24 * 3600;
export const CREATOR_PROFILE_NEG_TRANSIENT_TTL_SECONDS = 60 * 60;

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
  return sql`(
    CASE
      WHEN (
        cp.id IS NULL
        OR cp.last_synced_at IS NULL
        OR cp.last_synced_at <= NOW() - make_interval(hours => ${CREATOR_METRICS_DUE_HOURS})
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
          WHERE tc_neg.cache_kind = ${CREATOR_PROFILE_NEG_CACHE_KIND}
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
