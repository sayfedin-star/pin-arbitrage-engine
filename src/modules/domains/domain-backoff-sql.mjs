/**
 * src/modules/domains/domain-backoff-sql.mjs
 *
 * Layer L3 SSOT leaf (`<= 180 NL`, 0 imports, 0 SCCs) for `domain_facts` exponential backoff
 * (`1 -> 24h`, `2 -> 72h`, `3 -> 7d`, `>= 4 -> 30d`), Sacred Non-Overwrite conflict SQL,
 * full-pillar `fromCache: true` freeze, 2-minute HOT concurrency backoff guard,
 * non-escalating `forceRefresh: true` semantics, and HOT `WHERE` guards.
 */

const buildBackoffLadderSql = (sql, colSql) => sql`CASE
  WHEN COALESCE(${colSql}, 0)::int + 1 <= 1 THEN NOW() + INTERVAL '24 hours'
  WHEN COALESCE(${colSql}, 0)::int + 1 = 2 THEN NOW() + INTERVAL '72 hours'
  WHEN COALESCE(${colSql}, 0)::int + 1 = 3 THEN NOW() + INTERVAL '7 days'
  ELSE NOW() + INTERVAL '30 days'
END`;

const buildActiveBackoffGuardSql = (sql, failCountCol, retryAfterCol, checkedAtCol) => sql`(COALESCE(${failCountCol}, 0) > 0 AND ((${retryAfterCol} IS NOT NULL AND ${retryAfterCol} > NOW()) OR (${retryAfterCol} IS NULL AND ${checkedAtCol} IS NOT NULL AND ${checkedAtCol} > NOW() - INTERVAL '2 minutes')))`;

export function isBackoffWindowActive(retryAfter, pgInFuture = undefined, refNowMs = Date.now()) {
  const hasExplicit = retryAfter !== undefined && retryAfter !== null;
  if (pgInFuture === true) return { active: true, expired: false, hasExplicit: true };
  if (pgInFuture === false) return { active: false, expired: hasExplicit, hasExplicit };
  const retryMs = hasExplicit ? new Date(retryAfter).getTime() : NaN;
  const active = Number.isFinite(retryMs) && retryMs > refNowMs;
  return { active, expired: hasExplicit && !active, hasExplicit };
}

export function buildWhoisBackoffInitSql(sql, statusSql, { forceRefresh = false } = {}) {
  const isForced = Boolean(forceRefresh);
  return {
    failCountSql: sql`CASE WHEN ${isForced} = FALSE AND ${statusSql} = 'failed' THEN 1::smallint ELSE 0::smallint END`,
    retryAfterSql: sql`CASE WHEN ${isForced} = FALSE AND ${statusSql} = 'failed' THEN NOW() + INTERVAL '24 hours' ELSE NULL::timestamptz END`
  };
}

export function buildAdsBackoffInitSql(sql, networkSql, { forceRefresh = false } = {}) {
  const isForced = Boolean(forceRefresh);
  return {
    failCountSql: sql`CASE WHEN ${isForced} = FALSE AND ${networkSql} IN ('failed', 'protected') THEN 1::smallint ELSE 0::smallint END`,
    retryAfterSql: sql`CASE WHEN ${isForced} = FALSE AND ${networkSql} IN ('failed', 'protected') THEN NOW() + INTERVAL '24 hours' ELSE NULL::timestamptz END`
  };
}

export function buildWhoisConflictUpdateSql(sql, { forceRefresh = false, fromCache = false } = {}) {
  const isForced = Boolean(forceRefresh);
  const isCached = Boolean(fromCache);
  const canOverwrite = (exclCol, tblCol) => (isCached
    ? sql`COALESCE(CASE WHEN ${isCached} = FALSE AND EXCLUDED.lookup_status = 'resolved' AND NOT (EXCLUDED.lookup_source = 'crt_sh' AND domain_facts.domain_created_at IS NOT NULL AND COALESCE(domain_facts.lookup_source, '') NOT IN ('', 'crt_sh')) THEN ${exclCol} ELSE NULL END, ${tblCol})`
    : sql`COALESCE(CASE WHEN EXCLUDED.lookup_status = 'resolved' AND NOT (EXCLUDED.lookup_source = 'crt_sh' AND domain_facts.domain_created_at IS NOT NULL AND COALESCE(domain_facts.lookup_source, '') NOT IN ('', 'crt_sh')) THEN ${exclCol} ELSE NULL END, ${tblCol})`);
  const isResolved = sql`EXCLUDED.lookup_status = 'resolved' OR domain_facts.lookup_status = 'resolved' OR domain_facts.domain_created_at IS NOT NULL OR domain_facts.age_days IS NOT NULL`;
  const activeBackoff = buildActiveBackoffGuardSql(sql, sql`domain_facts.whois_fail_count`, sql`domain_facts.whois_retry_after`, sql`domain_facts.whois_checked_at`);
  const nextStatus = isCached
    ? sql`CASE WHEN ${isCached} THEN domain_facts.lookup_status WHEN ${isResolved} THEN 'resolved' ELSE EXCLUDED.lookup_status END`
    : sql`CASE WHEN ${isResolved} THEN 'resolved' ELSE EXCLUDED.lookup_status END`;
  const nextCreatedAt = canOverwrite(sql`EXCLUDED.domain_created_at`, sql`domain_facts.domain_created_at`);
  const nextUpdatedAt = isCached ? sql`domain_facts.updated_at_whois` : sql`COALESCE(EXCLUDED.updated_at_whois, domain_facts.updated_at_whois)`;
  const nextExpiresAt = isCached ? sql`domain_facts.domain_expires_at` : sql`COALESCE(EXCLUDED.domain_expires_at, domain_facts.domain_expires_at)`;
  const nextAgeDays = canOverwrite(sql`EXCLUDED.age_days`, sql`domain_facts.age_days`);
  const nextAgeYears = canOverwrite(sql`EXCLUDED.age_years`, sql`domain_facts.age_years`);
  const nextSource = canOverwrite(sql`EXCLUDED.lookup_source`, sql`domain_facts.lookup_source`);
  const nextFailCount = isCached
    ? sql`domain_facts.whois_fail_count`
    : sql`CASE WHEN ${isResolved} THEN 0::smallint WHEN ${isForced} = FALSE AND EXCLUDED.lookup_status = 'failed' AND NOT ${activeBackoff} THEN LEAST(32767, COALESCE(domain_facts.whois_fail_count, 0)::int + 1)::smallint ELSE COALESCE(domain_facts.whois_fail_count, 0)::smallint END`;
  const nextRetryAfter = isCached
    ? sql`domain_facts.whois_retry_after`
    : sql`CASE WHEN ${isResolved} THEN NULL::timestamptz WHEN ${isForced} = FALSE AND EXCLUDED.lookup_status = 'failed' AND NOT ${activeBackoff} THEN ${buildBackoffLadderSql(sql, sql`domain_facts.whois_fail_count`)} ELSE domain_facts.whois_retry_after END`;
  const nextCheckedAt = isCached
    ? sql`domain_facts.whois_checked_at`
    : sql`CASE WHEN ${isResolved} THEN NOW() WHEN ${isForced} = FALSE AND ${activeBackoff} THEN domain_facts.whois_checked_at ELSE NOW() END`;

  return {
    setSql: sql`
      domain_created_at = ${nextCreatedAt},
      updated_at_whois = ${nextUpdatedAt},
      domain_expires_at = ${nextExpiresAt},
      age_days = ${nextAgeDays},
      age_years = ${nextAgeYears},
      lookup_source = ${nextSource},
      lookup_status = ${nextStatus},
      whois_fail_count = ${nextFailCount},
      whois_retry_after = ${nextRetryAfter},
      whois_checked_at = ${nextCheckedAt}`,
    whereSql: isCached
      ? sql`FALSE`
      : sql`${isForced} = TRUE
      OR domain_facts.whois_checked_at IS NULL
      OR domain_facts.whois_checked_at <= NOW() - INTERVAL '2 minutes'
      OR (domain_facts.whois_retry_after IS NOT NULL AND domain_facts.whois_retry_after <= NOW())
      OR ((${isResolved}) AND (domain_facts.whois_fail_count <> 0 OR domain_facts.whois_retry_after IS NOT NULL))
      OR ${nextCreatedAt} IS DISTINCT FROM domain_facts.domain_created_at
      OR COALESCE(EXCLUDED.updated_at_whois, domain_facts.updated_at_whois) IS DISTINCT FROM domain_facts.updated_at_whois
      OR COALESCE(EXCLUDED.domain_expires_at, domain_facts.domain_expires_at) IS DISTINCT FROM domain_facts.domain_expires_at
      OR ${nextAgeDays} IS DISTINCT FROM domain_facts.age_days
      OR ${nextAgeYears} IS DISTINCT FROM domain_facts.age_years
      OR ${nextSource} IS DISTINCT FROM domain_facts.lookup_source
      OR (${nextStatus}) IS DISTINCT FROM domain_facts.lookup_status`
  };
}

export function buildAdsConflictUpdateSql(sql, { forceRefresh = false, coalesceNullNetwork = false, fromCache = false } = {}) {
  const isForced = Boolean(forceRefresh);
  const isCached = Boolean(fromCache);
  const basePreserveExisting = sql`((EXCLUDED.ad_network IN ('failed', 'protected', 'unchecked') AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked')) OR (EXCLUDED.ad_network = 'affiliate_only' AND EXCLUDED.ads_txt_status = 'not_found' AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked', 'affiliate_only', 'organic_unlinked')))`;
  const preserveExisting = isCached ? sql`(${isCached} = TRUE OR ${basePreserveExisting})` : basePreserveExisting;
  const preserveStatus = sql`((EXCLUDED.ads_txt_status IN ('failed', 'protected', 'pending') AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked')) OR (EXCLUDED.ad_network = 'affiliate_only' AND EXCLUDED.ads_txt_status = 'not_found' AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked', 'affiliate_only', 'organic_unlinked')))`;
  const isEffectiveResolved = sql`((EXCLUDED.ad_network IS NOT NULL AND EXCLUDED.ad_network NOT IN ('failed', 'protected', 'unchecked')) OR (domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked')))`;
  const activeBackoff = buildActiveBackoffGuardSql(sql, sql`domain_facts.ads_fail_count`, sql`domain_facts.ads_retry_after`, sql`domain_facts.ads_checked_at`);
  const nextNetwork = coalesceNullNetwork ? sql`COALESCE(EXCLUDED.ad_network, domain_facts.ad_network)` : sql`EXCLUDED.ad_network`;
  const nextAdsStatus = coalesceNullNetwork ? sql`COALESCE(EXCLUDED.ads_txt_status, domain_facts.ads_txt_status)` : sql`EXCLUDED.ads_txt_status`;
  const adsStatusSetSql = isCached
    ? sql`domain_facts.ads_txt_status`
    : sql`CASE WHEN ${preserveStatus} THEN COALESCE(domain_facts.ads_txt_status, EXCLUDED.ads_txt_status) ELSE ${nextAdsStatus} END`;
  const nextFailCount = isCached
    ? sql`domain_facts.ads_fail_count`
    : sql`CASE WHEN ${isEffectiveResolved} THEN 0::smallint WHEN ${isForced} = FALSE AND EXCLUDED.ad_network IN ('failed', 'protected') AND NOT ${activeBackoff} THEN LEAST(32767, COALESCE(domain_facts.ads_fail_count, 0)::int + 1)::smallint ELSE COALESCE(domain_facts.ads_fail_count, 0)::smallint END`;
  const nextRetryAfter = isCached
    ? sql`domain_facts.ads_retry_after`
    : sql`CASE WHEN ${isEffectiveResolved} THEN NULL::timestamptz WHEN ${isForced} = FALSE AND EXCLUDED.ad_network IN ('failed', 'protected') AND NOT ${activeBackoff} THEN ${buildBackoffLadderSql(sql, sql`domain_facts.ads_fail_count`)} ELSE domain_facts.ads_retry_after END`;
  const nextCheckedAt = isCached
    ? sql`domain_facts.ads_checked_at`
    : sql`CASE WHEN ${isEffectiveResolved} THEN NOW() WHEN ${isForced} = FALSE AND ${activeBackoff} THEN domain_facts.ads_checked_at ELSE NOW() END`;

  return {
    setSql: sql`
      ad_network = CASE WHEN ${preserveExisting} THEN domain_facts.ad_network ELSE ${nextNetwork} END,
      ad_manager_domain = CASE WHEN ${preserveExisting} THEN domain_facts.ad_manager_domain ELSE COALESCE(EXCLUDED.ad_manager_domain, domain_facts.ad_manager_domain) END,
      primary_pub_id = CASE WHEN ${preserveExisting} THEN domain_facts.primary_pub_id ELSE COALESCE(EXCLUDED.primary_pub_id, domain_facts.primary_pub_id) END,
      previous_ad_network = CASE WHEN ${preserveExisting} THEN domain_facts.previous_ad_network ELSE COALESCE(EXCLUDED.previous_ad_network, domain_facts.previous_ad_network) END,
      ad_switched_at = CASE WHEN ${preserveExisting} THEN domain_facts.ad_switched_at ELSE COALESCE(EXCLUDED.ad_switched_at, domain_facts.ad_switched_at) END,
      ad_network_history = CASE WHEN EXCLUDED.ad_network IS NULL OR ${preserveExisting} THEN domain_facts.ad_network_history ELSE EXCLUDED.ad_network_history END,
      ads_txt_status = ${adsStatusSetSql},
      raw_header_snippet = CASE WHEN ${preserveExisting} THEN domain_facts.raw_header_snippet ELSE COALESCE(EXCLUDED.raw_header_snippet, domain_facts.raw_header_snippet) END,
      ads_fail_count = ${nextFailCount},
      ads_retry_after = ${nextRetryAfter},
      ads_checked_at = ${nextCheckedAt}`,
    whereSql: isCached
      ? sql`FALSE`
      : sql`${isForced} = TRUE
      OR domain_facts.ads_checked_at IS NULL
      OR domain_facts.ads_checked_at <= NOW() - INTERVAL '2 minutes'
      OR (domain_facts.ads_retry_after IS NOT NULL AND domain_facts.ads_retry_after <= NOW())
      OR (${isEffectiveResolved} AND (domain_facts.ads_fail_count <> 0 OR domain_facts.ads_retry_after IS NOT NULL))
      OR (NOT ${preserveExisting} AND (
        EXCLUDED.ad_network IS DISTINCT FROM domain_facts.ad_network
        OR COALESCE(EXCLUDED.ad_manager_domain, domain_facts.ad_manager_domain) IS DISTINCT FROM domain_facts.ad_manager_domain
        OR COALESCE(EXCLUDED.primary_pub_id, domain_facts.primary_pub_id) IS DISTINCT FROM domain_facts.primary_pub_id
        OR COALESCE(EXCLUDED.previous_ad_network, domain_facts.previous_ad_network) IS DISTINCT FROM domain_facts.previous_ad_network
        OR COALESCE(EXCLUDED.ad_switched_at, domain_facts.ad_switched_at) IS DISTINCT FROM domain_facts.ad_switched_at
        OR EXCLUDED.ad_network_history IS DISTINCT FROM domain_facts.ad_network_history
        OR EXCLUDED.ads_txt_status IS DISTINCT FROM domain_facts.ads_txt_status
        OR COALESCE(EXCLUDED.raw_header_snippet, domain_facts.raw_header_snippet) IS DISTINCT FROM domain_facts.raw_header_snippet
      ))`
  };
}
