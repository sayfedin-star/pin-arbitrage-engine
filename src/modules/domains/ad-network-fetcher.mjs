/**
 * src/modules/domains/ad-network-fetcher.mjs
 *
 * Resilient streaming ads.txt fetcher (128KB cap, 6000ms timeout, SSRF-guarded)
 * and PostgreSQL cache/transition persistence for individual domains.
 * Extracted from src/modules/domains/ad-network-service.mjs.
 */

import { redactSecrets } from '../../http/security-and-response.mjs';
import { redactDomain, redactText } from '../../lib/ci-redaction.mjs';
import { jsonbParam } from '../../db/client.mjs';
import { isFatalPgSqlError } from '../../db/retry.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { toSafePgIsoTimestamp } from '../../domain/pg-payload-guards.mjs';
import {
  DOMAIN_RETRY_COOLDOWN_MS,
  domainFactsEligibleCteSql
} from './enrichment-scope-sql.mjs';
import { isBatchPreverifiedEligible } from './enrichment-batch-runner.mjs';
import { clampDomainAdsFields } from './ad-network-precedence.mjs';
import {
  KNOWN_AD_NETWORKS,
  parseAdsTxtContent,
  normalizeMonetizationRecord
} from './ad-network-parser.mjs';
import { fetchAdsTxt } from './ad-network-http.mjs';

function tagDbError(err) {
  const wrapped = err instanceof Error
    ? err
    : Object.assign(new Error(String(err?.message || err)), { code: err?.code, sqlState: err?.sqlState });
  wrapped.isDbError = true;
  return wrapped;
}

/**
 * Fetches, detects network, tracks transitions, and caches results into Unified PostgreSQL.
 */
export async function fetchAndCacheDomainAdNetwork(sql, rawDomain, { forceRefresh = false, fastPath = false, throwOnDbError = false, workspaceId = null, preverifiedEligible = false, deferPersist = false, existingRow = undefined, fetchAdsTxtFn = fetchAdsTxt } = {}) {
  const cleanDomain = normalizeExternalDomain(rawDomain);
  if (!cleanDomain) return null;

  // 1. Check existing record in shared domain_facts (domain)
  let existing = existingRow !== undefined ? existingRow : null;
  if (existingRow === undefined) {
    try {
      [existing] = await sql`
        SELECT
          domain,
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
          ads_checked_at AS checked_at,
          ads_checked_at,
          updated_at,
          NOW() AS db_now,
          EXTRACT(EPOCH FROM (
            NOW() - COALESCE(
              ads_checked_at,
              CASE WHEN COALESCE(ad_network, 'unchecked') IN ('failed', 'protected') THEN updated_at ELSE NULL END
            )
          ))::double precision AS ads_elapsed_secs
        FROM domain_facts
        WHERE domain = ${cleanDomain};
      `;
    } catch (dbReadErr) {
      console.error(`[ad-network-service] DB cache read failed for ${redactDomain(cleanDomain)}:`, redactSecrets(redactText(dbReadErr?.message || String(dbReadErr), { domains: [cleanDomain] })));
      if (isFatalPgSqlError(dbReadErr) || throwOnDbError) {
        throw tagDbError(dbReadErr);
      }
    }
  }

  // Return cached result if fresh and not forced (unified 24h retry cooldown on unchecked/failed/protected, 14d refresh cycle on resolved; anchored to PostgreSQL NOW())
  if (!forceRefresh && existing) {
    const net = existing.current_ad_network || 'unchecked';
    const checkedTs = existing.ads_checked_at || existing.checked_at || (
      (net === 'failed' || net === 'protected') ? existing.updated_at : null
    );
    const pgElapsedSecs = existing.ads_elapsed_secs !== undefined && existing.ads_elapsed_secs !== null
      ? Number(existing.ads_elapsed_secs)
      : NaN;
    const dbNowMs = existing.db_now ? new Date(existing.db_now).getTime() : NaN;
    const refNowMs = Number.isFinite(dbNowMs) ? dbNowMs : Date.now();
    const checkedMs = checkedTs ? new Date(checkedTs).getTime() : NaN;
    const elapsedMs = Number.isFinite(pgElapsedSecs)
      ? (pgElapsedSecs * 1000)
      : (Number.isFinite(checkedMs) ? (refNowMs - checkedMs) : Infinity);
    const inRecentCooldown = elapsedMs < DOMAIN_RETRY_COOLDOWN_MS;
    const isResolvedFresh = net !== 'unchecked' && net !== 'failed' && net !== 'protected' && elapsedMs < (14 * 86400000);
    if (inRecentCooldown || isResolvedFresh) {
      return {
        ...normalizeMonetizationRecord(existing),
        cached: true
      };
    }
  }

  // [INVARIANT: FAST-PATH-NON-BLOCKING] Uncached domains return immediately with pending status
  if (fastPath) {
    return {
      domain: cleanDomain,
      current_ad_network: existing?.current_ad_network || 'unchecked',
      ad_manager_domain: existing?.ad_manager_domain || null,
      primary_pub_id: existing?.primary_pub_id || null,
      previous_ad_network: existing?.previous_ad_network || null,
      switched_at: existing?.switched_at || null,
      network_history: normalizeMonetizationRecord(existing)?.network_history || [],
      ads_txt_status: 'pending',
      raw_header_snippet: existing?.raw_header_snippet || null,
      checked_at: existing?.checked_at || null,
      needs_enrichment: true
    };
  }

  // 2. Fetch ads.txt (always fall through to stamp ads_checked_at even on unexpected errors)
  let fetchRes;
  try {
    fetchRes = (await fetchAdsTxtFn(cleanDomain)) || { ok: false, status: 'failed', content: '' };
  } catch (fetchErr) {
    console.warn(
      `[ad-network-service] ads.txt fetch threw for ${redactDomain(cleanDomain)}:`,
      redactSecrets(redactText(fetchErr?.message || String(fetchErr), { domains: [cleanDomain] }))
    );
    fetchRes = { ok: false, status: 'failed', content: '' };
  }

  let detectedNetwork = KNOWN_AD_NETWORKS.FAILED;
  let managerDomain = null;
  let primaryPubId = null;
  let headerSnippet = null;
  let adsTxtStatus = fetchRes.status;

  if (fetchRes.status === 'protected') {
    detectedNetwork = KNOWN_AD_NETWORKS.PROTECTED;
    headerSnippet = 'WAF / HTML Interstitial Shielded';
  } else if (fetchRes.status === 'not_found') {
    detectedNetwork = KNOWN_AD_NETWORKS.AFFILIATE_ONLY;
    headerSnippet = fetchRes.httpStatus === 410 ? 'No ads.txt found (HTTP 410)' : 'No ads.txt found (HTTP 404)';
  } else if (fetchRes.status === 'resolved') {
    const parsed = parseAdsTxtContent(fetchRes.content);
    detectedNetwork = parsed.network;
    managerDomain = parsed.manager_domain;
    primaryPubId = parsed.primary_pub_id;
    headerSnippet = parsed.raw_header_snippet;
    if (detectedNetwork === KNOWN_AD_NETWORKS.PROTECTED) {
      adsTxtStatus = 'protected';
    }
  }

  // 3. Sacred Non-Overwrite Law & Authentic Switch Tracking
  let prevNetwork = existing?.previous_ad_network || null;
  let switchedAt = existing?.switched_at || null;
  let networkHistory = [];
  if (Array.isArray(existing?.network_history)) {
    networkHistory = [...existing.network_history];
  } else if (typeof existing?.network_history === 'string' && existing.network_history.trim()) {
    try {
      const parsed = JSON.parse(existing.network_history);
      if (Array.isArray(parsed)) networkHistory = parsed;
    } catch (_) {}
  }

  const oldNetwork = existing?.current_ad_network;
  const isMeaningfulOld = Boolean(oldNetwork && oldNetwork !== 'unchecked' && oldNetwork !== 'failed' && oldNetwork !== 'protected');
  const hasPriorDisplayNetwork = Boolean(
    isMeaningfulOld &&
    oldNetwork !== KNOWN_AD_NETWORKS.AFFILIATE_ONLY &&
    oldNetwork !== KNOWN_AD_NETWORKS.ORGANIC_UNLINKED
  );
  const isTransientOrProtected = (
    detectedNetwork === KNOWN_AD_NETWORKS.FAILED ||
    detectedNetwork === KNOWN_AD_NETWORKS.PROTECTED ||
    detectedNetwork === KNOWN_AD_NETWORKS.UNCHECKED
  );
  const isDetectedDisplayNetwork = Boolean(
    !isTransientOrProtected &&
    detectedNetwork !== KNOWN_AD_NETWORKS.AFFILIATE_ONLY &&
    detectedNetwork !== KNOWN_AD_NETWORKS.ORGANIC_UNLINKED
  );
  const isNotFoundOverPriorDisplay = fetchRes.status === 'not_found' && hasPriorDisplayNetwork;
  const preserveExisting = (isTransientOrProtected && isMeaningfulOld) || isNotFoundOverPriorDisplay;

  if (!preserveExisting && hasPriorDisplayNetwork && isDetectedDisplayNetwork && oldNetwork !== detectedNetwork) {
    prevNetwork = oldNetwork;
    switchedAt = new Date().toISOString();
    networkHistory.push({
      from_network: oldNetwork,
      to_network: detectedNetwork,
      switched_at: switchedAt,
      previous_manager: existing.ad_manager_domain || null,
      new_manager: managerDomain || null
    });
  }

  const safeFields = clampDomainAdsFields({
    ad_network: preserveExisting ? oldNetwork : detectedNetwork,
    ad_manager_domain: preserveExisting ? (existing?.ad_manager_domain ?? null) : managerDomain,
    primary_pub_id: preserveExisting ? (existing?.primary_pub_id ?? null) : primaryPubId,
    previous_ad_network: prevNetwork,
    ads_txt_status: preserveExisting ? (existing?.ads_txt_status || adsTxtStatus) : adsTxtStatus,
    raw_header_snippet: preserveExisting ? (existing?.raw_header_snippet ?? null) : headerSnippet
  });
  const finalNetwork = safeFields.ad_network || KNOWN_AD_NETWORKS.FAILED;
  const finalManagerDomain = safeFields.ad_manager_domain;
  const finalPrimaryPubId = safeFields.primary_pub_id;
  const finalPrevNetwork = safeFields.previous_ad_network;
  const finalSwitchedAt = toSafePgIsoTimestamp(switchedAt);
  const finalAdsTxtStatus = safeFields.ads_txt_status || 'failed';
  const finalHeaderSnippet = safeFields.raw_header_snippet;

  if (deferPersist) {
    const norm = normalizeMonetizationRecord({
      domain: cleanDomain,
      current_ad_network: finalNetwork,
      ad_manager_domain: finalManagerDomain ?? existing?.ad_manager_domain ?? null,
      primary_pub_id: finalPrimaryPubId ?? existing?.primary_pub_id ?? null,
      previous_ad_network: finalPrevNetwork,
      switched_at: finalSwitchedAt,
      network_history: networkHistory,
      ads_txt_status: finalAdsTxtStatus,
      raw_header_snippet: finalHeaderSnippet ?? existing?.raw_header_snippet ?? null,
      checked_at: new Date().toISOString()
    });
    return {
      ...norm,
      _persistRow: {
        domain: cleanDomain, ad_network: finalNetwork, ad_manager_domain: finalManagerDomain,
        primary_pub_id: finalPrimaryPubId, previous_ad_network: finalPrevNetwork, ad_switched_at: finalSwitchedAt,
        ad_network_history: networkHistory, ads_txt_status: finalAdsTxtStatus, raw_header_snippet: finalHeaderSnippet
      }
    };
  }

  const eligibleCte = (Boolean(preverifiedEligible) || isBatchPreverifiedEligible(cleanDomain, workspaceId))
    ? sql`WITH eligible AS (SELECT 1 AS ok)`
    : domainFactsEligibleCteSql(sql, cleanDomain, { workspaceId });

  try {
    const [saved] = await sql`
      ${eligibleCte}
      INSERT INTO domain_facts (
        domain, ad_network, ad_manager_domain, primary_pub_id,
        previous_ad_network, ad_switched_at, ad_network_history,
        ads_txt_status, raw_header_snippet, ads_checked_at, updated_at
      )
      SELECT
        ${cleanDomain}, ${finalNetwork}, ${finalManagerDomain}, ${finalPrimaryPubId},
        ${finalPrevNetwork}, ${finalSwitchedAt}, ${jsonbParam(sql, networkHistory)},
        ${finalAdsTxtStatus}, ${finalHeaderSnippet}, NOW(), NOW()
      FROM eligible
      ON CONFLICT (domain) DO UPDATE SET
        ad_network = CASE
          WHEN (EXCLUDED.ad_network IN ('failed', 'protected', 'unchecked') AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked'))
            OR (EXCLUDED.ad_network = 'affiliate_only' AND EXCLUDED.ads_txt_status = 'not_found' AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked', 'affiliate_only', 'organic_unlinked'))
            THEN domain_facts.ad_network
          ELSE EXCLUDED.ad_network
        END,
        ad_manager_domain = CASE
          WHEN (EXCLUDED.ad_network IN ('failed', 'protected', 'unchecked') AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked'))
            OR (EXCLUDED.ad_network = 'affiliate_only' AND EXCLUDED.ads_txt_status = 'not_found' AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked', 'affiliate_only', 'organic_unlinked'))
            THEN domain_facts.ad_manager_domain
          ELSE COALESCE(EXCLUDED.ad_manager_domain, domain_facts.ad_manager_domain)
        END,
        primary_pub_id = CASE
          WHEN (EXCLUDED.ad_network IN ('failed', 'protected', 'unchecked') AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked'))
            OR (EXCLUDED.ad_network = 'affiliate_only' AND EXCLUDED.ads_txt_status = 'not_found' AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked', 'affiliate_only', 'organic_unlinked'))
            THEN domain_facts.primary_pub_id
          ELSE COALESCE(EXCLUDED.primary_pub_id, domain_facts.primary_pub_id)
        END,
        previous_ad_network = CASE
          WHEN (EXCLUDED.ad_network IN ('failed', 'protected', 'unchecked') AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked'))
            OR (EXCLUDED.ad_network = 'affiliate_only' AND EXCLUDED.ads_txt_status = 'not_found' AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked', 'affiliate_only', 'organic_unlinked'))
            THEN domain_facts.previous_ad_network
          ELSE COALESCE(EXCLUDED.previous_ad_network, domain_facts.previous_ad_network)
        END,
        ad_switched_at = CASE
          WHEN (EXCLUDED.ad_network IN ('failed', 'protected', 'unchecked') AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked'))
            OR (EXCLUDED.ad_network = 'affiliate_only' AND EXCLUDED.ads_txt_status = 'not_found' AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked', 'affiliate_only', 'organic_unlinked'))
            THEN domain_facts.ad_switched_at
          ELSE COALESCE(EXCLUDED.ad_switched_at, domain_facts.ad_switched_at)
        END,
        ad_network_history = CASE
          WHEN EXCLUDED.ad_network IS NULL
            OR (EXCLUDED.ad_network IN ('failed', 'protected', 'unchecked') AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked'))
            OR (EXCLUDED.ad_network = 'affiliate_only' AND EXCLUDED.ads_txt_status = 'not_found' AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked', 'affiliate_only', 'organic_unlinked'))
            THEN domain_facts.ad_network_history
          ELSE EXCLUDED.ad_network_history
        END,
        ads_txt_status = CASE
          WHEN (EXCLUDED.ads_txt_status IN ('failed', 'protected', 'pending') AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked'))
            OR (EXCLUDED.ad_network = 'affiliate_only' AND EXCLUDED.ads_txt_status = 'not_found' AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked', 'affiliate_only', 'organic_unlinked'))
            THEN COALESCE(domain_facts.ads_txt_status, EXCLUDED.ads_txt_status)
          ELSE EXCLUDED.ads_txt_status
        END,
        raw_header_snippet = CASE
          WHEN (EXCLUDED.ad_network IN ('failed', 'protected', 'unchecked') AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked'))
            OR (EXCLUDED.ad_network = 'affiliate_only' AND EXCLUDED.ads_txt_status = 'not_found' AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked', 'affiliate_only', 'organic_unlinked'))
            THEN domain_facts.raw_header_snippet
          ELSE COALESCE(EXCLUDED.raw_header_snippet, domain_facts.raw_header_snippet)
        END,
        ads_checked_at = NOW(),
        updated_at = NOW()
      WHERE ${Boolean(forceRefresh)} = TRUE
        OR domain_facts.ads_checked_at IS NULL
        OR domain_facts.ads_checked_at <= NOW() - INTERVAL '2 minutes'
        OR (
          NOT (
            (EXCLUDED.ad_network IN ('failed', 'protected', 'unchecked') AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked'))
            OR (EXCLUDED.ad_network = 'affiliate_only' AND EXCLUDED.ads_txt_status = 'not_found' AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked', 'affiliate_only', 'organic_unlinked'))
          )
          AND (
            EXCLUDED.ad_network IS DISTINCT FROM domain_facts.ad_network
            OR COALESCE(EXCLUDED.ad_manager_domain, domain_facts.ad_manager_domain) IS DISTINCT FROM domain_facts.ad_manager_domain
            OR COALESCE(EXCLUDED.primary_pub_id, domain_facts.primary_pub_id) IS DISTINCT FROM domain_facts.primary_pub_id
            OR COALESCE(EXCLUDED.previous_ad_network, domain_facts.previous_ad_network) IS DISTINCT FROM domain_facts.previous_ad_network
            OR COALESCE(EXCLUDED.ad_switched_at, domain_facts.ad_switched_at) IS DISTINCT FROM domain_facts.ad_switched_at
            OR EXCLUDED.ad_network_history IS DISTINCT FROM domain_facts.ad_network_history
            OR EXCLUDED.ads_txt_status IS DISTINCT FROM domain_facts.ads_txt_status
            OR COALESCE(EXCLUDED.raw_header_snippet, domain_facts.raw_header_snippet) IS DISTINCT FROM domain_facts.raw_header_snippet
          )
        )
      RETURNING
        domain,
        ad_network AS current_ad_network,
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
        ads_checked_at AS checked_at,
        ads_checked_at;
    `;

    if (saved) {
      return normalizeMonetizationRecord(saved);
    }

    return normalizeMonetizationRecord({
      domain: cleanDomain,
      current_ad_network: finalNetwork,
      ad_manager_domain: finalManagerDomain ?? existing?.ad_manager_domain ?? null,
      primary_pub_id: finalPrimaryPubId ?? existing?.primary_pub_id ?? null,
      previous_ad_network: finalPrevNetwork,
      switched_at: finalSwitchedAt,
      network_history: networkHistory,
      ads_txt_status: finalAdsTxtStatus,
      raw_header_snippet: finalHeaderSnippet ?? existing?.raw_header_snippet ?? null,
      checked_at: existing?.ads_checked_at || new Date().toISOString()
    });
  } catch (dbWriteErr) {
    console.error(`[ad-network-service] DB persist failed for ${redactDomain(cleanDomain)}:`, redactSecrets(redactText(dbWriteErr?.message || String(dbWriteErr), { domains: [cleanDomain] })));
    if (isFatalPgSqlError(dbWriteErr) || throwOnDbError) {
      throw tagDbError(dbWriteErr);
    }
    return normalizeMonetizationRecord({
      domain: cleanDomain,
      current_ad_network: finalNetwork,
      ad_manager_domain: finalManagerDomain ?? existing?.ad_manager_domain ?? null,
      primary_pub_id: finalPrimaryPubId ?? existing?.primary_pub_id ?? null,
      previous_ad_network: finalPrevNetwork,
      switched_at: finalSwitchedAt,
      network_history: networkHistory,
      ads_txt_status: finalAdsTxtStatus,
      raw_header_snippet: finalHeaderSnippet ?? existing?.raw_header_snippet ?? null,
      checked_at: existing?.ads_checked_at || new Date().toISOString()
    });
  }
}
