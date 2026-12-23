/**
 * src/modules/domains/whois-batch-upsert.mjs
 *
 * Layer L4 batched `domain_facts` WHOIS SELECT & UPSERT helpers (`<= 200 NL`, 0 SCCs).
 * Collapses per-domain SELECT + INSERT round-trips (`20,400 -> ~800` queries per 25-domain batch)
 * with deterministic `domain ASC` sorting, `jsonbParam(sql, sorted)` OID 3802, Sacred Non-Overwrite
 * Law, exponential backoff (`whois_fail_count`, `whois_retry_after`), `crt_sh` downgrade protection,
 * and HOT `WHERE` guard.
 */

import { jsonbParam } from '../../db/client.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import {
  clampPgInt4,
  clampPgVarchar,
  toFiniteNumberOr,
  toSafePgIsoTimestamp
} from '../../domain/pg-payload-guards.mjs';
import { DOMAIN_RETRY_COOLDOWN_MINUTES } from './enrichment-scope-sql.mjs';
import {
  buildWhoisBackoffInitSql,
  buildWhoisConflictUpdateSql
} from './domain-backoff-sql.mjs';

/**
 * Single batched SELECT loading existing WHOIS cache state + PG-anchored `whois_is_fresh`
 * boolean (respecting `whois_retry_after > NOW()` and 24h fallback) for up to 25+ domains.
 */
export async function loadDomainFactsWhoisBatchSql(sql, domains = []) {
  const result = new Map();
  if (typeof sql !== 'function' || !Array.isArray(domains) || domains.length === 0) {
    return result;
  }
  const cleanDomains = [...new Set(domains.map((d) => normalizeExternalDomain(d)).filter(Boolean))].sort();
  if (cleanDomains.length === 0) return result;
  const referenceTime = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString();

  const rows = await sql`
    SELECT
      domain,
      domain_created_at,
      domain_created_at AS registered_at,
      updated_at_whois,
      domain_expires_at,
      domain_expires_at AS expires_at,
      lookup_source,
      COALESCE(lookup_status, 'pending') AS lookup_status,
      COALESCE(NULLIF(lookup_status, 'pending'), 'unchecked') AS age_status,
      whois_fail_count,
      whois_retry_after,
      whois_checked_at AS checked_at,
      CASE
        WHEN domain_created_at IS NOT NULL THEN GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - domain_created_at)) / 86400))::int
        ELSE age_days
      END AS age_days,
      CASE
        WHEN domain_created_at IS NOT NULL THEN LEAST(999.99, GREATEST(0::numeric, ROUND((EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - domain_created_at)) / 31557600)::numeric, 2)))
        ELSE age_years
      END AS age_years,
      (
        lookup_status = 'resolved'
        OR domain_created_at IS NOT NULL
        OR (whois_retry_after IS NOT NULL AND whois_retry_after > NOW())
        OR (whois_retry_after IS NULL AND whois_checked_at IS NOT NULL AND whois_checked_at > NOW() - make_interval(mins => ${DOMAIN_RETRY_COOLDOWN_MINUTES}))
        OR (lookup_status = 'failed' AND whois_retry_after IS NULL AND COALESCE(whois_checked_at, updated_at) > NOW() - make_interval(mins => ${DOMAIN_RETRY_COOLDOWN_MINUTES}))
      ) AS whois_is_fresh
    FROM domain_facts
    WHERE domain = ANY(${cleanDomains}::text[]);
  `;
  for (const row of (Array.isArray(rows) ? rows : [])) {
    const dom = normalizeExternalDomain(row?.domain);
    if (dom) result.set(dom, row);
  }
  return result;
}

/**
 * Single batched `jsonb_to_recordset` UPSERT persisting pre-verified WHOIS rows into shared
 * `domain_facts (domain)` sorted deterministically by `domain ASC` (zero cross-shard deadlocks).
 */
export async function upsertDomainFactsWhoisBatchSql(sql, records = [], { forceRefresh = false } = {}) {
  if (typeof sql !== 'function' || !Array.isArray(records) || records.length === 0) {
    return [];
  }
  const byDomain = new Map();
  for (const r of records) {
    const dom = normalizeExternalDomain(r?.domain);
    if (!dom) continue;
    const status = r.lookup_status === 'resolved' ? 'resolved' : 'failed';
    const safeAgeYears = toFiniteNumberOr(r.age_years, null, { min: 0, max: 999.99 });
    byDomain.set(dom, {
      domain: dom,
      domain_created_at: toSafePgIsoTimestamp(r.domain_created_at, { minYear: 1985, maxYear: 2100 }),
      updated_at_whois: toSafePgIsoTimestamp(r.updated_at_whois, { minYear: 1970, maxYear: 2100 }),
      domain_expires_at: toSafePgIsoTimestamp(r.domain_expires_at, { minYear: 1970, maxYear: 2100 }),
      age_days: clampPgInt4(r.age_days, { fallback: null, min: 0, max: 2147483647 }),
      age_years: safeAgeYears != null ? Number(safeAgeYears.toFixed(2)) : null,
      lookup_source: r.lookup_source != null ? (clampPgVarchar(r.lookup_source, 32, { trim: true }) || null) : null,
      lookup_status: status
    });
  }
  const sorted = Array.from(byDomain.values()).sort((a, b) => a.domain.localeCompare(b.domain));
  if (sorted.length === 0) return [];

  const initBackoff = buildWhoisBackoffInitSql(sql, sql`x.lookup_status`, { forceRefresh });
  const conflictSql = buildWhoisConflictUpdateSql(sql, { forceRefresh });

  return await sql`
    INSERT INTO domain_facts (
      domain, domain_created_at, updated_at_whois, domain_expires_at,
      age_days, age_years, lookup_source, lookup_status,
      whois_fail_count, whois_retry_after, whois_checked_at, updated_at
    )
    SELECT
      x.domain, x.domain_created_at, x.updated_at_whois, x.domain_expires_at,
      x.age_days, x.age_years, x.lookup_source, x.lookup_status,
      ${initBackoff.failCountSql}, ${initBackoff.retryAfterSql}, NOW(), NOW()
    FROM jsonb_to_recordset(${jsonbParam(sql, sorted)}) AS x(
      domain text,
      domain_created_at timestamptz,
      updated_at_whois timestamptz,
      domain_expires_at timestamptz,
      age_days int,
      age_years numeric,
      lookup_source text,
      lookup_status text
    )
    ON CONFLICT (domain) DO UPDATE SET
      ${conflictSql.setSql},
      updated_at = NOW()
    WHERE ${conflictSql.whereSql}
    RETURNING
      domain, domain_created_at, domain_created_at AS registered_at,
      updated_at_whois, domain_expires_at, domain_expires_at AS expires_at,
      lookup_source, lookup_status,
      COALESCE(NULLIF(lookup_status, 'pending'), 'unchecked') AS age_status,
      whois_fail_count, whois_retry_after, whois_checked_at AS checked_at,
      CASE
        WHEN domain_created_at IS NOT NULL THEN GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (NOW() - domain_created_at)) / 86400))::int
        ELSE age_days
      END AS age_days,
      CASE
        WHEN domain_created_at IS NOT NULL THEN LEAST(999.99, GREATEST(0::numeric, ROUND((EXTRACT(EPOCH FROM (NOW() - domain_created_at)) / 31557600)::numeric, 2)))
        ELSE age_years
      END AS age_years;
  `;
}
