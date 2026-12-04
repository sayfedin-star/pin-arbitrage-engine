/**
 * src/modules/domains/whois-resolver.mjs
 *
 * Single-domain WHOIS age cache lookup, 4-tier resolution orchestration,
 * and PostgreSQL persistence into `domain_intelligence_rollup`.
 * Extracted from src/modules/domains/whois-age-service.mjs.
 */

import { redactDomain, redactText } from '../../lib/ci-redaction.mjs';
import { normalizeCleanDomain } from './domain-constants.mjs';
import { resolveDomainRegistrationDates } from './whois-transport.mjs';

function tagDatabaseError(err) {
  const wrapped = err instanceof Error ? err : new Error(String(err));
  wrapped.isDbError = true;
  return wrapped;
}

/**
 * Fetch-Once Domain Age & WHOIS Registration Resolver
 * Primary: https://api.domainee.dev/v1/tools/domain-age-checker?domain=http://<domain>/
 * Fallback: https://rdap.org/domain/<domain>
 */
export async function fetchAndCacheDomainAge(sql, rawDomain, { forceRefresh = false, fastPath = false, throwOnDbError = false } = {}) {
  const cleanDomain = normalizeCleanDomain(rawDomain);
  if (!cleanDomain) return null;

  if (!forceRefresh) {
    try {
      const referenceTime = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString();
      const [cached] = await sql`
        SELECT
          domain,
          domain_created_at AS registered_at,
          updated_at_whois,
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
        FROM domain_intelligence_rollup
        WHERE domain = ${cleanDomain}
          AND (
            lookup_status = 'resolved'
            OR age_status = 'resolved'
            OR ((lookup_status = 'failed' OR age_status = 'failed') AND COALESCE(whois_checked_at, updated_at) > ${referenceTime}::timestamptz - INTERVAL '60 minutes')
          )
        LIMIT 1;
      `;
      if (cached && (cached.lookup_status === 'resolved' || !forceRefresh)) {
        return {
          ...cached,
          cached: true,
          age_days: cached.age_days != null ? Number(cached.age_days) : null,
          age_years: cached.age_years != null ? Number(cached.age_years) : null
        };
      }
    } catch (dbReadErr) {
      console.error(`[whois-age-service] DB cache read failed for ${redactDomain(cleanDomain)}:`, redactText(dbReadErr?.message || String(dbReadErr), { domains: [cleanDomain] }));
      if (throwOnDbError) {
        throw tagDatabaseError(dbReadErr);
      }
    }
  }

  // [INVARIANT: FAST-PATH-NON-BLOCKING] Uncached domains return immediately with pending status
  if (fastPath) {
    return {
      domain: cleanDomain,
      registered_at: null,
      updated_at_whois: null,
      expires_at: null,
      lookup_source: null,
      lookup_status: 'pending',
      checked_at: null,
      age_days: null,
      age_years: null,
      needs_enrichment: true
    };
  }

  const resolvedDates = await resolveDomainRegistrationDates(cleanDomain);
  const { created, updated, expires, source } = resolvedDates;
  let { ageDays, ageYears } = resolvedDates;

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

  try {
    const cappedAgeYears = ageYears != null ? Math.min(999.99, Number(ageYears)) : null;
    const [saved] = await sql`
      WITH pin_cnt AS (
        SELECT COUNT(*)::int AS cnt
        FROM universal_master_pins
        WHERE clean_domain = ${cleanDomain}
      ),
      eligible AS (
        SELECT pc.cnt
        FROM pin_cnt pc
        WHERE pc.cnt > 0
           OR EXISTS (SELECT 1 FROM domain_intelligence_rollup WHERE domain = ${cleanDomain})
           OR EXISTS (SELECT 1 FROM folder_pinned_domains WHERE domain = ${cleanDomain})
           OR EXISTS (
             SELECT 1 FROM workspace_watchlist ww
             WHERE ww.entity_type = 'domain'
               AND REGEXP_REPLACE(LOWER(TRIM(ww.entity_key)), '^www\\.', '') = ${cleanDomain}
           )
      )
      INSERT INTO domain_intelligence_rollup (
        domain, total_pins, domain_created_at, updated_at_whois, domain_expires_at,
        age_days, age_years, lookup_source, lookup_status, age_status, whois_checked_at,
        refreshed_at, updated_at
      )
      SELECT
        ${cleanDomain},
        GREATEST(0, e.cnt),
        ${isValidCreated ? parsedCreated.toISOString() : null},
        ${parsedUpdated},
        ${parsedExpires},
        ${ageDays},
        ${cappedAgeYears},
        ${source},
        ${status},
        ${status},
        NOW(),
        NOW(),
        NOW()
      FROM eligible e
      ON CONFLICT (domain) DO UPDATE SET
        domain_created_at = CASE WHEN EXCLUDED.lookup_status = 'resolved' THEN EXCLUDED.domain_created_at ELSE domain_intelligence_rollup.domain_created_at END,
        updated_at_whois = COALESCE(EXCLUDED.updated_at_whois, domain_intelligence_rollup.updated_at_whois),
        domain_expires_at = COALESCE(EXCLUDED.domain_expires_at, domain_intelligence_rollup.domain_expires_at),
        age_days = CASE WHEN EXCLUDED.lookup_status = 'resolved' THEN EXCLUDED.age_days ELSE domain_intelligence_rollup.age_days END,
        age_years = CASE WHEN EXCLUDED.lookup_status = 'resolved' THEN EXCLUDED.age_years ELSE domain_intelligence_rollup.age_years END,
        lookup_source = CASE WHEN EXCLUDED.lookup_status = 'resolved' THEN EXCLUDED.lookup_source ELSE domain_intelligence_rollup.lookup_source END,
        lookup_status = CASE
          WHEN EXCLUDED.lookup_status = 'resolved' THEN 'resolved'
          WHEN domain_intelligence_rollup.lookup_status = 'resolved' OR domain_intelligence_rollup.age_status = 'resolved' THEN 'resolved'
          ELSE EXCLUDED.lookup_status
        END,
        age_status = CASE
          WHEN EXCLUDED.age_status = 'resolved' THEN 'resolved'
          WHEN domain_intelligence_rollup.age_status = 'resolved' OR domain_intelligence_rollup.lookup_status = 'resolved' THEN 'resolved'
          ELSE EXCLUDED.age_status
        END,
        whois_checked_at = NOW(),
        updated_at = NOW()
      RETURNING
        domain,
        domain_created_at AS registered_at,
        updated_at_whois,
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
      return {
        ...saved,
        age_days: saved.age_days != null ? Number(saved.age_days) : null,
        age_years: saved.age_years != null ? Number(saved.age_years) : null
      };
    }

    return {
      domain: cleanDomain,
      registered_at: isValidCreated ? parsedCreated.toISOString() : null,
      updated_at_whois: parsedUpdated,
      expires_at: parsedExpires,
      age_days: ageDays,
      age_years: ageYears,
      lookup_source: source,
      lookup_status: status,
      age_status: status
    };
  } catch (dbWriteErr) {
    console.error(`[whois-age-service] DB persist failed for ${redactDomain(cleanDomain)}:`, redactText(dbWriteErr?.message || String(dbWriteErr), { domains: [cleanDomain] }));
    throw tagDatabaseError(dbWriteErr);
  }
}
