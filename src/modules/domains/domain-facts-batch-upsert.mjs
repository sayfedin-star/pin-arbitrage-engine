/**
 * src/modules/domains/domain-facts-batch-upsert.mjs
 *
 * Layer L4 batched `domain_facts` ads.txt persistence helper (`<= 120 NL`, 0 SCCs).
 * Deduplicates and deterministically sorts rows by `domain ASC` before executing a single
 * `jsonb_to_recordset` upsert with Sacred Non-Overwrite Law & HOT `WHERE` guard.
 */

import { jsonbParam } from '../../db/client.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { toSafePgIsoTimestamp } from '../../domain/pg-payload-guards.mjs';
import { clampDomainAdsFields } from './ad-network-precedence.mjs';

/**
 * Batch-upserts pre-verified ads.txt enrichment rows into shared `domain_facts (domain)`
 * in a single `jsonb_to_recordset` statement (zero per-domain write round-trips).
 */
export async function upsertDomainFactsAdsBatchSql(sql, records = [], { forceRefresh = false } = {}) {
  if (typeof sql !== 'function' || !Array.isArray(records) || records.length === 0) {
    return [];
  }
  const byDomain = new Map();
  for (const r of records) {
    const dom = normalizeExternalDomain(r?.domain);
    if (!dom) continue;
    const safe = clampDomainAdsFields(r);
    byDomain.set(dom, {
      domain: dom,
      ad_network: safe.ad_network,
      ad_manager_domain: safe.ad_manager_domain,
      primary_pub_id: safe.primary_pub_id,
      previous_ad_network: safe.previous_ad_network,
      ad_switched_at: toSafePgIsoTimestamp(r.ad_switched_at),
      ad_network_history: Array.isArray(r.ad_network_history) ? r.ad_network_history : [],
      ads_txt_status: safe.ads_txt_status ?? 'failed',
      raw_header_snippet: safe.raw_header_snippet
    });
  }
  const sorted = Array.from(byDomain.values()).sort((a, b) => a.domain.localeCompare(b.domain));
  if (sorted.length === 0) return [];

  return await sql`
    INSERT INTO domain_facts (
      domain, ad_network, ad_manager_domain, primary_pub_id,
      previous_ad_network, ad_switched_at, ad_network_history,
      ads_txt_status, raw_header_snippet, ads_checked_at, updated_at
    )
    SELECT
      x.domain, x.ad_network, x.ad_manager_domain, x.primary_pub_id,
      x.previous_ad_network, x.ad_switched_at, COALESCE(x.ad_network_history, '[]'::jsonb),
      x.ads_txt_status, x.raw_header_snippet, NOW(), NOW()
    FROM jsonb_to_recordset(${jsonbParam(sql, sorted)}) AS x(
      domain text,
      ad_network text,
      ad_manager_domain text,
      primary_pub_id text,
      previous_ad_network text,
      ad_switched_at timestamptz,
      ad_network_history jsonb,
      ads_txt_status text,
      raw_header_snippet text
    )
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
    RETURNING domain, ad_network;
  `;
}
