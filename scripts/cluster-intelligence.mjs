#!/usr/bin/env node

/**
 * Pinterest Algorithmic Arbitrage Engine
 * Cluster Intelligence & Macro Graph Synthesis Pipeline
 *
 * - Shares `evaluatePinGraphCandidateRules`, `mergeCampaignPinGraphRules`, and
 *   14-day `planSeedDedupAndReuse` with `src/modules/related-pins/rule-evaluator.mjs`.
 * - Persists Guided Search Capsules into `public.keyword_expansions` (`source_type = 'pin_graph_capsule'`).
 */

import { fileURLToPath } from 'node:url';
import { createSqlClient } from '../src/db/client.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { evaluatePinGraphCandidateRules } from '../src/modules/related-pins/rule-evaluator.mjs';
import { runFleetLifecycle } from './lib/fleet-runner.mjs';
import {
  createSqlRetryContext,
  fetchWithRetry
} from './lib/cluster-intel-http.mjs';
import { parsePinCandidate } from './lib/cluster-intel-parser.mjs';
import { enrichCandidatesWithPinMetrics as enrichCandidatesCore } from './lib/cluster-intel-enrichment.mjs';
import {
  mergePinGraphCrawlDepth,
  fetchQueuedCampaignPinGraphSeeds,
  markCampaignPinGraphSeedStatus,
  recordCampaignRelatedPins
} from './lib/cluster-intel-campaign.mjs';
import {
  parseClusterJobMode,
  runClusterIntelligenceMain
} from './lib/cluster-intel-runner.mjs';

export function buildTargetPinSeeds(rawIds, {
  existingMap = new Map(),
  campaignLinksByPin = new Map(),
  workspaceFilterId = null,
  folderFilterId = null
} = {}) {
  const validWsId = Number.isSafeInteger(Number(workspaceFilterId)) && Number(workspaceFilterId) > 0
    ? Number(workspaceFilterId)
    : null;
  const validFolderId = Number.isSafeInteger(Number(folderFilterId)) && Number(folderFilterId) > 0
    ? Number(folderFilterId)
    : null;
  return (Array.isArray(rawIds) ? rawIds : []).map((id) => {
    const baseSeed = existingMap.get(id) || {
      pin_id: id,
      label: 'Target Pin Override',
      is_competitor: false,
      velocity: 0,
      last_crawled_at: null
    };
    const links = campaignLinksByPin.get(String(id)) || [];
    if (links.length === 0) {
      return {
        ...baseSeed,
        ...(validWsId !== null ? { workspace_id: validWsId } : {}),
        ...(validFolderId !== null ? { folder_id: validFolderId } : {})
      };
    }
    const mergedRules = links.reduce((acc, link) => mergePinGraphCrawlDepth(acc, link.pin_graph_rules), baseSeed.pin_graph_rules || null);
    const resolvedWsId = validWsId
      ?? (Number.isSafeInteger(Number(baseSeed.workspace_id)) && Number(baseSeed.workspace_id) > 0 ? Number(baseSeed.workspace_id) : null)
      ?? (Number.isSafeInteger(Number(links[0]?.workspace_id)) && Number(links[0].workspace_id) > 0 ? Number(links[0].workspace_id) : null);
    return {
      ...baseSeed,
      ...(resolvedWsId !== null ? { workspace_id: resolvedWsId } : {}),
      ...(validFolderId !== null ? { folder_id: validFolderId } : {}),
      pin_graph_rules: mergedRules,
      campaign_links: links
    };
  });
}

export {
  fetchQueuedCampaignPinGraphSeeds,
  markCampaignPinGraphSeedStatus,
  recordCampaignRelatedPins,
  fetchWithRetry,
  parsePinCandidate,
  evaluatePinGraphCandidateRules
};

const isTestEnv = process.env.NODE_ENV === 'test' || process.env.ENVIRONMENT === 'test';
let undiciAgent = null;
let _sql = null;

function getSql() {
  if (!_sql) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error('CRITICAL: DATABASE_URL environment variable is missing.');
    }
    _sql = createSqlClient(url, { applicationName: 'pae-cluster-intelligence' });
  }
  return _sql;
}

const { sql, noRetrySql, sqlWithRetry } = createSqlRetryContext(getSql);

export async function enrichCandidatesWithPinMetrics(seedPinId, baseHeaders, candidatesOverride = null, options = {}) {
  return enrichCandidatesCore(seedPinId, baseHeaders, candidatesOverride, {
    ...options,
    sql: options.sql || sql,
    dispatcher: options.dispatcher !== undefined ? options.dispatcher : (undiciAgent || undefined)
  });
}

/**
 * Main Orchestrator
 */
async function main({ signal = null, dispatcher = null, jobMode = parseClusterJobMode() } = {}) {
  return runClusterIntelligenceMain({
    getSql,
    sql,
    noRetrySql,
    sqlWithRetry,
    signal,
    dispatcher: dispatcher || undiciAgent,
    enrichCandidatesWithPinMetrics,
    buildTargetPinSeeds,
    jobMode
  });
}

export async function runClusterIntelligenceLifecycle(runFn = main, options = {}) {
  const hasInjectedHandles = Boolean(options.sqlClient || options.lease);
  return runFleetLifecycle(
    'cluster-intelligence',
    async ({ sql: fleetSql, dispatcher, signal }) => {
      _sql = fleetSql;
      undiciAgent = dispatcher || null;
      try {
        return await runFn({ sql: fleetSql, signal, dispatcher });
      } finally {
        _sql = null;
        undiciAgent = null;
      }
    },
    {
      sqlClient: options.sqlClient || null,
      sqlOptions: { applicationName: 'pae-cluster-intelligence' },
      lease: options.lease || null,
      ...(options.setDefaultDispatcher !== undefined
        ? { setDefaultDispatcher: options.setDefaultDispatcher }
        : (hasInjectedHandles ? { setDefaultDispatcher: null } : {})),
      enableHttpKeepAlive: options.enableHttpKeepAlive ?? !hasInjectedHandles,
      loadEnv: !isTestEnv && !hasInjectedHandles,
      registerSignalHandlers: !hasInjectedHandles
    }
  );
}

const isDirectRun = process.argv[1] && (
  fileURLToPath(import.meta.url) === process.argv[1] ||
  process.argv[1].endsWith('cluster-intelligence.mjs')
);

if (isDirectRun) {
  (async () => {
    try {
      await runClusterIntelligenceLifecycle(main);
    } catch (err) {
      console.error('[-] Fatal orchestrator error:', redactSecrets(err?.message || String(err)));
      process.exitCode = 1;
    }
    if (process.exitCode) process.exit(process.exitCode);
  })();
}
