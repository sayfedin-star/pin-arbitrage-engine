/**
 * src/modules/domains/whois-resolver.mjs
 *
 * Single-domain WHOIS age cache lookup, 4-tier resolution orchestration,
 * and PostgreSQL persistence into shared `domain_facts (domain)`.
 * Extracted from src/modules/domains/whois-age-service.mjs.
 */

import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactDomain, redactText } from '../../lib/ci-redaction.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import {
  DOMAIN_RETRY_COOLDOWN_MINUTES,
  domainFactsEligibleCteSql
} from './enrichment-scope-sql.mjs';
import { isBatchPreverifiedEligible } from './enrichment-batch-runner.mjs';
import { resolveDomainRegistrationDates } from './whois-transport.mjs';

function tagDatabaseError(err) {
  const wrapped = err instanceof Error ? err : new Error(String(err));
  wrapped.isDbError = true;
  return wrapped;
}

/**
 * Fetch-Once Domain Age & WHOIS Registration Resolver
 * Tier 1: SSRF-guarded HTTPS RDAP primary (authoritative registry RDAP -> rdap.org)
 * Tier 2: SSRF-guarded port-43 TLD Socket WHOIS fallback
 * Tier 3: Fallback gateway (api.domainee.dev)
 * Tier 4: Bounded 2 MiB Certificate Transparency (crt.sh) lower-bound fallback ONLY when unavailable/redacted
 * Enforces 24-hour retry cooldown on failed lookups and strict NULL-wipe immunity on resolved dates/ages.
 */
export async function fetchAndCacheDomainAge(sql, rawDomain, {
  forceRefresh = false,
  fastPath = false,
  throwOnDbError = false,
  workspaceId = null,
  preverifiedEligible = false,
  deferPersist = false,
  existingRow = undefined,
  resolveDatesFn = resolveDomainRegistrationDates
} = {}) {
  const cleanDomain = normalizeExternalDomain(rawDomain);
  if (!cleanDomain) return null;

  const formatCachedRow = (cached) => {
    const createdAt = cached.domain_created_at ?? cached.registered_at ?? null;
    const expiresAt = cached.domain_expires_at ?? cached.expires_at ?? null;
    return {
      ...cached,
      domain_created_at: createdAt,
      registered_at: createdAt,
      domain_expires_at: expiresAt,
      expires_at: expiresAt,
      cached: true,
      age_days: cached.age_days != null ? Number(cached.age_days) : null,
      age_years: cached.age_years != null ? Number(cached.age_years) : null
    };
  };

  if (!forceRefresh) {
    if (existingRow !== undefined) {
      if (existingRow && existingRow.whois_is_fresh !== false && (existingRow.lookup_status === 'resolved' || !forceRefresh)) {
        return formatCachedRow(existingRow);
      }
    } else {
      try {
        const referenceTime = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString();
        const [cached] = await sql`
          SELECT
            domain,
            domain_created_at,
            domain_created_at AS registered_at,
            updated_at_whois,
            domain_expires_at,
            domain_expires_at AS expires_at,
            lookup_source,
            COALESCE(NULLIF(lookup_status, 'pending'), NULLIF(age_status, 'unchecked'), lookup_status) AS lookup_status,
            age_status,
            whois_checked_at AS checked_at,
            CASE
              WHEN domain_created_at IS NOT NULL THEN GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - domain_created_at)) / 86400))::int
              ELSE age_days
            END AS age_days,
            CASE
              WHEN domain_created_at IS NOT NULL THEN ROUND((EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - domain_created_at)) / 31557600)::numeric, 2)
              ELSE age_years
            END AS age_years
          FROM domain_facts
          WHERE domain = ${cleanDomain}
            AND (
              lookup_status = 'resolved'
              OR age_status = 'resolved'
              OR domain_created_at IS NOT NULL
              OR (whois_checked_at IS NOT NULL AND whois_checked_at > NOW() - make_interval(mins => ${DOMAIN_RETRY_COOLDOWN_MINUTES}))
              OR ((lookup_status = 'failed' OR age_status = 'failed') AND COALESCE(whois_checked_at, updated_at) > NOW() - make_interval(mins => ${DOMAIN_RETRY_COOLDOWN_MINUTES}))
            )
          LIMIT 1;
        `;
        if (cached && (cached.lookup_status === 'resolved' || !forceRefresh)) {
          return formatCachedRow(cached);
        }
      } catch (dbReadErr) {
        console.error(`[whois-age-service] DB cache read failed for ${redactDomain(cleanDomain)}:`, redactSecrets(redactText(dbReadErr?.message || String(dbReadErr), { domains: [cleanDomain] })));
        if (throwOnDbError) {
          throw tagDatabaseError(dbReadErr);
        }
      }
    }
  }

  // [INVARIANT: FAST-PATH-NON-BLOCKING] Uncached domains return immediately with pending status
  if (fastPath) {
    return {
      domain: cleanDomain,
      domain_created_at: null,
      registered_at: null,
      updated_at_whois: null,
      domain_expires_at: null,
      expires_at: null,
      lookup_source: null,
      lookup_status: 'pending',
      checked_at: null,
      age_days: null,
      age_years: null,
      needs_enrichment: true
    };
  }

  let resolvedDates;
  try {
    resolvedDates = (await resolveDatesFn(cleanDomain)) || {};
  } catch (resolveErr) {
    console.warn(
      `[whois-age-service] External resolution failed for ${redactDomain(cleanDomain)}:`,
      redactSecrets(redactText(resolveErr?.message || String(resolveErr), { domains: [cleanDomain] }))
    );
    resolvedDates = { created: null, updated: null, expires: null, source: null, ageDays: null, ageYears: null };
  }
  const { created = null, updated = null, expires = null, source = null } = resolvedDates;
  let { ageDays = null, ageYears = null } = resolvedDates;

  const nowMs = Date.now();
  const parsedCreated = created ? new Date(created) : null;
  const isValidCreated = Boolean(
    parsedCreated &&
    !isNaN(parsedCreated.getTime()) &&
    parsedCreated.getUTCFullYear() >= 1985 &&
    parsedCreated.getTime() <= (nowMs + 86400000)
  );
  const parsedUpdated = (updated && !isNaN(new Date(updated).getTime())) ? new Date(updated).toISOString() : null;
  const parsedExpires = (expires && !isNaN(new Date(expires).getTime())) ? new Date(expires).toISOString() : null;

  if (isValidCreated) {
    const computedDays = Math.max(1, Math.floor((nowMs - parsedCreated.getTime()) / 86400000));
    ageDays = (ageDays && ageDays > 0 && ageDays < 25000) ? ageDays : computedDays;
    ageYears = (ageYears && ageYears > 0 && ageYears < 68) ? ageYears : Number((computedDays / 365.25).toFixed(2));
  } else {
    ageDays = null;
    ageYears = null;
  }

  const status = isValidCreated ? 'resolved' : 'failed';
  const createdIso = isValidCreated ? parsedCreated.toISOString() : null;
  const cappedAgeYears = ageYears != null ? Math.min(999.99, Number(ageYears)) : null;

  if (deferPersist) {
    const persistRow = {
      domain: cleanDomain,
      domain_created_at: createdIso,
      updated_at_whois: parsedUpdated,
      domain_expires_at: parsedExpires,
      age_days: ageDays,
      age_years: cappedAgeYears,
      lookup_source: source,
      lookup_status: status,
      age_status: status
    };
    return {
      ...persistRow,
      registered_at: createdIso,
      expires_at: parsedExpires,
      cached: false,
      _persistRow: persistRow
    };
  }

  const eligibleCte = (Boolean(preverifiedEligible) || isBatchPreverifiedEligible(cleanDomain, workspaceId))
    ? sql`WITH eligible AS (SELECT 1 AS ok)`
    : domainFactsEligibleCteSql(sql, cleanDomain, { workspaceId });

  try {
    const [saved] = await sql`
      ${eligibleCte}
      INSERT INTO domain_facts (
        domain, domain_created_at, updated_at_whois, domain_expires_at,
        age_days, age_years, lookup_source, lookup_status, age_status,
        whois_checked_at, updated_at
      )
      SELECT
        ${cleanDomain},
        ${isValidCreated ? parsedCreated.toISOString() : null},
        ${parsedUpdated},
        ${parsedExpires},
        ${ageDays},
        ${cappedAgeYears},
        ${source},
        ${status},
        ${status},
        NOW(),
        NOW()
      FROM eligible
      ON CONFLICT (domain) DO UPDATE SET
        domain_created_at = COALESCE(
          CASE
            WHEN EXCLUDED.lookup_status = 'resolved'
              AND NOT (
                EXCLUDED.lookup_source = 'crt_sh'
                AND domain_facts.domain_created_at IS NOT NULL
                AND COALESCE(domain_facts.lookup_source, '') NOT IN ('', 'crt_sh')
              )
              THEN EXCLUDED.domain_created_at
            ELSE NULL
          END,
          domain_facts.domain_created_at
        ),
        updated_at_whois = COALESCE(EXCLUDED.updated_at_whois, domain_facts.updated_at_whois),
        domain_expires_at = COALESCE(EXCLUDED.domain_expires_at, domain_facts.domain_expires_at),
        age_days = COALESCE(
          CASE
            WHEN EXCLUDED.lookup_status = 'resolved'
              AND NOT (
                EXCLUDED.lookup_source = 'crt_sh'
                AND domain_facts.domain_created_at IS NOT NULL
                AND COALESCE(domain_facts.lookup_source, '') NOT IN ('', 'crt_sh')
              )
              THEN EXCLUDED.age_days
            ELSE NULL
          END,
          domain_facts.age_days
        ),
        age_years = COALESCE(
          CASE
            WHEN EXCLUDED.lookup_status = 'resolved'
              AND NOT (
                EXCLUDED.lookup_source = 'crt_sh'
                AND domain_facts.domain_created_at IS NOT NULL
                AND COALESCE(domain_facts.lookup_source, '') NOT IN ('', 'crt_sh')
              )
              THEN EXCLUDED.age_years
            ELSE NULL
          END,
          domain_facts.age_years
        ),
        lookup_source = COALESCE(
          CASE
            WHEN EXCLUDED.lookup_status = 'resolved'
              AND NOT (
                EXCLUDED.lookup_source = 'crt_sh'
                AND domain_facts.domain_created_at IS NOT NULL
                AND COALESCE(domain_facts.lookup_source, '') NOT IN ('', 'crt_sh')
              )
              THEN EXCLUDED.lookup_source
            ELSE NULL
          END,
          domain_facts.lookup_source
        ),
        lookup_status = CASE
          WHEN EXCLUDED.lookup_status = 'resolved' THEN 'resolved'
          WHEN domain_facts.lookup_status = 'resolved' OR domain_facts.age_status = 'resolved' OR domain_facts.domain_created_at IS NOT NULL OR domain_facts.age_days IS NOT NULL THEN 'resolved'
          ELSE EXCLUDED.lookup_status
        END,
        age_status = CASE
          WHEN EXCLUDED.age_status = 'resolved' THEN 'resolved'
          WHEN domain_facts.age_status = 'resolved' OR domain_facts.lookup_status = 'resolved' OR domain_facts.domain_created_at IS NOT NULL OR domain_facts.age_days IS NOT NULL THEN 'resolved'
          ELSE EXCLUDED.age_status
        END,
        whois_checked_at = NOW(),
        updated_at = NOW()
      WHERE ${Boolean(forceRefresh)} = TRUE
        OR domain_facts.whois_checked_at IS NULL
        OR domain_facts.whois_checked_at <= NOW() - INTERVAL '2 minutes'
        OR COALESCE(
          CASE
            WHEN EXCLUDED.lookup_status = 'resolved'
              AND NOT (
                EXCLUDED.lookup_source = 'crt_sh'
                AND domain_facts.domain_created_at IS NOT NULL
                AND COALESCE(domain_facts.lookup_source, '') NOT IN ('', 'crt_sh')
              )
              THEN EXCLUDED.domain_created_at
            ELSE NULL
          END,
          domain_facts.domain_created_at
        ) IS DISTINCT FROM domain_facts.domain_created_at
        OR COALESCE(EXCLUDED.updated_at_whois, domain_facts.updated_at_whois) IS DISTINCT FROM domain_facts.updated_at_whois
        OR COALESCE(EXCLUDED.domain_expires_at, domain_facts.domain_expires_at) IS DISTINCT FROM domain_facts.domain_expires_at
        OR COALESCE(
          CASE
            WHEN EXCLUDED.lookup_status = 'resolved'
              AND NOT (
                EXCLUDED.lookup_source = 'crt_sh'
                AND domain_facts.domain_created_at IS NOT NULL
                AND COALESCE(domain_facts.lookup_source, '') NOT IN ('', 'crt_sh')
              )
              THEN EXCLUDED.age_days
            ELSE NULL
          END,
          domain_facts.age_days
        ) IS DISTINCT FROM domain_facts.age_days
        OR COALESCE(
          CASE
            WHEN EXCLUDED.lookup_status = 'resolved'
              AND NOT (
                EXCLUDED.lookup_source = 'crt_sh'
                AND domain_facts.domain_created_at IS NOT NULL
                AND COALESCE(domain_facts.lookup_source, '') NOT IN ('', 'crt_sh')
              )
              THEN EXCLUDED.age_years
            ELSE NULL
          END,
          domain_facts.age_years
        ) IS DISTINCT FROM domain_facts.age_years
        OR COALESCE(
          CASE
            WHEN EXCLUDED.lookup_status = 'resolved'
              AND NOT (
                EXCLUDED.lookup_source = 'crt_sh'
                AND domain_facts.domain_created_at IS NOT NULL
                AND COALESCE(domain_facts.lookup_source, '') NOT IN ('', 'crt_sh')
              )
              THEN EXCLUDED.lookup_source
            ELSE NULL
          END,
          domain_facts.lookup_source
        ) IS DISTINCT FROM domain_facts.lookup_source
        OR (CASE
          WHEN EXCLUDED.lookup_status = 'resolved' THEN 'resolved'
          WHEN domain_facts.lookup_status = 'resolved' OR domain_facts.age_status = 'resolved' OR domain_facts.domain_created_at IS NOT NULL OR domain_facts.age_days IS NOT NULL THEN 'resolved'
          ELSE EXCLUDED.lookup_status
        END) IS DISTINCT FROM domain_facts.lookup_status
        OR (CASE
          WHEN EXCLUDED.age_status = 'resolved' THEN 'resolved'
          WHEN domain_facts.age_status = 'resolved' OR domain_facts.lookup_status = 'resolved' OR domain_facts.domain_created_at IS NOT NULL OR domain_facts.age_days IS NOT NULL THEN 'resolved'
          ELSE EXCLUDED.age_status
        END) IS DISTINCT FROM domain_facts.age_status
      RETURNING
        domain,
        domain_created_at,
        domain_created_at AS registered_at,
        updated_at_whois,
        domain_expires_at,
        domain_expires_at AS expires_at,
        lookup_source,
        lookup_status,
        age_status,
        whois_checked_at AS checked_at,
        CASE
          WHEN domain_created_at IS NOT NULL THEN GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (NOW() - domain_created_at)) / 86400))::int
          ELSE age_days
        END AS age_days,
        CASE
          WHEN domain_created_at IS NOT NULL THEN ROUND((EXTRACT(EPOCH FROM (NOW() - domain_created_at)) / 31557600)::numeric, 2)
          ELSE age_years
        END AS age_years;
    `;

    if (saved) {
      const createdAt = saved.domain_created_at ?? saved.registered_at ?? null;
      const expiresAt = saved.domain_expires_at ?? saved.expires_at ?? null;
      return {
        ...saved,
        domain_created_at: createdAt,
        registered_at: createdAt,
        domain_expires_at: expiresAt,
        expires_at: expiresAt,
        age_days: saved.age_days != null ? Number(saved.age_days) : null,
        age_years: saved.age_years != null ? Number(saved.age_years) : null
      };
    }

    const createdIso = isValidCreated ? parsedCreated.toISOString() : null;
    return {
      domain: cleanDomain,
      domain_created_at: createdIso,
      registered_at: createdIso,
      updated_at_whois: parsedUpdated,
      domain_expires_at: parsedExpires,
      expires_at: parsedExpires,
      age_days: ageDays,
      age_years: ageYears,
      lookup_source: source,
      lookup_status: status,
      age_status: status
    };
  } catch (dbWriteErr) {
    console.error(`[whois-age-service] DB persist failed for ${redactDomain(cleanDomain)}:`, redactSecrets(redactText(dbWriteErr?.message || String(dbWriteErr), { domains: [cleanDomain] })));
    throw tagDatabaseError(dbWriteErr);
  }
}
