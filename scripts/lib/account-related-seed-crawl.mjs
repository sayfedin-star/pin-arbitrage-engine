/**
 * scripts/lib/account-related-seed-crawl.mjs
 *
 * Dual-engine Zone-A / Guest Related-Pin seed crawler (`crawlSeedPin`)
 * extracted from `scripts/account-related-crawler.mjs`.
 */

import { randomJitterMs, sleep } from '../../src/core/pinterest/index.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { fetchRelatedModulesWithZoneA } from '../../src/modules/newborn/cookie-router.mjs';
import { getWorkspaceSettingsBundle, normalizeRelatedPinEngineMode } from '../../src/modules/workspaces/context.mjs';
import {
  RELATED_ENGINE_KEYS, buildRelatedPinFeedUrl, buildRelatedModulesUrl,
  resolveRelatedEngineSequence, computeDualEnginePageBudgets,
  extractRelatedPinFeedItems, extractRelatedResourceBookmark
} from '../../src/modules/related-pins/engine-requests.mjs';
import { upsertCandidateGraphEdges } from '../../src/modules/related-pins/graph-writer.mjs';
import { enrichCandidatesWithPinMetrics } from './cluster-intel-enrichment.mjs';
import { redactCreator } from '../../src/lib/ci-redaction.mjs';
import {
  parseAccountCrawlerRuntimeConfig,
  extractRelatedPinEdges
} from './account-related-helpers.mjs';

export async function crawlSeedPin(competitorId, seedPinId, targetUsername, options = {}) {
  const dbSql = options.sql;
  const dispatcher = options.dispatcher || null;
  const signal = options.signal || null;
  const defaultMaxPages = parseAccountCrawlerRuntimeConfig(options.env || process.env).maxPages;
  const pageCap = options.maxPages !== undefined
    ? Math.min(Math.max(1, Number(options.maxPages) || 1), 10)
    : defaultMaxPages;
  const workspaceId = (Number.isSafeInteger(Number(options.workspaceId)) && Number(options.workspaceId) > 0)
    ? Number(options.workspaceId)
    : null;
  if (workspaceId === null) {
    throw new RangeError(`crawlSeedPin requires a valid positive integer workspaceId for seed ${seedPinId}; refusing to default to workspace 1.`);
  }
  const authStateRef = options.authStateRef || { authDegraded: false };
  let resolvedCookie = '';
  let resolvedCookieSource = typeof options.cookieSource === 'string' ? options.cookieSource.trim() : '';
  let wsEngineFromBundle = null;
  if (typeof options.rawCookie === 'string') {
    resolvedCookie = authStateRef.authDegraded ? '' : options.rawCookie;
  } else {
    const bundle = await getWorkspaceSettingsBundle(dbSql, workspaceId, { includeCookieEnc: true, env: options.env || process.env });
    wsEngineFromBundle = bundle?.wsSettings?.pin_graph_rules?.engine_mode || null;
    if (authStateRef.authDegraded) {
      resolvedCookie = '';
      resolvedCookieSource = 'guest_fallback';
    } else {
      resolvedCookie = bundle?.resolvedCookie?.rawCookie || '';
      if (!resolvedCookieSource && bundle?.resolvedCookie?.source) {
        resolvedCookieSource = String(bundle.resolvedCookie.source).trim();
      }
    }
  }

  const engineMode = normalizeRelatedPinEngineMode(
    options.engineMode ?? wsEngineFromBundle ?? options.env?.RELATED_ENGINE_MODE,
    'seo_pure'
  );
  const hasAuthCookie = Boolean(resolvedCookie && String(resolvedCookie).trim() && !authStateRef.authDegraded);
  const engineSequence = hasAuthCookie
    ? resolveRelatedEngineSequence(engineMode)
    : [RELATED_ENGINE_KEYS.PERSONALIZED];
  const enginePageBudgets = hasAuthCookie
    ? computeDualEnginePageBudgets(engineMode, pageCap)
    : { [RELATED_ENGINE_KEYS.PERSONALIZED]: Math.max(1, Number(pageCap) || 1) };

  console.log(`\n[*] ---> Scraping Related Nodes (${engineMode}${!hasAuthCookie && engineMode !== 'personalized' ? ' -> guest fallback' : ''}) for Seed Pin: ${seedPinId} (${redactCreator(targetUsername, { id: competitorId, env: options.env })})...`);
  let totalDiscoveredForSeed = 0;
  const seenCandidateIds = new Set([String(seedPinId)]);
  let pagesExecutedAcrossEngines = 0;
  let forceGuestFallback = !hasAuthCookie;

  for (let idx = 0; idx < engineSequence.length; idx++) {
    const engineKey = engineSequence[idx];
    if (signal?.aborted) break;
    const isSeoPure = engineKey === RELATED_ENGINE_KEYS.SEO_PURE;
    const engineMaxPages = Math.max(1, Number(enginePageBudgets[engineKey]) || 1);
    let bookmark = null;
    let seoAuthFailed = false;

    for (let page = 1; page <= engineMaxPages; page++) {
      if (signal?.aborted) {
        console.log(`    [!] Shutdown signal received before page ${page} for seed ${seedPinId}. Stopping cleanly.`);
        break;
      }
      if (pagesExecutedAcrossEngines > 0) {
        const delay = options.skipDelay ? 0 : randomJitterMs(200, 400);
        if (delay > 0) await sleep(delay);
        if (signal?.aborted) break;
      }

      const url = isSeoPure
        ? buildRelatedPinFeedUrl(seedPinId, { bookmark, pageSize: 25 })
        : buildRelatedModulesUrl(seedPinId, { bookmark, pageSize: 24 });

      let zoneRes;
      try {
        const useAuthForReq = !forceGuestFallback && !authStateRef.authDegraded && (isSeoPure || hasAuthCookie);
        zoneRes = await fetchRelatedModulesWithZoneA(url, {
          pinId: String(seedPinId),
          sql: dbSql,
          env: options.env || process.env,
          workspaceId,
          rawCookie: useAuthForReq ? resolvedCookie : '',
          cookieSource: useAuthForReq ? resolvedCookieSource : 'guest_only_mode',
          allowGuestFallback: !isSeoPure,
          fetchImpl: options.fetchImpl,
          dispatcher: dispatcher
            ? (typeof dispatcher.getDispatcherForOrigin === 'function' ? dispatcher.getDispatcherForOrigin(url) : dispatcher)
            : undefined,
          signal,
          timeoutMs: 8000
        });
      } catch (err) {
        console.warn(`    [-] Network timeout / abort on ${engineKey} page ${page} for seed ${seedPinId}:`, redactSecrets(err?.message || String(err)));
        break;
      }
      pagesExecutedAcrossEngines++;

      if (!zoneRes.ok || !zoneRes.data) {
        if (zoneRes.status === 401 || zoneRes.status === 412 || zoneRes.skippedAuthOnly) {
          forceGuestFallback = true;
          if (zoneRes.status === 401) authStateRef.authDegraded = true;
          if (isSeoPure) seoAuthFailed = true;
        }
        console.warn(`    [-] ${engineKey} HTTP ${zoneRes.status} on page ${page} for seed ${seedPinId}. Skipping further pages.`);
        break;
      }

      const json = zoneRes.data;
      const items = isSeoPure
        ? extractRelatedPinFeedItems(json, seedPinId)
        : (json?.resource_response?.data || json?.data || []);
      const nextBookmark = extractRelatedResourceBookmark(json);

      if (!Array.isArray(items) || items.length === 0) {
        console.log(`    [*] End of ${engineKey} feed at page ${page}.`);
        break;
      }

      const rawEdges = extractRelatedPinEdges(items, seedPinId, {
        provenanceEngine: isSeoPure ? 'P2P_SEO_PURE' : 'P2P_TWO_TOWER'
      }).filter((edge) => {
        if (seenCandidateIds.has(edge.candidate_pin_id)) return false;
        seenCandidateIds.add(edge.candidate_pin_id);
        return true;
      });

      if (rawEdges.length > 0) {
        const { upsertedCount } = await upsertCandidateGraphEdges(dbSql, rawEdges, {
          mode: 'quick',
          chunkSize: 100,
          defaultSeedPinId: String(seedPinId)
        });

        totalDiscoveredForSeed += upsertedCount;
        console.log(`    [+] ${engineKey} Page ${page}: Upserted ${upsertedCount} related nodes into candidate_graph_nodes.`);
      }

      if (!nextBookmark || nextBookmark === bookmark) break;
      bookmark = nextBookmark;
    }

    if (
      isSeoPure &&
      seoAuthFailed &&
      totalDiscoveredForSeed === 0 &&
      !engineSequence.includes(RELATED_ENGINE_KEYS.PERSONALIZED)
    ) {
      engineSequence.push(RELATED_ENGINE_KEYS.PERSONALIZED);
      enginePageBudgets[RELATED_ENGINE_KEYS.PERSONALIZED] = Math.max(1, Number(pageCap) || 1);
    }
  }

  if (totalDiscoveredForSeed > 0) {
    const shouldEnrich = options.enrichMetrics === true || (options.enrichMetrics !== false && typeof options.fetchImpl !== 'function');
    if (shouldEnrich && !signal?.aborted) {
      await enrichCandidatesWithPinMetrics(String(seedPinId), null, null, {
        sql: dbSql,
        signal,
        dispatcher: dispatcher || undefined,
        maxFallbackCalls: 0,
        ...(typeof options.fetchPinsBatchFromPidgets === 'function'
          ? { fetchPinsBatchFromPidgets: options.fetchPinsBatchFromPidgets }
          : {})
      });
    }
    if (options.deferTimestampUpdate !== true) {
      await dbSql`
        UPDATE competitor_seed_pins
        SET last_crawled_at = NOW()
        WHERE workspace_id = ${workspaceId}
          AND competitor_id = ${competitorId}
          AND pin_id = ${String(seedPinId)};
      `;
      await dbSql`
        UPDATE workspace_watchlist
        SET last_swept_at = NOW(), updated_at = NOW()
        WHERE workspace_id = ${workspaceId}
          AND entity_type = 'pin'
          AND entity_key = ${String(seedPinId)};
      `;
    }
  }

  return totalDiscoveredForSeed;
}
