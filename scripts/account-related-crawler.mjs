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
import { setDefaultDispatcher } from '../src/core/pinterest/index.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { getWorkspaceSettingsBundle, normalizeRelatedPinEngineMode } from '../src/modules/workspaces/context.mjs';
import { runFleetLifecycle } from './lib/fleet-runner.mjs';
import { redactCreator } from '../src/lib/ci-redaction.mjs';
import {
  parseAccountCrawlerRuntimeConfig,
  resolveOrAutoRegisterCompetitor, resolveAndEnsureSeedPins, logAccountRetentionSummary
} from './lib/account-related-helpers.mjs';
import { crawlSeedPin } from './lib/account-related-seed-crawl.mjs';

let sql = null;
let undiciAgent = null;
let activeSignal = null;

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
        sql,
        dispatcher: undiciAgent,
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
