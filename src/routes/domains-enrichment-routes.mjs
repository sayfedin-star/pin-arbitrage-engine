/**
 * src/routes/domains-enrichment-routes.mjs
 *
 * Extracted Domain Enrichment & Status Routes (`< 200 LOC`), registered inside `domainsRoutesPlugin`:
 * - POST /api/domains/enrich (+1 route: SSRF-safe WHOIS + ads.txt, workspace domain OR `pin_id` repin dossier auth)
 * - POST /api/domains/enrich-age, POST /api/domains/enrich-ads
 * - GET /api/domains/ads-status, GET /api/domains/enrich-status
 * - POST /api/domains/enrich-all, POST /api/domains/enrich-ads-all
 */

import { jsonbParam } from '../db/client.mjs';
import { validateSafeExternalUrl } from '../lib/net-guard.mjs';
import { normalizeExternalDomain } from '../domain/pin-intelligence.mjs';
import { fetchAndCacheDomainAdNetwork, enrichMissingAdNetworksBatch, getDatabaseMonetizationStats, enrichNextUncheckedAdsBatch } from '../modules/domains/ad-network-service.mjs';
import { fetchAndCacheDomainAge, enrichMissingDomainsBatch, getDatabaseEnrichmentStats, enrichNextUncheckedBatch } from '../modules/domains/whois-age-service.mjs';
import { queryAllowedDomainsInWorkspace } from '../modules/domains/enrichment-scope-sql.mjs';
import { assertPinVisibleWithAnchor } from '../modules/workspaces/ownership-sql.mjs';
import { jsonResponse, isValidPinId, redactSecrets } from '../http/security-and-response.mjs';
import { isOrganicVaultName, getErrorStatus, queryIsDomainAllowedInWorkspace, bustDomainCaches } from './domains-helpers.mjs';

const safeInt = (v, fb) => ((typeof v === 'number' || typeof v === 'string') && Number(v) ? Number(v) : fb);

function buildUnifiedFactsPayload(ageInfo, adInfo) {
  const domainCreatedAt = ageInfo?.domain_created_at || ageInfo?.registered_at || null;
  const domainExpiresAt = ageInfo?.domain_expires_at || ageInfo?.expires_at || null;
  return {
    age_days: ageInfo?.age_days ?? null, age_years: ageInfo?.age_years ?? null,
    age_status: ageInfo?.age_status || ageInfo?.lookup_status || null,
    domain_created_at: domainCreatedAt, domain_expires_at: domainExpiresAt,
    lookup_source: ageInfo?.lookup_source || null, lookup_status: ageInfo?.lookup_status || null,
    ad_network: adInfo?.ad_network || adInfo?.current_ad_network || null,
    ad_manager_domain: adInfo?.ad_manager_domain || null, primary_pub_id: adInfo?.primary_pub_id || null,
    ads_txt_status: adInfo?.ads_txt_status || null
  };
}

async function persistPinAuthorizedDomainFacts(sql, cleanDomain, ageInfo, adInfo) {
  const ageStatus = ageInfo?.age_status || ageInfo?.lookup_status || 'failed';
  const domainCreatedAt = ageInfo?.domain_created_at || ageInfo?.registered_at || null;
  const domainExpiresAt = ageInfo?.domain_expires_at || ageInfo?.expires_at || null;
  const adNetwork = adInfo?.ad_network || adInfo?.current_ad_network || null;
  const history = Array.isArray(adInfo?.ad_network_history) ? adInfo.ad_network_history : [];
  await sql`
    INSERT INTO domain_facts (
      domain, domain_created_at, domain_expires_at, age_days, age_years, lookup_source, lookup_status, age_status,
      whois_checked_at, ad_network, ad_manager_domain, primary_pub_id, ad_network_history, ads_txt_status, ads_checked_at, updated_at
    ) VALUES (
      ${cleanDomain}, ${domainCreatedAt}, ${domainExpiresAt},
      ${ageInfo?.age_days ?? null}, ${ageInfo?.age_years ?? null}, ${ageInfo?.lookup_source || null}, ${ageStatus}, ${ageStatus},
      NOW(), ${adNetwork}, ${adInfo?.ad_manager_domain || null}, ${adInfo?.primary_pub_id || null},
      ${jsonbParam(sql, history)}, ${adInfo?.ads_txt_status || null}, NOW(), NOW()
    )
    ON CONFLICT (domain) DO UPDATE SET
      domain_created_at = COALESCE(
        CASE WHEN EXCLUDED.lookup_status = 'resolved' THEN EXCLUDED.domain_created_at ELSE NULL END,
        domain_facts.domain_created_at
      ),
      domain_expires_at = COALESCE(EXCLUDED.domain_expires_at, domain_facts.domain_expires_at),
      age_days = COALESCE(
        CASE WHEN EXCLUDED.lookup_status = 'resolved' THEN EXCLUDED.age_days ELSE NULL END,
        domain_facts.age_days
      ),
      age_years = COALESCE(
        CASE WHEN EXCLUDED.lookup_status = 'resolved' THEN EXCLUDED.age_years ELSE NULL END,
        domain_facts.age_years
      ),
      lookup_source = COALESCE(
        CASE WHEN EXCLUDED.lookup_status = 'resolved' THEN EXCLUDED.lookup_source ELSE NULL END,
        domain_facts.lookup_source
      ),
      lookup_status = CASE WHEN EXCLUDED.lookup_status = 'resolved' OR domain_facts.lookup_status = 'resolved' THEN 'resolved' ELSE EXCLUDED.lookup_status END,
      age_status = CASE WHEN EXCLUDED.age_status = 'resolved' OR domain_facts.age_status = 'resolved' THEN 'resolved' ELSE EXCLUDED.age_status END,
      whois_checked_at = NOW(),
      ad_network = CASE
        WHEN EXCLUDED.ad_network IN ('failed', 'protected', 'unchecked')
          AND domain_facts.ad_network IS NOT NULL
          AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked')
          THEN domain_facts.ad_network
        ELSE COALESCE(EXCLUDED.ad_network, domain_facts.ad_network)
      END,
      ad_manager_domain = COALESCE(EXCLUDED.ad_manager_domain, domain_facts.ad_manager_domain),
      primary_pub_id = COALESCE(EXCLUDED.primary_pub_id, domain_facts.primary_pub_id),
      ads_txt_status = CASE
        WHEN EXCLUDED.ads_txt_status IN ('failed', 'protected', 'pending')
          AND domain_facts.ad_network IS NOT NULL
          AND domain_facts.ad_network NOT IN ('failed', 'protected', 'unchecked')
          THEN COALESCE(domain_facts.ads_txt_status, EXCLUDED.ads_txt_status)
        ELSE COALESCE(EXCLUDED.ads_txt_status, domain_facts.ads_txt_status)
      END,
      ads_checked_at = NOW(), updated_at = NOW();
  `;
}

async function parseAndAuthorizeEnrichTarget(sql, numericWid, body, searchParams, defaultBatchLimit) {
  if (Array.isArray(body.domains) && body.domains.length > 0) {
    if (body.domains.length > 100) return { ok: false, response: jsonResponse({ success: false, error: 'Maximum 100 domains per batch request' }, 400) };
    const batchLimit = Math.max(1, Math.min(safeInt(body.limit, defaultBatchLimit), 50));
    const normalized = [], seen = new Set();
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
  app.post('/api/domains/enrich', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || 1;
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
        return jsonResponse({
          success: false,
          error: 'SSRF_BLOCKED',
          message: ssrfCheck.reason || 'Blocked unsafe destination URL'
        }, 400);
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
      const [ageInfo, adInfo] = await Promise.all([
        fetchAndCacheDomainAge(sql, cleanDomain, { forceRefresh, throwOnDbError: true, workspaceId: numericWid }),
        fetchAndCacheDomainAdNetwork(sql, cleanDomain, { forceRefresh, throwOnDbError: true, workspaceId: numericWid })
      ]);
      if (authorizedViaPinId) await persistPinAuthorizedDomainFacts(sql, cleanDomain, ageInfo, adInfo);
      await bustDomainCaches(numericWid);
      return jsonResponse({ success: true, domain: cleanDomain, age_info: ageInfo, ad_info: adInfo, facts: buildUnifiedFactsPayload(ageInfo, adInfo) }, 200, 0);
    } catch (err) { return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500)); }
  });

  app.post('/api/domains/enrich-age', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || 1;
    try {
      const body = await request.json().catch(() => ({}));
      const target = await parseAndAuthorizeEnrichTarget(sql, numericWid, body, searchParams, 50);
      if (!target.ok) return target.response;
      const res = target.mode === 'batch'
        ? await enrichMissingDomainsBatch(sql, target.domains, target.batchLimit, { forceRefresh: Boolean(body.force), throwOnDbError: true, workspaceId: numericWid })
        : { age_info: await fetchAndCacheDomainAge(sql, target.domain, { forceRefresh: Boolean(body.force), throwOnDbError: true, workspaceId: numericWid }) };
      await bustDomainCaches(numericWid);
      return jsonResponse({ success: true, ...res });
    } catch (err) { return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500)); }
  });

  app.post('/api/domains/enrich-ads', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || 1;
    try {
      const body = await request.json().catch(() => ({}));
      const target = await parseAndAuthorizeEnrichTarget(sql, numericWid, body, searchParams, 20);
      if (!target.ok) return target.response;
      const res = target.mode === 'batch'
        ? await enrichMissingAdNetworksBatch(sql, target.domains, target.batchLimit, { forceRefresh: Boolean(body.force), throwOnDbError: true, workspaceId: numericWid })
        : { ad_info: await fetchAndCacheDomainAdNetwork(sql, target.domain, { forceRefresh: Boolean(body.force), throwOnDbError: true, workspaceId: numericWid }) };
      await bustDomainCaches(numericWid);
      return jsonResponse({ success: true, ...res });
    } catch (err) { return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500)); }
  });

  const runStatusRoute = (fn) => async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const numericWid = Number(workspaceId) || 1;
    try {
      const stats = await fn(sql, { workspaceId: numericWid, throwOnError: true });
      if (stats?.error) return jsonResponse({ success: false, error: redactSecrets(stats.error) }, 500, 0);
      return jsonResponse({ success: true, workspace_id: numericWid, stats }, 200, 5);
    } catch (err) { return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500)); }
  };
  const runBatchAllRoute = (fn, defBatch, defConc, maxConc) => async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const numericWid = Number(workspaceId) || 1;
    try {
      const body = await request.json().catch(() => ({}));
      const result = await fn(sql, {
        workspaceId: numericWid, batchSize: Math.max(1, Math.min(safeInt(body.batch_size, defBatch), 50)),
        concurrency: Math.max(1, Math.min(safeInt(body.concurrency, defConc), maxConc)),
        forceRefresh: Boolean(body.force), excludeDomains: Array.isArray(body.exclude_domains) ? body.exclude_domains.slice(0, 5000) : []
      });
      await bustDomainCaches(numericWid);
      return jsonResponse({ success: true, workspace_id: numericWid, ...result });
    } catch (err) { return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500)); }
  };
  app.get('/api/domains/ads-status', runStatusRoute(getDatabaseMonetizationStats));
  app.get('/api/domains/enrich-status', runStatusRoute(getDatabaseEnrichmentStats));
  app.post('/api/domains/enrich-all', runBatchAllRoute(enrichNextUncheckedBatch, 20, 3, 5));
  app.post('/api/domains/enrich-ads-all', runBatchAllRoute(enrichNextUncheckedAdsBatch, 15, 2, 4));
}
