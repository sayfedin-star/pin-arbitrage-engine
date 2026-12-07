/**
 * src/routes/domains-enrich-routes.mjs
 *
 * Workspace-scoped Domain WHOIS Age & ads.txt Monetization Enrichment Routes
 * extracted from `src/routes/domains.mjs` (`< 485 LOC` discipline).
 * Enforces active `workspaceId` across status & batch enrichment endpoints (`F-23`)
 * while persisting results into shared `domain_facts (domain)`.
 */

import { normalizeExternalDomain } from '../domain/pin-intelligence.mjs';
import {
  fetchAndCacheDomainAdNetwork,
  enrichMissingAdNetworksBatch,
  getDatabaseMonetizationStats,
  enrichNextUncheckedAdsBatch
} from '../modules/domains/ad-network-service.mjs';
import {
  fetchAndCacheDomainAge,
  enrichMissingDomainsBatch,
  getDatabaseEnrichmentStats,
  enrichNextUncheckedBatch
} from '../modules/domains/whois-age-service.mjs';
import {
  jsonResponse,
  redactSecrets
} from '../http/security-and-response.mjs';
import {
  isOrganicVaultName,
  getErrorStatus,
  bustDomainCaches
} from './domains-helpers.mjs';

export function registerDomainEnrichmentRoutes(app) {
  const safeInt = (v, fb) => ((typeof v === 'number' || typeof v === 'string') && Number(v) ? Number(v) : fb);

  // 4. POST /api/domains/enrich-age
  app.post('/api/domains/enrich-age', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || 1;
    try {
      const body = await request.json().catch(() => ({}));
      if (Array.isArray(body.domains) && body.domains.length > 0) {
        const batchLimit = Math.max(1, Math.min(safeInt(body.limit, 50), 50));
        const batchRes = await enrichMissingDomainsBatch(sql, body.domains, batchLimit, { forceRefresh: Boolean(body.force) });
        await bustDomainCaches(numericWid);
        return jsonResponse({ success: true, ...batchRes });
      }
      const singleDomain = body.domain || searchParams.get('domain');
      if (!singleDomain || typeof singleDomain !== 'string') return jsonResponse({ error: 'domain or domains[] is required' }, 400);
      if (isOrganicVaultName(singleDomain)) return jsonResponse({ success: false, error: 'Invalid domain format' }, 400);
      const clean = normalizeExternalDomain(singleDomain);
      if (!clean) return jsonResponse({ success: false, error: 'Invalid domain format' }, 400);
      const ageData = await fetchAndCacheDomainAge(sql, clean, {
        forceRefresh: Boolean(body.force),
        throwOnDbError: true
      });
      await bustDomainCaches(numericWid);
      return jsonResponse({ success: true, age_info: ageData });
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });

  // 5. POST /api/domains/enrich-ads
  app.post('/api/domains/enrich-ads', async (request) => {
    const { sql, workspaceId, searchParams } = request.paeApi;
    const numericWid = Number(workspaceId) || 1;
    try {
      const body = await request.json().catch(() => ({}));
      if (Array.isArray(body.domains) && body.domains.length > 0) {
        const batchLimit = Math.max(1, Math.min(safeInt(body.limit, 20), 50));
        const batchRes = await enrichMissingAdNetworksBatch(sql, body.domains, batchLimit, {
          forceRefresh: Boolean(body.force),
          throwOnDbError: true
        });
        await bustDomainCaches(numericWid);
        return jsonResponse({ success: true, ...batchRes });
      }
      const singleDomain = body.domain || searchParams.get('domain');
      if (!singleDomain || typeof singleDomain !== 'string') return jsonResponse({ error: 'domain or domains[] is required' }, 400);
      if (isOrganicVaultName(singleDomain)) return jsonResponse({ success: false, error: 'Invalid domain format' }, 400);
      const clean = normalizeExternalDomain(singleDomain);
      if (!clean) return jsonResponse({ success: false, error: 'Invalid domain format' }, 400);
      const adData = await fetchAndCacheDomainAdNetwork(sql, clean, {
        forceRefresh: Boolean(body.force),
        throwOnDbError: true
      });
      await bustDomainCaches(numericWid);
      return jsonResponse({ success: true, ad_info: adData });
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });

  // 6. GET /api/domains/ads-status (workspace-scoped)
  app.get('/api/domains/ads-status', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const numericWid = Number(workspaceId) || 1;
    try {
      const stats = await getDatabaseMonetizationStats(sql, { workspaceId: numericWid });
      if (stats?.error) return jsonResponse({ success: false, error: redactSecrets(stats.error) }, 500, 0);
      return jsonResponse({ success: true, workspace_id: numericWid, stats }, 200, 5);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });

  // 7. GET /api/domains/enrich-status (workspace-scoped)
  app.get('/api/domains/enrich-status', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const numericWid = Number(workspaceId) || 1;
    try {
      const stats = await getDatabaseEnrichmentStats(sql, { workspaceId: numericWid });
      if (stats?.error) return jsonResponse({ success: false, error: redactSecrets(stats.error) }, 500, 0);
      return jsonResponse({ success: true, workspace_id: numericWid, stats }, 200, 5);
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });

  // 8. POST /api/domains/enrich-all (workspace-scoped)
  app.post('/api/domains/enrich-all', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const numericWid = Number(workspaceId) || 1;
    try {
      const body = await request.json().catch(() => ({}));
      const batchSize = Math.max(1, Math.min(safeInt(body.batch_size, 20), 50));
      const concurrency = Math.max(1, Math.min(safeInt(body.concurrency, 3), 5));
      const forceRefresh = Boolean(body.force);
      const excludeDomains = Array.isArray(body.exclude_domains) ? body.exclude_domains.slice(0, 5000) : [];
      const result = await enrichNextUncheckedBatch(sql, {
        workspaceId: numericWid,
        batchSize,
        concurrency,
        forceRefresh,
        excludeDomains
      });
      await bustDomainCaches(numericWid);
      return jsonResponse({ success: true, workspace_id: numericWid, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });

  // 9. POST /api/domains/enrich-ads-all (workspace-scoped)
  app.post('/api/domains/enrich-ads-all', async (request) => {
    const { sql, workspaceId } = request.paeApi;
    const numericWid = Number(workspaceId) || 1;
    try {
      const body = await request.json().catch(() => ({}));
      const batchSize = Math.max(1, Math.min(safeInt(body.batch_size, 15), 50));
      const concurrency = Math.max(1, Math.min(safeInt(body.concurrency, 2), 4));
      const forceRefresh = Boolean(body.force);
      const excludeDomains = Array.isArray(body.exclude_domains) ? body.exclude_domains.slice(0, 5000) : [];
      const result = await enrichNextUncheckedAdsBatch(sql, {
        workspaceId: numericWid,
        batchSize,
        concurrency,
        forceRefresh,
        excludeDomains
      });
      await bustDomainCaches(numericWid);
      return jsonResponse({ success: true, workspace_id: numericWid, ...result });
    } catch (err) {
      return jsonResponse({ success: false, error: redactSecrets(err.message) }, getErrorStatus(err, 500));
    }
  });
}
