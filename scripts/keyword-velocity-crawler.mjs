#!/usr/bin/env node

/**
 * scripts/keyword-velocity-crawler.mjs
 *
 * Keyword Intelligence & Velocity Autonomous Fleet Worker (20-Runner Compatible)
 *
 * Modes of Execution:
 * 1. MODE='folder_pin_partition' (Folder Cluster Pin-Slice Sharding)
 * 2. MODE='pin_partition' (Single-Keyword Pin-Slice Sharding)
 * 3. MODE='keyword_sweep' (Global Two-Phase Distributed Pin Swarm: SERP + Campaign Tracked + Watchlist + Newborn Inbox)
 */

import { setDefaultDispatcher } from '../src/core/pinterest/index.mjs';
import { DEEP_DNA_RECHECK_WINDOW_MS } from '../src/domain/pin-intelligence-meta.mjs';
import { validateIntakeBatchId } from '../src/modules/keywords/intake-helpers.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import {
  runFleetLifecycle,
  resolveWorkerPartition
} from './lib/fleet-runner.mjs';
import { redactKeyword, redactText } from '../src/lib/ci-redaction.mjs';
import {
  parseIntEnv,
  hasCompleteStructuralDna,
  classifyInspectPinOutcome
} from './lib/keyword-velocity-guard.mjs';
import { inspectPinsConcurrently } from './lib/keyword-velocity-inspect.mjs';
import {
  resolveKeywordMaxSerpTopN,
  resolveSerpCookieForKeyword
} from './lib/keyword-velocity-db.mjs';
import {
  setDefaultFlushSql,
  flushToUnifiedPostgres
} from './lib/keyword-velocity-flush.mjs';
import {
  runFolderPinPartitionMode,
  runSingleKeywordPartitionMode
} from './lib/keyword-velocity-modes-bc.mjs';
import { runGlobalKeywordSweepMode } from './lib/keyword-velocity-mode-a.mjs';
import { fetchIntakeBatchKeywordsForDispatch } from './lib/keyword-fleet-dispatch-queries.mjs';

export {
  DEEP_DNA_RECHECK_WINDOW_MS,
  hasCompleteStructuralDna,
  resolveKeywordMaxSerpTopN,
  resolveSerpCookieForKeyword,
  classifyInspectPinOutcome,
  inspectPinsConcurrently,
  flushToUnifiedPostgres,
  readWorkerRuntimeConfig
};

const isMainModule = Boolean(process.argv[1] && (
  process.argv[1].endsWith('keyword-velocity-crawler.mjs') ||
  process.argv[1].endsWith('keyword-velocity-crawler')
));

function readWorkerRuntimeConfig() {
  const mode = (process.env.MODE || 'keyword_sweep').toLowerCase().trim();
  const { workerIndex, workerTotal } = resolveWorkerPartition();
  const compactMatrix = ['true', '1'].includes(String(process.env.COMPACT_MATRIX || '').trim().toLowerCase());
  const parseCsvIds = (raw) => (raw || '').split(',').map((s) => Number.parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n > 0);
  const keywordIdsInput = parseCsvIds(process.env.KEYWORD_IDS);
  const serpKeywordIdsInput = process.env.SERP_KEYWORD_IDS !== undefined ? parseCsvIds(process.env.SERP_KEYWORD_IDS) : keywordIdsInput;
  const allKeywordIdsInput = parseCsvIds(process.env.ALL_KEYWORD_IDS);
  const allSerpKeywordIdsInput = parseCsvIds(process.env.ALL_SERP_KEYWORD_IDS);
  const velocityKeywordIdsInput = process.env.VELOCITY_KEYWORD_IDS !== undefined ? parseCsvIds(process.env.VELOCITY_KEYWORD_IDS) : allKeywordIdsInput;
  const expansionKeywordIdsInput = parseCsvIds(process.env.EXPANSION_KEYWORD_IDS);
  const scopedKeywordIdsInput = parseCsvIds(process.env.SCOPED_KEYWORD_IDS);
  const targetKeywordIdsInput = parseCsvIds(process.env.TARGET_KEYWORD_IDS);
  const runExpansion = ['true', '1'].includes(String(process.env.RUN_KEYWORD_EXPANSION || '').trim().toLowerCase());
  const expansionCountry = String(process.env.EXPANSION_COUNTRY || process.env.TREND_COUNTRY || 'US').trim().toUpperCase() || 'US';

  const hasExplicitKeywordIdsEnv = compactMatrix
    ? serpKeywordIdsInput.length > 0
    : (process.env.SERP_KEYWORD_IDS !== undefined || process.env.KEYWORD_IDS !== undefined);
  const hasExplicitAllKeywordIdsEnv = compactMatrix
    ? velocityKeywordIdsInput.length > 0
    : (process.env.VELOCITY_KEYWORD_IDS !== undefined || process.env.ALL_KEYWORD_IDS !== undefined);
  const hasExplicitAllSerpKeywordIdsEnv = compactMatrix
    ? allSerpKeywordIdsInput.length > 0
    : (process.env.ALL_SERP_KEYWORD_IDS !== undefined);
  const hasExplicitExpansionIdsEnv = compactMatrix
    ? expansionKeywordIdsInput.length > 0
    : (process.env.EXPANSION_KEYWORD_IDS !== undefined);

  const rawTargetKeyword = (process.env.TARGET_KEYWORD || '').trim().toLowerCase();
  const targetKeyword = (hasExplicitKeywordIdsEnv || hasExplicitAllKeywordIdsEnv || scopedKeywordIdsInput.length > 0 || targetKeywordIdsInput.length > 0) ? '' : rawTargetKeyword;
  const keywordIdInput = parseIntEnv(process.env.KEYWORD_ID, null, 1);
  const folderIdInput = parseIntEnv(process.env.FOLDER_ID, null, 1);
  const rawWorkspaceEnv = String(process.env.WORKSPACE_ID || '').trim();
  const parsedWorkspaceId = (rawWorkspaceEnv && rawWorkspaceEnv.toLowerCase() !== 'all')
    ? parseIntEnv(rawWorkspaceEnv, null, 1)
    : null;
  const batchCheck = validateIntakeBatchId(process.env.INTAKE_BATCH_ID || '', parsedWorkspaceId);
  if (!batchCheck.ok) {
    throw new RangeError(batchCheck.message);
  }
  const intakeBatchId = batchCheck.batchId;
  const workspaceIdInput = parsedWorkspaceId ?? batchCheck.batchWorkspaceId;
  const cookie = null;
  const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY || null;
  const envSerpPins = process.env.MAX_SERP_PINS?.trim() || process.env.MAX_PINS?.trim();
  const explicitMaxSerpPins = parseIntEnv(envSerpPins, null, 5, 2000);
  const maxCatalogInspect = parseIntEnv(process.env.MAX_CATALOG_INSPECT, 0, 0);
  const envHarvest = process.env.ENABLE_SERP_HARVEST?.trim();
  const enableSerpHarvest = (envHarvest !== undefined && envHarvest !== '')
    ? (envHarvest === 'true' || envHarvest === '1')
    : true;
  const scopedKeywordsEnv = ['true', '1'].includes(String(process.env.SCOPED_KEYWORDS || '').trim().toLowerCase())
    || scopedKeywordIdsInput.length > 0
    || targetKeywordIdsInput.length > 0;

  return {
    mode,
    compactMatrix,
    workerIndex,
    workerTotal,
    hasExplicitKeywordIdsEnv,
    hasExplicitAllKeywordIdsEnv,
    hasExplicitAllSerpKeywordIdsEnv,
    hasExplicitExpansionIdsEnv,
    runExpansion,
    expansionKeywordIdsInput,
    expansionCountry,
    scopedKeywordsEnv,
    scopedKeywordIdsInput,
    targetKeywordIdsInput,
    rawTargetKeyword,
    targetKeyword,
    keywordIdInput,
    keywordIdsInput,
    serpKeywordIdsInput,
    allKeywordIdsInput,
    allSerpKeywordIdsInput,
    velocityKeywordIdsInput,
    folderIdInput,
    workspaceIdInput,
    intakeBatchId,
    cookie,
    stepSummaryPath,
    explicitMaxSerpPins,
    maxCatalogInspect,
    enableSerpHarvest
  };
}

async function run({ sql: dbSql, signal = null } = {}) {
  setDefaultFlushSql(dbSql);
  const cfg = readWorkerRuntimeConfig();
  console.log('===============================================================');
  console.log('🚀 KEYWORD INTELLIGENCE & VELOCITY AUTONOMOUS WORKER');
  console.log('===============================================================');
  console.log(`[Config] Execution Mode:  ${cfg.mode.toUpperCase()}${cfg.compactMatrix ? ' (COMPACT)' : ''}`);
  console.log(`[Config] Worker Slot:     ${cfg.workerIndex + 1} / ${cfg.workerTotal}`);
  console.log(`[Config] Target Keyword:  "${cfg.targetKeyword ? redactKeyword(cfg.targetKeyword, { id: cfg.keywordIdInput }) : '<AUTO-RESOLVE>'}"`);
  console.log(`[Config] Workspace Scope: ${cfg.workspaceIdInput ?? 'all'}`);
  if (cfg.intakeBatchId) console.log(`[Config] Intake Batch ID: ${cfg.intakeBatchId}`);

  if (
    cfg.intakeBatchId &&
    cfg.workspaceIdInput &&
    typeof dbSql === 'function' &&
    (cfg.compactMatrix || cfg.allKeywordIdsInput.length === 0 || cfg.allSerpKeywordIdsInput.length === 0)
  ) {
    const batchRes = await fetchIntakeBatchKeywordsForDispatch(dbSql, {
      workspaceId: cfg.workspaceIdInput,
      intakeBatchId: cfg.intakeBatchId,
      folderId: cfg.folderIdInput
    });
    const velIds = batchRes.velocityTargetRows.map((r) => r.id);
    const serpIds = cfg.enableSerpHarvest ? batchRes.serpTargetRows.map((r) => r.id) : [];
    const mySerpSlice = serpIds.filter((_, idx) => idx % cfg.workerTotal === cfg.workerIndex);
    if (cfg.velocityKeywordIdsInput.length === 0 && velIds.length > 0) {
      cfg.velocityKeywordIdsInput = velIds;
      cfg.allKeywordIdsInput = velIds;
      cfg.hasExplicitAllKeywordIdsEnv = true;
    }
    if (cfg.allSerpKeywordIdsInput.length === 0 && serpIds.length > 0) {
      cfg.allSerpKeywordIdsInput = serpIds;
      cfg.hasExplicitAllSerpKeywordIdsEnv = true;
    }
    if (cfg.serpKeywordIdsInput.length === 0 && mySerpSlice.length > 0) {
      cfg.serpKeywordIdsInput = mySerpSlice;
      cfg.keywordIdsInput = mySerpSlice;
      cfg.hasExplicitKeywordIdsEnv = true;
    }
    if (batchRes.batchRows.length > 0) {
      cfg.scopedKeywordsEnv = true;
    }
  }

  try {
    if (cfg.mode === 'folder_pin_partition') {
      return await runFolderPinPartitionMode({ sql: dbSql, signal, cfg });
    }
    if (cfg.mode === 'pin_partition') {
      return await runSingleKeywordPartitionMode({ sql: dbSql, signal, cfg });
    }
    return await runGlobalKeywordSweepMode({ sql: dbSql, signal, cfg });
  } finally {
    setDefaultFlushSql(null);
  }
}

if (isMainModule) {
  runFleetLifecycle(
    'keyword-velocity',
    async ({ sql: dbSql, signal }) => run({ sql: dbSql, signal }),
    { setDefaultDispatcher }
  ).catch((err) => {
    console.error('[-] Fatal Worker Error:', redactSecrets(redactText(err?.message || String(err))));
    process.exitCode = 1;
  });
}
