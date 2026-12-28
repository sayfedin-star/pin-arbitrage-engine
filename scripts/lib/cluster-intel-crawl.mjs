/**
 * scripts/lib/cluster-intel-crawl.mjs
 *
 * Paginated `RelatedModulesResource/get` & `RelatedPinFeedResource/get` seed crawler
 * and canonical `keyword_expansions` (`source_type = 'pin_graph_capsule'`) persistence.
 */

import { parseStrictPositiveInt as parsePositiveWorkspaceId } from '../../src/lib/validators.mjs';
import { DEFAULT_GUARD_TTL_MS } from '../../src/lib/cookie-runtime-policy.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { formatPinterestAuthCookie } from '../../src/core/pinterest/index.mjs';
import {
  buildBaseXhrHeaders,
  stripAllCookiesFromHeaders
} from '../../src/core/pinterest/client-transport.mjs';
import { WORKSPACE_OPERATIONAL_DEFAULTS, getWorkspaceSettingsBundle } from '../../src/modules/workspaces/context.mjs';
import { loadWorkspaceCookiePool } from '../../src/modules/workspaces/cookie-pool.mjs';
import { createCookiePoolSession } from '../../src/modules/workspaces/cookie-pool-session.mjs';
import { upsertCandidateGraphEdges } from '../../src/modules/related-pins/graph-writer.mjs';
import { upsertKeywordExpansionsBatch } from '../../src/modules/keywords/expansion-engine.mjs';
import { createZoneASeedAuthState } from './cluster-intel-http.mjs';
import {
  resolveSeedEngineMode,
  crawlSeedRelatedPages
} from './cluster-intel-pages.mjs';
import { enrichCandidatesWithPinMetrics } from './cluster-intel-enrichment.mjs';
import { resolveSeedCrawlMaxPages } from './cluster-intel-campaign.mjs';
import { redactFolder } from '../../src/lib/ci-redaction.mjs';
import {
  applyEnrichedRowsToCandidates,
  pruneArchivedCandidatesInPlace,
  reloadPostEnrichmentCandidates
} from './cluster-intel-candidate-merge.mjs';

async function persistPinGraphCapsulesToExpansions(sql, sqlWithRetry, { seed, pinId, seedWorkspaceId, capsules }) {
  if (!Array.isArray(capsules) || capsules.length === 0) return 0;

  const validSeedWid = parsePositiveWorkspaceId(seedWorkspaceId);
  const cleanSeedTerm = String(seed?.label || seed?.title || '')
    .replace(/^Campaign:\s*/i, '')
    .trim() || `pin:${pinId}`;

  // Ensure seed pin exists in universal_master_pins for FK safety on keyword_expansions.seed_pin_id
  if (/^\d{10,30}$/.test(pinId)) {
    await sqlWithRetry(() => sql`
      INSERT INTO universal_master_pins (pin_id, first_discovered_pillar, first_discovered_at, last_scraped_at)
      VALUES (${pinId}, 'related', NOW(), NULL)
      ON CONFLICT (pin_id) DO NOTHING;
    `);
  }

  const targetScopes = [];
  const seenScope = new Set();
  const links = Array.isArray(seed?.campaign_links) ? seed.campaign_links : [];
  for (const link of links) {
    const wid = parsePositiveWorkspaceId(link?.workspace_id) ?? validSeedWid;
    if (wid === null) continue;
    const fid = Number.isInteger(Number(link?.folder_id)) && Number(link.folder_id) > 0 ? Number(link.folder_id) : null;
    const key = `${wid}:${fid ?? 'null'}`;
    if (!seenScope.has(key)) {
      seenScope.add(key);
      targetScopes.push({ workspaceId: wid, folderId: fid });
    }
  }
  if (targetScopes.length === 0 && validSeedWid !== null) {
    const fallbackFid = Number.isInteger(Number(seed?.folder_id)) && Number(seed.folder_id) > 0 ? Number(seed.folder_id) : null;
    targetScopes.push({ workspaceId: validSeedWid, folderId: fallbackFid });
  }
  if (targetScopes.length === 0) return 0;

  const expansionItems = capsules
    .sort((a, b) => String(a.normalized_query).localeCompare(String(b.normalized_query)))
    .map((cap, idx) => ({
      seed_term: cleanSeedTerm,
      expanded_term: String(cap.normalized_query || cap.query_term || '').trim().toLowerCase(),
      display_label: String(cap.query_term || cap.normalized_query || '').trim(),
      source_type: 'pin_graph_capsule',
      seed_pin_id: pinId,
      idea_url: cap.search_url || null,
      image_url: cap.image_url || null,
      expansion_score: Math.max(1, capsules.length - idx),
      metadata: {
        node_id: cap.node_id || null,
        search_url: cap.search_url || null
      }
    }));

  let totalUpserted = 0;
  for (const scope of targetScopes) {
    const res = await sqlWithRetry(() => upsertKeywordExpansionsBatch(sql, expansionItems, {
      workspaceId: scope.workspaceId,
      folderId: scope.folderId,
      seedPinId: pinId,
      seedTerm: cleanSeedTerm,
      sourceType: 'pin_graph_capsule',
      hopDepth: 1,
      country: 'US'
    }));
    totalUpserted += Number(res?.upserted_count || 0);
  }
  return totalUpserted;
}

function buildRelatedSeedHeaders({ pinId = '', rawCookie = '' } = {}) {
  const cleanPinId = String(pinId || '').trim();
  const sourceUrl = cleanPinId ? `/pin/${cleanPinId}/` : '/';
  const guestHeaders = stripAllCookiesFromHeaders(buildBaseXhrHeaders({
    sourceUrl,
    handler: 'www/pin/[id].js',
    referer: `https://www.pinterest.com${sourceUrl}`,
    extraHeaders: { Origin: 'https://www.pinterest.com', 'Screen-Dpr': '1' }
  }));
  const authCookie = formatPinterestAuthCookie(rawCookie);
  return {
    headers: authCookie ? { ...guestHeaders, Cookie: authCookie } : { ...guestHeaders },
    guestHeaders,
    usedAuthCookie: Boolean(authCookie)
  };
}

function resolveEffectiveShardIndex(explicitIndex, env = process.env) {
  for (const raw of [explicitIndex, env?.WORKER_INDEX, env?.SHARD_INDEX]) {
    if (raw === null || raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0) return n;
  }
  const shardNum = Number(env?.SHARD_NUMBER);
  if (Number.isInteger(shardNum) && shardNum >= 1) return shardNum - 1;
  return 0;
}

function resolveEffectiveShardTotal(explicitTotal, env = process.env) {
  for (const raw of [explicitTotal, env?.SHARD_TOTAL, env?.WORKER_TOTAL]) {
    if (raw === null || raw === undefined || raw === '') continue;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1) return n;
  }
  return 1;
}

/**
 * Crawl seed pin candidates graph across up to configured paginated bookmarks
 * using shard-distributed multi-cookie pool failover (`createShardCookiePoolSession`).
 */
export async function crawlSeed(sql, seed, {
  signal = null,
  dispatcher = null,
  sqlWithRetry,
  authState = null,
  poolSessionByWorkspace = null,
  shardIndex = null,
  shardTotal = null,
  fleetPacing = undefined,
  fetchImpl = undefined,
  sleepImpl = null,
  allowSleepWhenAllCooling = true,
  skipDelay = false,
  skipEnrich = false,
  leaseMode = 'fleet',
  leaseOptions = null,
  env = process.env
} = {}) {
  const runWithRetry = typeof sqlWithRetry === 'function' ? sqlWithRetry : (fn) => fn();
  const pinId = String(seed.pin_id || '').trim();
  if (!/^\d{10,30}$/.test(pinId)) {
    throw new RangeError(`crawlSeed requires a numeric 10..30-digit pin_id (got ${JSON.stringify(pinId)}).`);
  }
  console.log('\n======================================================');
  console.log(`[*] Harvesting cluster for Seed Pin: ${pinId} (${redactFolder(seed.label || 'No label', { id: seed.folder_id, env })})`);
  console.log('======================================================');

  const firstLinkWid = Array.isArray(seed?.campaign_links)
    ? seed.campaign_links.map((l) => parsePositiveWorkspaceId(l?.workspace_id)).find((id) => id !== null) ?? null
    : null;
  const seedWorkspaceId = parsePositiveWorkspaceId(seed?.workspace_id) ?? firstLinkWid;
  if (seedWorkspaceId === null) {
    throw new RangeError(`crawlSeed requires a valid positive integer workspace_id for seed ${pinId}; refusing to default to workspace 1.`);
  }
  const wsBundle = await getWorkspaceSettingsBundle(sql, seedWorkspaceId, { includeCookieEnc: false, env });
  const workspacePinGraphRules = wsBundle?.wsSettings?.pin_graph_rules || null;
  const maxPages = resolveSeedCrawlMaxPages(seed, env?.MAX_PAGES, workspacePinGraphRules);
  const engineMode = await resolveSeedEngineMode(sql, seed, seedWorkspaceId, env, workspacePinGraphRules);
  const effectiveShardIndex = resolveEffectiveShardIndex(shardIndex, env);
  const effectiveShardTotal = resolveEffectiveShardTotal(shardTotal, env);
  const resolvedFleetPacing = fleetPacing !== undefined
    ? (fleetPacing && typeof fleetPacing === 'object' && fleetPacing.activeShards === undefined && effectiveShardTotal > 1
        ? { ...fleetPacing, activeShards: effectiveShardTotal }
        : fleetPacing)
    : { enabled: true, activeShards: effectiveShardTotal, safeRpsPerCookie: 2.0 };

  // Option A 2-Mode SSOT:
  // - `'seo_pure'` (Default): strictly ZERO_COOKIE (`RelatedPinFeedResource`) — never loads cookies or consumes Zone-A quota.
  // - `'personalized'`: AUTH_SESSION (`RelatedModulesResource`, `authLane: 'related_pins'`) with auto-degrade to `'seo_pure'`.
  let poolSession = (poolSessionByWorkspace instanceof Map) ? (poolSessionByWorkspace.get(seedWorkspaceId) || null) : null;
  let ownsLocalPoolSession = false;
  if (!poolSession && engineMode === 'personalized') {
    const pool = await loadWorkspaceCookiePool(sql, seedWorkspaceId, { env, enabledOnly: true });
    poolSession = createCookiePoolSession(sql, seedWorkspaceId, {
      cookies: pool.cookies,
      authLane: 'related_pins',
      shardIndex: effectiveShardIndex,
      guardTtlMs: DEFAULT_GUARD_TTL_MS,
      ...(resolvedFleetPacing ? { fleetPacing: resolvedFleetPacing } : {}),
      ...(typeof sleepImpl === 'function' ? { sleepImpl } : {})
    });
    if (poolSessionByWorkspace instanceof Map) {
      poolSessionByWorkspace.set(seedWorkspaceId, poolSession);
    } else {
      ownsLocalPoolSession = true;
    }
  }

  let crawlPagesResult = null;
  let finalSeedAuthState = null;
  let guestHeaders = buildRelatedSeedHeaders({ pinId, rawCookie: '' }).guestHeaders;

  const runPagesWithCookie = async ({ rawCookie = '', cookieId = null, cookieSource = '', slotAuthHooks = null, slotRef = null, deferGuestFallback = false }) => {
    const slotAuthState = slotAuthHooks
      ? slotRef
      : (authState || createZoneASeedAuthState({ sql, workspaceId: seedWorkspaceId, cookieId, cookieSource }));
    const isDegradedNow = Boolean(slotAuthHooks ? slotAuthHooks.getState?.()?.degraded : slotAuthState?.degraded);
    const headerBundle = buildRelatedSeedHeaders({ pinId, rawCookie: (engineMode === 'personalized' && !isDegradedNow) ? rawCookie : '' });
    guestHeaders = headerBundle.guestHeaders;
    console.log(`[*] Related Pins Engine Routing (ws=${seedWorkspaceId}, shard=${effectiveShardIndex}, cookie=${cookieId ?? 'guest'}, mode=${engineMode}): ${headerBundle.usedAuthCookie ? 'Zone-A Authenticated (_auth=1)' : 'Zero-Cookie SEO Pure'}`);
    const res = await crawlSeedRelatedPages({
      sql, workspaceId: seedWorkspaceId, cookieId, cookieSource, leaseMode, leaseOptions, pinId, engineMode, maxPages,
      baseHeaders: headerBundle.headers, guestHeaders: headerBundle.guestHeaders, usedAuthCookie: headerBundle.usedAuthCookie,
      seedAuthState: slotAuthState, authHooks: slotAuthHooks, deferGuestFallback, signal, dispatcher, fetchImpl, skipDelay, env
    });
    return { res, slotState: slotAuthHooks ? slotAuthHooks.getState() : slotAuthState };
  };

  try {
    if (engineMode === 'personalized' && poolSession && poolSession.size > 0 && !authState?.degraded) {
      const failoverOut = await poolSession.runWithCookieFailover(async (sel) => {
        const { res, slotState } = await runPagesWithCookie({
          rawCookie: sel.cookie,
          cookieId: sel.cookieId,
          cookieSource: sel.cookieSource,
          slotAuthHooks: authState ? null : sel.authHooks,
          slotRef: authState || sel.slot,
          deferGuestFallback: true
        });
        const slotReady = sel.authHooks?.checkLocalSlotReady?.();
        const slotCooling = Boolean(slotReady?.cooling || Number(slotState?.cooldownUntilMs || 0) > Date.now());
        const slotBreakerBlocked = Boolean(res?.circuitBreakerOpen || sel.slot?.circuitBreaker?.isOpen?.());
        const slotUnavailable = Boolean(res?.authCookieUnavailable || slotReady?.blocked);
        const slotBlocked = Boolean(slotState?.degraded || slotCooling || slotBreakerBlocked || slotUnavailable);
        const personalizedAuthZero = Boolean((res?.personalizedAuthFailed || res?.authRequiredFailed) && res.totalPagesFetched === 0);
        const missedPersonalizedAuth = engineMode === 'personalized'
          && (slotBlocked || Boolean(res?.personalizedAuthFailed))
          && poolSession.size > 1
          && !(Array.isArray(res.enginesUsed) && res.enginesUsed.includes('related_modules'));
        const shouldFailover = !signal?.aborted && (personalizedAuthZero || (slotBlocked && (res.totalPagesFetched === 0 || missedPersonalizedAuth)));
        return {
          failover: shouldFailover,
          ...(slotBreakerBlocked ? { circuitBreakerOpen: true } : {}),
          ...(slotUnavailable ? { localAuthBlocked: true } : {}),
          res,
          slotState
        };
      }, { allowSleepWhenAllCooling, signal });

      if (failoverOut.ok && failoverOut.result?.res) {
        crawlPagesResult = failoverOut.result.res;
        finalSeedAuthState = failoverOut.result.slotState;
      } else if (failoverOut.lastResult?.res?.totalPagesFetched > 0) {
        crawlPagesResult = failoverOut.lastResult.res;
        finalSeedAuthState = failoverOut.lastResult.slotState;
      }
    }

    if (!crawlPagesResult && !signal?.aborted) {
      const guestRun = await runPagesWithCookie({ rawCookie: '', cookieId: null, cookieSource: '' });
      crawlPagesResult = guestRun.res;
      finalSeedAuthState = guestRun.slotState;
    }
  } finally {
    if (ownsLocalPoolSession && poolSession) {
      await poolSession.flushTelemetry().catch((err) => {
        if (isFatalPgSqlError(err)) throw err;
      });
    }
  }

  const seedAuthState = finalSeedAuthState;
  const { candidatesMap, guidedSearchCapsulesMap, totalPagesFetched = 0 } = crawlPagesResult || {
    candidatesMap: new Map(),
    guidedSearchCapsulesMap: new Map(),
    totalPagesFetched: 0
  };

  const allCandidates = Array.from(candidatesMap.values());
  const totalCandidates = allCandidates.length;
  const aborted = Boolean(signal?.aborted);
  const authFailed = Boolean(seedAuthState?.degraded && totalPagesFetched === 0);
  const failed = !aborted && !authFailed && totalPagesFetched === 0;
  const cleanZeroCompletion = totalCandidates === 0 && !aborted && !authFailed && !failed && totalPagesFetched > 0;

  if (totalCandidates === 0) {
    if (cleanZeroCompletion) {
      await runWithRetry(() => sql`
        UPDATE cluster_seeds
        SET last_crawled_at = NOW()
        WHERE pin_id = ${pinId};
      `);
      console.log(`[+] Seed ${pinId} completed cleanly with 0 candidates (${totalPagesFetched} page(s) fetched); stamped cluster_seeds.last_crawled_at.`);
    } else {
      console.warn(`[!] Warning: Zero candidates harvested for seed ${pinId} (aborted=${aborted}, authFailed=${authFailed}, failed=${failed}). Preserving existing database metrics and crawl state.`);
    }
    return {
      totalCandidates: 0,
      candidates: [],
      engineMode,
      workspacePinGraphRules,
      totalPagesFetched,
      aborted,
      authFailed,
      rateLimited: false,
      failed,
      cleanCompletion: cleanZeroCompletion
    };
  }

  if (allCandidates.length > 0) {
    await upsertCandidateGraphEdges(sql, allCandidates, {
      mode: 'deep',
      chunkSize: 50,
      defaultSeedPinId: pinId,
      queryWrapper: runWithRetry
    });

    if (!skipEnrich) {
      const enrichRes = await enrichCandidatesWithPinMetrics(pinId, guestHeaders, null, {
        sql,
        signal,
        dispatcher,
        emptyAnnotationRetryEnabled: WORKSPACE_OPERATIONAL_DEFAULTS.empty_annotation_retry_enabled,
        emptyAnnotationRetryDays: WORKSPACE_OPERATIONAL_DEFAULTS.empty_annotation_retry_days
      });
      applyEnrichedRowsToCandidates(allCandidates, enrichRes?.enrichedRows);
      if (Array.isArray(enrichRes?.archived404PinIds) && enrichRes.archived404PinIds.length > 0) {
        pruneArchivedCandidatesInPlace(allCandidates, new Set(enrichRes.archived404PinIds.map(String)));
      }
    }
  }

  // Reload live post-enrichment candidates strictly after dead-edge 404/410 pruning
  if (!skipEnrich) {
    await reloadPostEnrichmentCandidates(sql, { pinId, allCandidates });
  }

  const liveTotalCandidates = allCandidates.length;

  // Persist captured Guided Search Capsules into canonical `keyword_expansions` (`source_type = 'pin_graph_capsule'`)
  const allCapsules = Array.from(guidedSearchCapsulesMap.values());
  if (allCapsules.length > 0) {
    const upsertedCaps = await persistPinGraphCapsulesToExpansions(sql, runWithRetry, {
      seed,
      pinId,
      seedWorkspaceId,
      capsules: allCapsules
    });
    console.log(`[+] Persisted ${upsertedCaps} pin_graph_capsule expansion(s) into keyword_expansions for seed ${pinId}.`);
  }

  await runWithRetry(() => sql`
    UPDATE cluster_seeds
    SET last_crawled_at = NOW()
    WHERE pin_id = ${pinId};
  `);

  console.log(`[+] Seed ${pinId} cluster intelligence pipeline completed successfully (engine=${engineMode}).`);
  return {
    totalCandidates: liveTotalCandidates,
    candidates: allCandidates,
    engineMode,
    workspacePinGraphRules,
    totalPagesFetched,
    aborted,
    authFailed: false,
    rateLimited: false,
    failed: false,
    skippedEnrich: Boolean(skipEnrich),
    cleanCompletion: !aborted
  };
}
