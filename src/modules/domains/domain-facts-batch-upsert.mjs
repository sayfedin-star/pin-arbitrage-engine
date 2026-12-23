/**
 * src/modules/domains/domain-facts-batch-upsert.mjs
 *
 * Layer L4 batched `domain_facts` ads.txt persistence helper (`<= 120 NL`, 0 SCCs).
 * Deduplicates and deterministically sorts rows by `domain ASC` before executing a single
 * `jsonb_to_recordset` upsert with Sacred Non-Overwrite Law, exponential backoff, & HOT `WHERE` guard.
 */

import { jsonbParam } from '../../db/client.mjs';
import { normalizeExternalDomain } from '../../domain/pin-intelligence-domain.mjs';
import { toSafePgIsoTimestamp } from '../../domain/pg-payload-guards.mjs';
import { clampDomainAdsFields } from './ad-network-precedence.mjs';
import {
  buildAdsBackoffInitSql,
  buildAdsConflictUpdateSql
} from './domain-backoff-sql.mjs';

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

  const initBackoff = buildAdsBackoffInitSql(sql, sql`x.ad_network`, { forceRefresh });
  const conflictSql = buildAdsConflictUpdateSql(sql, { forceRefresh });

  return await sql`
    INSERT INTO domain_facts (
      domain, ad_network, ad_manager_domain, primary_pub_id,
      previous_ad_network, ad_switched_at, ad_network_history,
      ads_txt_status, raw_header_snippet, ads_fail_count, ads_retry_after,
      ads_checked_at, updated_at
    )
    SELECT
      x.domain, x.ad_network, x.ad_manager_domain, x.primary_pub_id,
      x.previous_ad_network, x.ad_switched_at, COALESCE(x.ad_network_history, '[]'::jsonb),
      x.ads_txt_status, x.raw_header_snippet,
      ${initBackoff.failCountSql}, ${initBackoff.retryAfterSql}, NOW(), NOW()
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
      ${conflictSql.setSql},
      updated_at = NOW()
    WHERE ${conflictSql.whereSql}
    RETURNING domain, ad_network, ads_fail_count, ads_retry_after;
  `;
}
