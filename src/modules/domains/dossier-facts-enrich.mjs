/**
 * src/modules/domains/dossier-facts-enrich.mjs
 *
 * Domain facts PK lookup & freshness loader (WHOIS age + Ads.txt monetization)
 * extracted from `dossier-blueprint-queries.mjs` (re-exported by `dossier-blueprint-queries.mjs`).
 */

import { isFatalPgSqlError } from '../../db/retry.mjs';
import { redactSecrets } from '../../http/security-and-response.mjs';
import { DOMAIN_RETRY_COOLDOWN_MS } from './enrichment-scope-sql.mjs';
import { isBackoffWindowActive } from './domain-backoff-sql.mjs';
import { normalizeMonetizationRecord } from './ad-network-service.mjs';
import { sanitizeAuthenticAdSwitch } from '../../domain/domain-velocity-sentinel.mjs';

/**
 * Single-query PK lookup on shared `domain_facts (domain)` when fastPath=true.
 */
export async function fetchDomainRollupFastPath(sql, cleanDomain) {
  const referenceTime = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString();
  const buildPendingAge = () => ({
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
  });
  const buildPendingAd = (existingRow = null) => {
    const normalized = normalizeMonetizationRecord(existingRow);
    const adNet = existingRow?.current_ad_network || existingRow?.ad_network || 'unchecked';
    const adsCheckedAt = existingRow?.ads_checked_at || existingRow?.checked_at || null;
    const rawSwitchedAt = existingRow?.switched_at || existingRow?.ad_switched_at || null;
    const adSwitch = sanitizeAuthenticAdSwitch(adNet, existingRow?.previous_ad_network, rawSwitchedAt);
    return {
      domain: cleanDomain,
      current_ad_network: adNet,
      ad_network: adNet,
      ad_manager_domain: existingRow?.ad_manager_domain || null,
      primary_pub_id: existingRow?.primary_pub_id || null,
      previous_ad_network: adSwitch.previous_ad_network,
      switched_at: adSwitch.ad_switched_at,
      ad_switched_at: adSwitch.ad_switched_at,
      network_history: normalized?.network_history || [],
      ad_network_history: normalized?.ad_network_history || [],
      ads_txt_status: 'pending',
      raw_header_snippet: existingRow?.raw_header_snippet || null,
      checked_at: adsCheckedAt,
      ads_checked_at: adsCheckedAt,
      needs_enrichment: true
    };
  };

  try {
    const [row] = await sql`
      SELECT
        domain,
        domain_created_at AS registered_at,
        updated_at_whois,
        domain_expires_at AS expires_at,
        lookup_source,
        COALESCE(lookup_status, 'pending') AS lookup_status,
        COALESCE(NULLIF(lookup_status, 'pending'), 'unchecked') AS age_status,
        whois_fail_count,
        whois_retry_after,
        (whois_retry_after IS NOT NULL AND whois_retry_after > NOW()) AS whois_retry_in_future,
        whois_checked_at,
        updated_at,
        CASE
          WHEN domain_created_at IS NOT NULL THEN GREATEST(1, FLOOR(EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - domain_created_at)) / 86400))::int
          ELSE age_days
        END AS age_days,
        CASE
          WHEN domain_created_at IS NOT NULL THEN ROUND((EXTRACT(EPOCH FROM (${referenceTime}::timestamptz - domain_created_at)) / 31557600)::numeric, 2)
          ELSE age_years
        END AS age_years,
        COALESCE(ad_network, 'unchecked') AS current_ad_network,
        ad_network,
        ad_manager_domain,
        primary_pub_id,
        previous_ad_network,
        ad_switched_at AS switched_at,
        ad_switched_at,
        ad_network_history AS network_history,
        ad_network_history,
        ads_txt_status,
        raw_header_snippet,
        ads_fail_count,
        ads_retry_after,
        (ads_retry_after IS NOT NULL AND ads_retry_after > NOW()) AS ads_retry_in_future,
        ads_checked_at AS checked_at,
        ads_checked_at
      FROM domain_facts
      WHERE domain = ${cleanDomain}
      LIMIT 1;
    `;

    if (!row) {
      return { ageInfo: buildPendingAge(), adInfo: buildPendingAd(null) };
    }

    const rawLookupStatus = row.lookup_status || (row.age_status === 'unchecked' ? 'pending' : row.age_status) || null;
    const wireAgeStatus = (row.age_status && row.age_status !== 'pending')
      ? row.age_status
      : (rawLookupStatus && rawLookupStatus !== 'pending' ? rawLookupStatus : 'unchecked');
    const whoisBackoff = isBackoffWindowActive(row.whois_retry_after, row.whois_retry_in_future);
    const whoisCheckedTs = row.whois_checked_at || (rawLookupStatus === 'failed' ? row.updated_at : null);
    const whoisCheckedMs = whoisCheckedTs ? new Date(whoisCheckedTs).getTime() : NaN;
    const isWhoisInCooldown = whoisBackoff.active
      || (!whoisBackoff.expired && Number.isFinite(whoisCheckedMs) && (Date.now() - whoisCheckedMs) < DOMAIN_RETRY_COOLDOWN_MS);
    const hasResolvedAge = rawLookupStatus === 'resolved' || isWhoisInCooldown;

    const ageInfo = hasResolvedAge
      ? {
          domain: row.domain || cleanDomain,
          domain_created_at: row.registered_at || null,
          registered_at: row.registered_at || null,
          updated_at_whois: row.updated_at_whois || null,
          domain_expires_at: row.expires_at || null,
          expires_at: row.expires_at || null,
          lookup_source: row.lookup_source || null,
          lookup_status: rawLookupStatus || 'resolved',
          age_status: wireAgeStatus || 'resolved',
          checked_at: row.whois_checked_at || null,
          age_days: row.age_days != null ? Number(row.age_days) : null,
          age_years: row.age_years != null ? Number(row.age_years) : null
        }
      : buildPendingAge();

    const currentAdNet = row.current_ad_network || row.ad_network || 'unchecked';
    const adsBackoff = isBackoffWindowActive(row.ads_retry_after, row.ads_retry_in_future);
    const adsCheckedAt = row.ads_checked_at || row.checked_at || (
      (currentAdNet === 'failed' || currentAdNet === 'protected') ? row.updated_at : null
    );
    const adsCheckedMs = adsCheckedAt ? new Date(adsCheckedAt).getTime() : NaN;
    const adsElapsedMs = Number.isFinite(adsCheckedMs) ? (Date.now() - adsCheckedMs) : Infinity;
    const isAdFresh = adsBackoff.active
      || (!adsBackoff.expired && adsElapsedMs < DOMAIN_RETRY_COOLDOWN_MS)
      || (
        currentAdNet !== 'unchecked' &&
        currentAdNet !== 'failed' &&
        currentAdNet !== 'protected' &&
        adsElapsedMs < (14 * 86400000)
      );

    const adSwitch = sanitizeAuthenticAdSwitch(
      row.ad_network || currentAdNet,
      row.previous_ad_network,
      row.ad_switched_at || row.switched_at
    );

    const adInfo = isAdFresh
      ? normalizeMonetizationRecord({
          domain: row.domain || cleanDomain,
          current_ad_network: currentAdNet,
          ad_network: row.ad_network || currentAdNet,
          ad_manager_domain: row.ad_manager_domain,
          primary_pub_id: row.primary_pub_id,
          previous_ad_network: adSwitch.previous_ad_network,
          switched_at: adSwitch.ad_switched_at,
          ad_switched_at: adSwitch.ad_switched_at,
          network_history: row.network_history,
          ad_network_history: row.ad_network_history,
          ads_txt_status: row.ads_txt_status,
          raw_header_snippet: row.raw_header_snippet,
          checked_at: adsCheckedAt,
          ads_checked_at: adsCheckedAt
        })
      : buildPendingAd(row);

    return { ageInfo, adInfo };
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    console.warn(`[getDomainDeepDossier] Fast-path domain_facts read failed for ${cleanDomain}:`, redactSecrets(err?.message || String(err)));
    return { ageInfo: buildPendingAge(), adInfo: buildPendingAd(null) };
  }
}
