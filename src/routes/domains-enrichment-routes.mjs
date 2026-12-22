/**
 * src/routes/domains-enrichment-routes.mjs
 *
 * Extracted Domain Enrichment & Status Routes, registered inside `domainsRoutesPlugin`:
 * - POST /api/domains/enrich (SSRF-safe WHOIS + ads.txt, workspace domain OR `pin_id` repin dossier auth)
 * - POST /api/domains/enrich-age, POST /api/domains/enrich-ads
 * - GET /api/domains/ads-status, GET /api/domains/enrich-status
 */

import { jsonbParam } from '../db/client.mjs';
import { validateSafeExternalUrl } from '../lib/net-guard.mjs';
import { normalizeExternalDomain } from '../domain/pin-intelligence-domain.mjs';
import {
  fetchAndCacheDomainAdNetwork,
  enrichMissingAdNetworksBatch,
  getDatabaseMonetizationStats
} from '../modules/domains/ad-network-service.mjs';
import {
  fetchAndCacheDomainAge,
  enrichMissingDomainsBatch,
  getDatabaseEnrichmentStats
} from '../modules/domains/whois-age-service.mjs';
import { queryAllowedDomainsInWorkspace } from '../modules/domains/enrichment-scope-sql.mjs';
import { assertPinVisibleWithAnchor } from '../modules/workspaces/ownership-sql.mjs';
import { jsonResponse, isValidPinId, redactSecrets } from '../http/security-and-response.mjs';
import { isOrganicVaultName, queryIsDomainAllowedInWorkspace, bustDomainCaches } from './domains-helpers.mjs';
import { handleRouteContractError } from './route-contract.mjs';
import { resolveEffectiveWorkspaceId } from './route-helpers.mjs';

const safeInt = (v, fb) => ((typeof v === 'number' || typeof v === 'string') && Number.isFinite(Number(v)) && Number(v) ? Math.trunc(Number(v)) : fb);
const MANUAL_RESCAN_WINDOW_MS = 60_000;
const MANUAL_RESCAN_MAX_PER_WINDOW = 3;
const MANUAL_RESCAN_MAX_BUCKETS = 1000;
const manualForceRescanBuckets = new Map();

export function _resetManualEnrichCooldownForTest() {
  manualForceRescanBuckets.clear();
}

export function _getManualEnrichBucketCountForTest() {
  return manualForceRescanBuckets.size;
}

export function _checkManualForceAntiAbuseForTest(workspaceId, domains, nowMs = Date.now()) {
  return checkManualForceAntiAbuseBatch(workspaceId, Array.isArray(domains) ? domains : [domains], nowMs);
}

function checkManualForceAntiAbuseBatch(workspaceId, domains, nowMs = Date.now()) {
  const uniqueDomains = Array.from(new Set(domains.filter(Boolean)));
  const pending = [];
  let maxRetryAfterSec = 0;

  // Phase 1: check all domains up front without mutating any bucket so a rejected batch never partially burns quota.
  for (const domain of uniqueDomains) {
    const key = `${workspaceId}:${domain}`;
    const existing = manualForceRescanBuckets.get(key);
    const recent = existing ? existing.filter((t) => nowMs - t < MANUAL_RESCAN_WINDOW_MS) : [];
    if (recent.length >= MANUAL_RESCAN_MAX_PER_WINDOW) {
      const retrySec = Math.max(1, Math.ceil((MANUAL_RESCAN_WINDOW_MS - (nowMs - recent[0])) / 1000));
      if (retrySec > maxRetryAfterSec) maxRetryAfterSec = retrySec;
    } else {
      pending.push({ key, recent });
    }
  }
  if (maxRetryAfterSec > 0) {
    return { allowed: false, retryAfterSec: maxRetryAfterSec };
  }

  // Phase 2: commit atomically with O(1) LRU eviction capped at MANUAL_RESCAN_MAX_BUCKETS.
  for (const { key, recent } of pending) {
    recent.push(nowMs);
    if (manualForceRescanBuckets.has(key)) {
      manualForceRescanBuckets.delete(key);
    } else {
      while (manualForceRescanBuckets.size >= MANUAL_RESCAN_MAX_BUCKETS) {
        const oldestKey = manualForceRescanBuckets.keys().next().value;
        if (oldestKey === undefined) break;
        manualForceRescanBuckets.delete(oldestKey);
      }
    }
    manualForceRescanBuckets.set(key, recent);
  }
  return { allowed: true, retryAfterSec: 0 };
}

function buildUnifiedFactsPayload(ageInfo, adInfo) {
  return {
    age_days: ageInfo?.age_days ?? null,
    age_years: ageInfo?.age_years ?? null,
    age_status: ageInfo?.age_status || ageInfo?.lookup_status || null,
    domain_created_at: ageInfo?.domain_created_at || ageInfo?.registered_at || null,
    domain_expires_at: ageInfo?.domain_expires_at || ageInfo?.expires_at || null,
    lookup_source: ageInfo?.lookup_source || null,
    lookup_status: ageInfo?.lookup_status || null,
    ad_network: adInfo?.ad_network || adInfo?.current_ad_network || null,
    ad_manager_domain: adInfo?.ad_manager_domain || null,
    primary_pub_id: adInfo?.primary_pub_id || null,
    previous_ad_network: adInfo?.previous_ad_network || null,
    ad_switched_at: adInfo?.ad_switched_at || adInfo?.switched_at || null,
    ads_txt_status: adInfo?.ads_txt_status || null
  };
}

async function persistPinAuthorizedDomainFacts(sql, cleanDomain, ageInfo, adInfo) {
  const ageStatus = ageInfo?.age_status || ageInfo?.lookup_status || 'failed';
  const domainCreatedAt = ageInfo?.domain_created_at || ageInfo?.registered_at || null;
  const updatedAtWhois = ageInfo?.updated_at_whois || null;
  const domainExpiresAt = ageInfo?.domain_expires_at || ageInfo?.expires_at || null;
  const adNetwork = adInfo?.ad_network || adInfo?.current_ad_network || null;
  const prevNetwork = adInfo?.previous_ad_network || null;
  const switchedAt = adInfo?.ad_switched_at || adInfo?.switched_at || null;
  const rawHeaderSnippet = adInfo?.raw_header_snippet || null;
  const history = Array.isArray(adInfo?.ad_network_history)
    ? adInfo.ad_network_history
    : (Array.isArray(adInfo?.network_history) ? adInfo.network_history : []);
  const [saved] = await sql`
    INSERT INTO domain_facts (
      domain, domain_created_at, updated_at_whois, domain_expires_at, age_days, age_years, lookup_source, lookup_status, age_status,
      whois_checked_at, ad_network, ad_manager_domain, primary_pub_id, previous_ad_network, ad_switched_at, ad_network_history,
      ads_txt_status, raw_header_snippet, ads_checked_at, updated_at
    ) VALUES (
      ${cleanDomain}, ${domainCreatedAt}, ${updatedAtWhois}, ${domainExpiresAt},
      ${ageInfo?.age_days ?? null}, ${ageInfo?.age_years ?? null}, ${ageInfo?.lookup_source || null}, ${ageStatus}, ${ageStatus},
      NOW(), ${adNetwork}, ${adInfo?.ad_manager_domain || null}, ${adInfo?.primary_pub_id || null},
      ${prevNetwork}, ${switchedAt}, ${jsonbParam(sql, history)},
      ${adInfo?.ads_txt_status || null}, ${rawHeaderSnippet}, NOW(), NOW()
    )
    ON CONFLICT (domain) DO UPDATE SET
      domain_created_at = COALESCE(
        CASE WHEN EXCLUDED.lookup_status = 'resolved' AND NOT (EXCLUDED.lookup_source = 'crt_sh' AND domain_facts.domain_created_at IS NOT NULL AND COALESCE(domain_facts.lookup_source, '') NOT IN ('', 'crt_sh')) THEN EXCLUDED.domain_created_at ELSE NULL END,
        domain_facts.domain_created_at
      ),
      updated_at_whois = COALESCE(EXCLUDED.updated_at_whois, domain_facts.updated_at_whois),
      domain_expires_at = COALESCE(EXCLUDED.domain_expires_at, domain_facts.domain_expires_at),
      age_days = COALESCE(
        CASE WHEN EXCLUDED.lookup_status = 'resolved' AND NOT (EXCLUDED.lookup_source = 'crt_sh' AND domain_facts.domain_created_at IS NOT NULL AND COALESCE(domain_facts.lookup_source, '') NOT IN ('', 'crt_sh')) THEN EXCLUDED.age_days ELSE NULL END,
        domain_facts.age_days
      ),
      age_years = COALESCE(
        CASE WHEN EXCLUDED.lookup_status = 'resolved' AND NOT (EXCLUDED.lookup_source = 'crt_sh' AND domain_facts.domain_created_at IS NOT NULL AND COALESCE(domain_facts.lookup_source, '') NOT IN ('', 'crt_sh')) THEN EXCLUDED.age_years ELSE NULL END,
        domain_facts.age_years
      ),
      lookup_source = COALESCE(
        CASE WHEN EXCLUDED.lookup_status = 'resolved' AND NOT (EXCLUDED.lookup_source = 'crt_sh' AND domain_facts.domain_created_at IS NOT NULL AND COALESCE(domain_facts.lookup_source, '') NOT IN ('', 'crt_sh')) THEN EXCLUDED.lookup_source ELSE NULL END,
        domain_facts.lookup_source
      ),
      lookup_status = CASE
        WHEN EXCLUDED.lookup_status = 'resolved' OR domain_facts.lookup_status = 'resolved' OR domain_facts.age_status = 'resolved' OR domain_facts.domain_created_at IS NOT NULL OR domain_facts.age_days IS NOT NULL THEN 'resolved'
        ELSE EXCLUDED.lookup_status
      END,
      age_status = CASE
        WHEN EXCLUDED.age_status = 'resolved' OR domain_facts.age_status = 'resolved' OR domain_facts.lookup_status = 'resolved' OR domain_facts.domain_created_at IS NOT NULL OR domain_facts.age_days IS NOT NULL THEN 'resolved'
        ELSE EXCLUDED.age_status
      END,
      whois_checked_at = NOW(),
      ad_network = CASE
        WHEN (EXCLUDED.ad_network IN ('failed', 'protected', 'unchecked') AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked'))
          OR (EXCLUDED.ad_network = 'affiliate_only' AND EXCLUDED.ads_txt_status = 'not_found' AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked', 'affiliate_only', 'organic_unlinked'))
          THEN domain_facts.ad_network
        ELSE COALESCE(EXCLUDED.ad_network, domain_facts.ad_network)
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
        ELSE COALESCE(EXCLUDED.ads_txt_status, domain_facts.ads_txt_status)
      END,
      raw_header_snippet = CASE
        WHEN (EXCLUDED.ad_network IN ('failed', 'protected', 'unchecked') AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked'))
          OR (EXCLUDED.ad_network = 'affiliate_only' AND EXCLUDED.ads_txt_status = 'not_found' AND domain_facts.ad_network IS NOT NULL AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked', 'affiliate_only', 'organic_unlinked'))
          THEN domain_facts.raw_header_snippet
        ELSE COALESCE(EXCLUDED.raw_header_snippet, domain_facts.raw_header_snippet)
      END,
      ads_checked_at = NOW(), updated_at = NOW()
    RETURNING
      domain, domain_created_at, updated_at_whois, domain_expires_at, age_days, age_years, lookup_source, lookup_status, age_status,
      ad_network, ad_manager_domain, primary_pub_id, previous_ad_network, ad_switched_at, ad_network_history, ads_txt_status, raw_header_snippet;
  `;
  return saved || null;
}

async function parseAndAuthorizeEnrichTarget(sql, numericWid, body, searchParams, defaultBatchLimit) {
  if (Array.isArray(body.domains) && body.domains.length > 0) {
    if (body.domains.length > 100) return { ok: false, response: jsonResponse({ success: false, error: 'Maximum 100 domains per batch request' }, 400) };
    const maxBatchLimit = Math.max(1, Math.trunc(Number(defaultBatchLimit) || 50));
    const batchLimit = Math.max(1, Math.min(safeInt(body.limit, maxBatchLimit), maxBatchLimit));
    const normalized = [];
    const seen = new Set();
    for (const rawItem of body.domains) {
      if (typeof rawItem !== 'string' || isOrganicVaultName(rawItem)) return { ok: false, response: jsonResponse({ success: false, error: 'Invalid domain format' }, 400) };
      const clean = normalizeExternalDomain(rawItem);
      if (!clean) return { ok: false, response: jsonResponse({ success: false, error: 'Invalid domain format' }, 400) };
      if (!seen.has(clean)) { seen.add(clean); normalized.push(clean); }
    }
    const allowedSet = await queryAllowedDomainsInWorkspace(sql, normalized, numericWid);
    if (normalized.some((d) => !allowedSet.has(d))) return { ok: false, response: jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Domain not found in current workspace' }, 404) };
    return { ok: true, mode: 'batch', domains: normalized.slice(0, batchLimit), batchLimit };
  }
  const singleDomain = body.domain || searchParams.get('domain');
  if (!singleDomain || typeof singleDomain !== 'string') return { ok: false, response: jsonResponse({ error: 'domain or domains[] is required' }, 400) };
  if (isOrganicVaultName(singleDomain)) return { ok: false, response: jsonResponse({ success: false, error: 'Invalid domain format' }, 400) };
  const clean = normalizeExternalDomain(singleDomain);
  if (!clean) return { ok: false, response: jsonResponse({ success: false, error: 'Invalid domain format' }, 400) };
  if (!(await queryIsDomainAllowedInWorkspace(sql, numericWid, clean))) return { ok: false, response: jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Domain not found in current workspace' }, 404) };
  return { ok: true, mode: 'single', domain: clean };
}

export function registerDomainEnrichmentRoutes(app) {
  app.post('/api/domains/enrich', async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    try {
      const body = await request.json().catch(() => ({}));
      const rawDomain = body.domain || searchParams.get('domain');
      if (!rawDomain || typeof rawDomain !== 'string' || isOrganicVaultName(rawDomain)) {
        return jsonResponse({ success: false, error: 'INVALID_DOMAIN', message: 'Valid external domain is required' }, 400);
      }
      const cleanDomain = normalizeExternalDomain(rawDomain);
      if (!cleanDomain) return jsonResponse({ success: false, error: 'INVALID_DOMAIN', message: 'Invalid domain format' }, 400);
      const ssrfCheck = validateSafeExternalUrl(`https://${cleanDomain}/ads.txt`);
      if (!ssrfCheck.safe) {
        return jsonResponse({ success: false, error: 'SSRF_BLOCKED', message: ssrfCheck.reason || 'Blocked unsafe destination URL' }, 400);
      }
      const rawPinId = String(body.pin_id || searchParams.get('pin_id') || '').trim();
      let authorizedViaPinId = false;
      if (rawPinId) {
        if (!isValidPinId(rawPinId)) return jsonResponse({ success: false, error: 'INVALID_PIN_ID', message: 'Valid numeric pin_id is required' }, 400);
        await assertPinVisibleWithAnchor(sql, rawPinId, numericWid);
        const [pinDomRow] = await sql`SELECT clean_domain, domain, destination_url FROM universal_master_pins WHERE pin_id = ${rawPinId} LIMIT 1;`;
        const pinDom = normalizeExternalDomain(pinDomRow?.clean_domain || pinDomRow?.domain || pinDomRow?.destination_url || '');
        if (!pinDom || pinDom !== cleanDomain) return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Domain does not match target pin in current workspace' }, 404);
        authorizedViaPinId = true;
      } else if (!(await queryIsDomainAllowedInWorkspace(sql, numericWid, cleanDomain))) {
        return jsonResponse({ success: false, error: 'NOT_FOUND', message: 'Domain not found in current workspace' }, 404);
      }
      const forceRefresh = Boolean(body.force);
      if (forceRefresh) {
        const antiAbuse = checkManualForceAntiAbuseBatch(numericWid, [cleanDomain]);
        if (!antiAbuse.allowed) {
          return jsonResponse(
            {
              success: false,
              error: 'RATE_LIMITED',
              message: 'Too many manual re-scans for this domain; please retry shortly.',
              retry_after_seconds: antiAbuse.retryAfterSec
            },
            429,
            0,
            { 'Retry-After': String(antiAbuse.retryAfterSec) }
          );
        }
      }
      const [ageInfo, adInfo] = await Promise.all([
        fetchAndCacheDomainAge(sql, cleanDomain, { forceRefresh, throwOnDbError: true, workspaceId: numericWid }),
        fetchAndCacheDomainAdNetwork(sql, cleanDomain, { forceRefresh, throwOnDbError: true, workspaceId: numericWid })
      ]);
      const persisted = authorizedViaPinId ? await persistPinAuthorizedDomainFacts(sql, cleanDomain, ageInfo, adInfo) : null;
      const finalAge = persisted ? { ...ageInfo, ...persisted, registered_at: persisted.domain_created_at, expires_at: persisted.domain_expires_at } : ageInfo;
      const finalAd = persisted ? { ...adInfo, ...persisted, current_ad_network: persisted.ad_network, switched_at: persisted.ad_switched_at, network_history: persisted.ad_network_history } : adInfo;
      await bustDomainCaches(numericWid);
      return jsonResponse({ success: true, domain: cleanDomain, age_info: finalAge, ad_info: finalAd, facts: buildUnifiedFactsPayload(finalAge, finalAd) }, 200, 0);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  });

  const runEnrichRoute = ({ defaultBatchLimit, batchFn, singleFn, singleKey }) => async (request, reply) => {
    const { sql, workspaceId, env, searchParams } = request.paeApi;
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    try {
      const body = await request.json().catch(() => ({}));
      const target = await parseAndAuthorizeEnrichTarget(sql, numericWid, body, searchParams, defaultBatchLimit);
      if (!target.ok) return target.response;
      const forceRefresh = Boolean(body.force);
      if (forceRefresh) {
        const domainsToCheck = target.mode === 'batch' ? target.domains : [target.domain];
        const antiAbuse = checkManualForceAntiAbuseBatch(numericWid, domainsToCheck);
        if (!antiAbuse.allowed) {
          return jsonResponse(
            {
              success: false,
              error: 'RATE_LIMITED',
              message: 'Too many manual re-scans for this domain; please retry shortly.',
              retry_after_seconds: antiAbuse.retryAfterSec
            },
            429,
            0,
            { 'Retry-After': String(antiAbuse.retryAfterSec) }
          );
        }
      }
      const opts = {
        forceRefresh,
        throwOnDbError: true,
        workspaceId: numericWid,
        ...(typeof env?.FETCH_DOMAIN_AGE === 'function' ? { fetchAgeFn: env.FETCH_DOMAIN_AGE, delayFn: async () => {} } : {}),
        ...(typeof env?.FETCH_DOMAIN_ADS === 'function' ? { fetchAdFn: env.FETCH_DOMAIN_ADS, delayFn: async () => {} } : {})
      };
      const res = target.mode === 'batch'
        ? await batchFn(sql, target.domains, target.batchLimit, opts)
        : { [singleKey]: await singleFn(sql, target.domain, opts) };
      await bustDomainCaches(numericWid);
      return jsonResponse({ success: true, ...res });
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  };

  const runStatusRoute = (fn) => async (request, reply) => {
    const { sql, workspaceId, env } = request.paeApi;
    const numericWid = resolveEffectiveWorkspaceId(workspaceId);
    try {
      const stats = await fn(sql, { workspaceId: numericWid, throwOnError: true });
      if (stats?.error) return jsonResponse({ success: false, error: redactSecrets(stats.error) }, 500, 0);
      return jsonResponse({ success: true, workspace_id: numericWid, stats }, 200, 5);
    } catch (err) {
      return await handleRouteContractError(err, { env, reply });
    }
  };

  app.post('/api/domains/enrich-age', runEnrichRoute({
    defaultBatchLimit: 50, batchFn: enrichMissingDomainsBatch, singleFn: fetchAndCacheDomainAge, singleKey: 'age_info'
  }));
  app.post('/api/domains/enrich-ads', runEnrichRoute({
    defaultBatchLimit: 20, batchFn: enrichMissingAdNetworksBatch, singleFn: fetchAndCacheDomainAdNetwork, singleKey: 'ad_info'
  }));
  app.get('/api/domains/ads-status', runStatusRoute(getDatabaseMonetizationStats));
  app.get('/api/domains/enrich-status', runStatusRoute(getDatabaseEnrichmentStats));
}
