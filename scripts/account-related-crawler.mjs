#!/usr/bin/env node

/**
 * Account-Scoped Related Pins & Intersections Crawler
 * Zone-A Authenticated Session Architecture (`_auth=1` via `fetchRelatedModulesWithZoneA`,
 * with automatic zero-cookie guest fallback when no Zone-A session cookie is configured).
 * Extracts Pinterest RelatedModulesResource graph nodes for specific competitor seeds.
 * Captures Pixie Telemetry, calculates Account Retention Rate, and stores into Unified PostgreSQL.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomJitterMs, sleep, setDefaultDispatcher } from '../src/core/pinterest/index.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { fetchRelatedModulesWithZoneA } from '../src/modules/newborn/cookie-router.mjs';
import { getWorkspaceSettingsBundle, normalizeRelatedPinEngineMode } from '../src/modules/workspaces/context.mjs';
import {
  RELATED_ENGINE_KEYS, buildRelatedPinFeedUrl, buildRelatedModulesUrl,
  resolveRelatedEngineSequence, computeDualEnginePageBudgets,
  extractRelatedPinFeedItems, extractRelatedResourceBookmark
} from '../src/modules/related-pins/engine-requests.mjs';
import { upsertCandidateGraphEdges } from '../src/modules/related-pins/graph-writer.mjs';
import { enrichCandidatesWithPinMetrics } from './lib/cluster-intel-enrichment.mjs';
import { runFleetLifecycle } from './lib/fleet-runner.mjs';
import { redactCreator } from '../src/lib/ci-redaction.mjs';
import {
  parseAccountCrawlerRuntimeConfig, extractRelatedPinEdges,
  resolveOrAutoRegisterCompetitor, resolveAndEnsureSeedPins, logAccountRetentionSummary
} from './lib/account-related-helpers.mjs';

let sql = null;
let undiciAgent = null;
let activeSignal = null;

async function crawlSeedPin(competitorId, seedPinId, targetUsername, options = {}) {
  const dbSql = options.sql || sql;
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
          dispatcher: undiciAgent
            ? (typeof undiciAgent.getDispatcherForOrigin === 'function' ? undiciAgent.getDispatcherForOrigin(url) : undiciAgent)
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
        dispatcher: undiciAgent || undefined,
        maxFallbackCalls: 0,
        ...(typeof options.fetchPinsBatchFromPidgets === 'function'
          ? { fetchPinsBatchFromPidgets: options.fetchPinsBatchFromPidgets }
          : {})
      });
    }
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

  return totalDiscoveredForSeed;
}

async function processSingleAccount(
  cleanAccount,
  {
    targetPinIdsArg = '',
    maxPages = 2,
    workspaceId = null,
    hoistedRawCookie = '',
    hoistedCookieSource = '',
    hoistedAuthState = null,
    engineMode = 'seo_pure',
    signal = null,
    env = process.env,
    fetchImpl = undefined,
    skipDelay = false
  } = {}
) {
  const wid = (Number.isSafeInteger(Number(workspaceId)) && Number(workspaceId) > 0)
    ? Number(workspaceId)
    : null;
  if (wid === null) {
    throw new RangeError(`processSingleAccount requires a valid positive integer workspaceId for account ${cleanAccount}; refusing to default to workspace 1.`);
  }

  const { competitorId, username } = await resolveOrAutoRegisterCompetitor(sql, cleanAccount);
  const seedIds = await resolveAndEnsureSeedPins(sql, {
    workspaceId: wid,
    competitorId,
    username,
    targetPinIdsArg
  });
  if (seedIds.length === 0) return;

  for (let i = 0; i < seedIds.length; i++) {
    if (signal?.aborted) {
      console.log('[!] Graceful shutdown initiated. Skipping remaining seeds.');
      break;
    }
    const sid = seedIds[i];
    console.log('\n=============================================================');
    console.log(`[Seed ${i + 1}/${seedIds.length}] Processing Seed Pin: ${sid}`);
    console.log('=============================================================');
    try {
      await crawlSeedPin(competitorId, sid, username, {
        rawCookie: hoistedRawCookie,
        cookieSource: hoistedCookieSource,
        authStateRef: hoistedAuthState,
        engineMode,
        maxPages,
        workspaceId: wid,
        env,
        fetchImpl,
        skipDelay,
        signal
      });
    } catch (err) {
      console.error(`[-] Error crawling seed ${sid}:`, redactSecrets(err?.message || String(err)));
    }
  }

  await logAccountRetentionSummary(sql, { workspaceId: wid, competitorId });
}

async function main(envOverride = process.env, argvOverride = process.argv, options = {}) {
  console.log('================================================================');
  console.log('🚀 Account-Scoped Related Pins & Intersections Crawler Engine');
  console.log('================================================================');

  const signal = activeSignal;
  const { targetPinIdsArg, maxPages, cleanAccount, workspaceId } = parseAccountCrawlerRuntimeConfig(envOverride, argvOverride);

  if (!cleanAccount) {
    console.error('[-] FATAL: TARGET_ACCOUNT is required (e.g. TARGET_ACCOUNT=creator_handle or TARGET_ACCOUNT=all)');
    process.exitCode = 1;
    return;
  }

  const cookieCacheByWs = new Map();
  const getHoistedCookieForWs = async (targetWid) => {
    if (cookieCacheByWs.has(targetWid)) return cookieCacheByWs.get(targetWid);
    const bundle = await getWorkspaceSettingsBundle(sql, targetWid, { includeCookieEnc: true, env: envOverride });
    const engineMode = normalizeRelatedPinEngineMode(
      envOverride?.RELATED_ENGINE_MODE || bundle?.wsSettings?.pin_graph_rules?.engine_mode,
      'seo_pure'
    );
    const entry = {
      rawCookie: bundle?.resolvedCookie?.rawCookie || '',
      source: String(bundle?.resolvedCookie?.source || '').trim(),
      engineMode,
      authState: { authDegraded: false }
    };
    cookieCacheByWs.set(targetWid, entry);
    return entry;
  };

  if (cleanAccount === 'all') {
    const accounts = workspaceId !== null
      ? await sql`
          SELECT DISTINCT cp.username
          FROM competitor_profiles cp
          INNER JOIN competitor_seed_pins csp
            ON csp.competitor_id = cp.id
           AND csp.workspace_id = ${workspaceId}
          WHERE COALESCE(cp.activity_status, 'active') NOT IN ('paused', 'archived')
          ORDER BY cp.username ASC;
        `
      : await sql`
          SELECT DISTINCT csp.workspace_id::int AS workspace_id, cp.username
          FROM competitor_profiles cp
          INNER JOIN competitor_seed_pins csp
            ON csp.competitor_id = cp.id
          WHERE COALESCE(cp.activity_status, 'active') NOT IN ('paused', 'archived')
          ORDER BY csp.workspace_id ASC, cp.username ASC;
        `;
    console.log(`[+] @all mode (workspace=${workspaceId ?? 'all'}): discovered ${accounts.length} active creator/workspace task(s) with registered seeds.`);
    for (const acc of accounts) {
      if (signal?.aborted) break;
      const acctHandle = String(acc.username || '').replace(/^@+/, '').trim().toLowerCase();
      if (!acctHandle) continue;
      const rowWid = (Number.isSafeInteger(Number(acc.workspace_id)) && Number(acc.workspace_id) > 0)
        ? Number(acc.workspace_id)
        : workspaceId;
      if (rowWid === null) continue;
      const hoisted = await getHoistedCookieForWs(rowWid);
      await processSingleAccount(acctHandle, {
        targetPinIdsArg: '',
        maxPages,
        workspaceId: rowWid,
        hoistedRawCookie: hoisted.rawCookie,
        hoistedCookieSource: hoisted.source,
        hoistedAuthState: hoisted.authState,
        engineMode: hoisted.engineMode,
        signal,
        env: envOverride,
        fetchImpl: options.fetchImpl,
        skipDelay: options.skipDelay
      });
    }
    return;
  }

  let targetWorkspaceIds = workspaceId !== null ? [workspaceId] : [];
  if (targetWorkspaceIds.length === 0) {
    const wsRows = await sql`
      SELECT DISTINCT csp.workspace_id::int AS workspace_id
      FROM competitor_seed_pins csp
      INNER JOIN competitor_profiles cp ON cp.id = csp.competitor_id
      WHERE LOWER(cp.username) = ${cleanAccount}
      ORDER BY csp.workspace_id ASC;
    `;
    targetWorkspaceIds = (Array.isArray(wsRows) ? wsRows : [])
      .map((r) => Number(r?.workspace_id))
      .filter((n) => Number.isSafeInteger(n) && n > 0);
    if (targetWorkspaceIds.length === 0) {
      console.warn(`[!] No registered workspace seed ownership found for ${redactCreator(cleanAccount, { env: envOverride })} and no WORKSPACE_ID specified; refusing to default to workspace 1.`);
      return;
    }
  }

  for (const wid of targetWorkspaceIds) {
    if (signal?.aborted) break;
    const hoisted = await getHoistedCookieForWs(wid);
    await processSingleAccount(cleanAccount, {
      targetPinIdsArg,
      maxPages,
      workspaceId: wid,
      hoistedRawCookie: hoisted.rawCookie,
      hoistedCookieSource: hoisted.source,
      hoistedAuthState: hoisted.authState,
      engineMode: hoisted.engineMode,
      signal,
      env: envOverride,
      fetchImpl: options.fetchImpl,
      skipDelay: options.skipDelay
    });
  }
}

export async function runAccountRelatedCrawler(
  sqlClient,
  { env = process.env, argv = process.argv, signal = null, fetchImpl = undefined, skipDelay = true } = {}
) {
  const prevSql = sql;
  const prevSignal = activeSignal;
  sql = sqlClient;
  activeSignal = signal;
  try {
    return await main(env, argv, { fetchImpl, skipDelay });
  } finally {
    sql = prevSql;
    activeSignal = prevSignal;
  }
}

const isDirectRun = Boolean(
  process.argv[1] && (
    fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) ||
    process.argv[1].endsWith('account-related-crawler.mjs')
  )
);

if (isDirectRun) {
  runFleetLifecycle(
    'account-related-crawler',
    async ({ sql: lifecycleSql, dispatcher, signal }) => {
      sql = lifecycleSql;
      undiciAgent = dispatcher;
      activeSignal = signal;
      try {
        await main();
      } finally {
        activeSignal = null;
      }
    },
    { setDefaultDispatcher }
  ).then(() => {
    if (process.exitCode) {
      process.exit(process.exitCode);
    }
  }).catch((err) => {
    console.error('[-] Fatal error in crawler:', redactSecrets(err?.message || String(err)));
    process.exit(1);
  });
}
