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

import { isFatalPgSqlError } from '../src/db/retry.mjs';
import { setDefaultDispatcher } from '../src/core/pinterest/index.mjs';
import { DEEP_DNA_RECHECK_WINDOW_MS } from '../src/domain/pin-intelligence-meta.mjs';
import { validateIntakeBatchId } from '../src/modules/keywords/intake-helpers.mjs';
import { getSystemSettings, resolveEffectiveDailyFreshnessCap } from '../src/modules/system/system-settings-store.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { redactKeyword, redactText } from '../src/lib/ci-redaction.mjs';
import { toIsoOrNull } from '../src/utils.mjs';
import {
  isWildcardTarget,
  parseBoolFlag,
  parseCsvPositiveInts,
  parseOptionalPositiveInt,
  parseOptionalWorkspaceId
} from './lib/fleet-matrix.mjs';
import { runFleetLifecycle, resolveWorkerPartition } from './lib/fleet-runner.mjs';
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
import { loadDailyPulseManifestSnapshot } from './lib/keyword-fleet-manifest.mjs';
import { PHASE1B_SOFT_WALL_CLOCK_MS } from './lib/keyword-velocity-phase1b.mjs';

export {
  DEEP_DNA_RECHECK_WINDOW_MS,
  hasCompleteStructuralDna,
  resolveKeywordMaxSerpTopN,
  resolveSerpCookieForKeyword,
  classifyInspectPinOutcome,
  inspectPinsConcurrently,
  flushToUnifiedPostgres,
  readWorkerRuntimeConfig,
  run as runKeywordVelocityWorker
};

const isMainModule = Boolean(process.argv[1] && (
  process.argv[1].endsWith('keyword-velocity-crawler.mjs') ||
  process.argv[1].endsWith('keyword-velocity-crawler')
));

function parseCliDailyFreshnessCapOverride(argv = process.argv) {
  for (const arg of argv) {
    if (arg === '--enforce-daily-freshness-cap') return true;
    if (arg === '--no-enforce-daily-freshness-cap') return false;
    if (arg.startsWith('--enforce-daily-freshness-cap=')) {
      const raw = arg.slice('--enforce-daily-freshness-cap='.length).trim().toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(raw)) return true;
      if (['false', '0', 'no', 'off'].includes(raw)) return false;
    }
  }
  return undefined;
}

function readWorkerRuntimeConfig() {
  const mode = (process.env.MODE || 'keyword_sweep').toLowerCase().trim();
  const rawPhase = String(process.env.FLEET_PHASE || 'all').toLowerCase().trim();
  const fleetPhase = (rawPhase === 'phase1a' || rawPhase === 'phase1b') ? rawPhase : 'all';
  const manifestKey = String(process.env.MANIFEST_KEY || '').trim();
  const enforceDailyFreshnessCapOverride = parseCliDailyFreshnessCapOverride();
  const enforceDailyFreshnessCap = resolveEffectiveDailyFreshnessCap(null, { env: process.env, explicitOverride: enforceDailyFreshnessCapOverride });
  const runStartedAt = toIsoOrNull(process.env.RUN_STARTED_AT);
  const softWallClockMs = parseIntEnv(
    process.env.PHASE1B_SOFT_WALL_CLOCK_MS ?? process.env.SOFT_WALL_CLOCK_MS,
    PHASE1B_SOFT_WALL_CLOCK_MS, 0, 120 * 60 * 1000
  );
  const { workerIndex, workerTotal } = resolveWorkerPartition();
  const compactMatrix = parseBoolFlag(process.env.COMPACT_MATRIX, false);
  const serpKeywordIdsInput = parseCsvPositiveInts(process.env.SERP_KEYWORD_IDS);
  const velocityKeywordIdsInput = parseCsvPositiveInts(process.env.VELOCITY_KEYWORD_IDS);
  const expansionKeywordIdsInput = parseCsvPositiveInts(process.env.EXPANSION_KEYWORD_IDS);
  const scopedKeywordIdsInput = parseCsvPositiveInts(process.env.SCOPED_KEYWORD_IDS);
  const targetKeywordIdsInput = parseCsvPositiveInts(process.env.TARGET_KEYWORD_IDS);
  const runExpansion = parseBoolFlag(process.env.RUN_KEYWORD_EXPANSION, false);
  const expansionCountry = String(process.env.EXPANSION_COUNTRY || process.env.TREND_COUNTRY || 'US').trim().toUpperCase() || 'US';

  const rawTargetKeyword = (process.env.TARGET_KEYWORD || '').trim().toLowerCase();
  const keywordIdInput = parseOptionalPositiveInt(process.env.KEYWORD_ID, 'KEYWORD_ID');
  const folderIdInput = parseOptionalPositiveInt(process.env.FOLDER_ID, 'FOLDER_ID');
  const parsedWorkspaceId = parseOptionalWorkspaceId(process.env.WORKSPACE_ID);
  const batchCheck = validateIntakeBatchId(process.env.INTAKE_BATCH_ID || '', parsedWorkspaceId);
  if (!batchCheck.ok) throw new RangeError(batchCheck.message);
  const intakeBatchId = batchCheck.batchId;
  const workspaceIdInput = parsedWorkspaceId ?? batchCheck.batchWorkspaceId;
  if (intakeBatchId && workspaceIdInput === null) {
    throw new RangeError('INTAKE_BATCH_ID requires a valid positive integer WORKSPACE_ID.');
  }
  const envSerpPins = process.env.MAX_SERP_PINS?.trim();
  const explicitMaxSerpPins = parseIntEnv(envSerpPins, null, 5, 50);
  const maxCatalogInspect = parseIntEnv(process.env.MAX_CATALOG_INSPECT, 0, 0);
  const enableSerpHarvest = parseBoolFlag(process.env.ENABLE_SERP_HARVEST, true);
  const scopedKeywordsEnv = parseBoolFlag(process.env.SCOPED_KEYWORDS, false)
    || Boolean(intakeBatchId)
    || scopedKeywordIdsInput.length > 0
    || targetKeywordIdsInput.length > 0;

  const useWorkStealingQueue = Boolean(
    mode === 'keyword_sweep' &&
    fleetPhase !== 'phase1b' &&
    enableSerpHarvest &&
    workerTotal >= 1 &&
    !scopedKeywordsEnv &&
    serpKeywordIdsInput.length === 0 &&
    isWildcardTarget(rawTargetKeyword)
  );
  const hasExplicitKeywordIdsEnv = useWorkStealingQueue
    ? false
    : (compactMatrix ? serpKeywordIdsInput.length > 0 : (process.env.SERP_KEYWORD_IDS !== undefined));
  const hasExplicitAllKeywordIdsEnv = compactMatrix
    ? velocityKeywordIdsInput.length > 0
    : (process.env.VELOCITY_KEYWORD_IDS !== undefined);
  const hasExplicitAllSerpKeywordIdsEnv = false;
  const hasExplicitExpansionIdsEnv = compactMatrix
    ? expansionKeywordIdsInput.length > 0
    : (process.env.EXPANSION_KEYWORD_IDS !== undefined);
  const targetKeyword = (hasExplicitKeywordIdsEnv || hasExplicitAllKeywordIdsEnv || scopedKeywordIdsInput.length > 0 || targetKeywordIdsInput.length > 0) ? '' : rawTargetKeyword;

  return {
    mode, fleetPhase, manifestKey, softWallClockMs, compactMatrix, workerIndex, workerTotal,
    useWorkStealingQueue,
    hasExplicitKeywordIdsEnv, hasExplicitAllKeywordIdsEnv, hasExplicitAllSerpKeywordIdsEnv, hasExplicitExpansionIdsEnv,
    runExpansion, expansionKeywordIdsInput, expansionCountry,
    scopedKeywordsEnv, scopedKeywordIdsInput, targetKeywordIdsInput,
    rawTargetKeyword, targetKeyword, keywordIdInput,
    serpKeywordIdsInput, allSerpKeywordIdsInput: [], velocityKeywordIdsInput,
    folderIdInput, workspaceIdInput, intakeBatchId,
    targetUtcDate: null,
    enforceDailyFreshnessCapOverride, enforceDailyFreshnessCap, runStartedAt,
    cookie: null,
    stepSummaryPath: process.env.GITHUB_STEP_SUMMARY || null,
    explicitMaxSerpPins, maxCatalogInspect, enableSerpHarvest
  };
}

async function run({ sql: dbSql, signal = null } = {}) {
  setDefaultFlushSql(dbSql);
  const cfg = readWorkerRuntimeConfig();
  console.log('===============================================================');
  console.log('🚀 KEYWORD INTELLIGENCE & VELOCITY AUTONOMOUS WORKER');
  console.log('===============================================================');
  console.log(`[Config] Execution Mode:  ${cfg.mode.toUpperCase()} (${cfg.fleetPhase.toUpperCase()})${cfg.compactMatrix ? ' (COMPACT)' : ''}`);
  console.log(`[Config] Worker Slot:     ${cfg.workerIndex + 1} / ${cfg.workerTotal}`);
  console.log(`[Config] Target Keyword:  "${cfg.targetKeyword ? redactKeyword(cfg.targetKeyword, { id: cfg.keywordIdInput }) : '<AUTO-RESOLVE>'}"`);
  console.log(`[Config] Workspace Scope: ${cfg.workspaceIdInput ?? 'all'}`);
  if (cfg.manifestKey) console.log(`[Config] Snapshot Key:    ${cfg.manifestKey}`);
  if (cfg.intakeBatchId) console.log(`[Config] Intake Batch ID: ${cfg.intakeBatchId}`);

  if (cfg.manifestKey && typeof dbSql === 'function') {
    const snap = await loadDailyPulseManifestSnapshot(dbSql, cfg.manifestKey).catch((err) => {
      if (isFatalPgSqlError(err)) throw err;
      return null;
    });
    if (snap) {
      const isUnscopedGlobalSweep = Boolean(
        cfg.mode === 'keyword_sweep' &&
        !cfg.folderIdInput &&
        !cfg.intakeBatchId &&
        !cfg.scopedKeywordsEnv &&
        !cfg.hasExplicitAllKeywordIdsEnv &&
        isWildcardTarget(cfg.rawTargetKeyword)
      );
      if (!isUnscopedGlobalSweep && cfg.velocityKeywordIdsInput.length === 0 && snap.velocityKeywordIds.length > 0) {
        cfg.velocityKeywordIdsInput = snap.velocityKeywordIds;
        cfg.hasExplicitAllKeywordIdsEnv = true;
      }
      if (cfg.enableSerpHarvest && snap.serpKeywordIds.length > 0) {
        if (cfg.allSerpKeywordIdsInput.length === 0) {
          cfg.allSerpKeywordIdsInput = snap.serpKeywordIds;
          cfg.hasExplicitAllSerpKeywordIdsEnv = true;
        }
        if (cfg.serpKeywordIdsInput.length === 0 && !cfg.useWorkStealingQueue) {
          const mySerpSlice = snap.serpKeywordIds.filter((_, idx) => idx % cfg.workerTotal === cfg.workerIndex);
          cfg.serpKeywordIdsInput = mySerpSlice;
          cfg.hasExplicitKeywordIdsEnv = true;
        }
      }
      if (cfg.runExpansion && cfg.expansionKeywordIdsInput.length === 0 && snap.expansionKeywordIds.length > 0) {
        cfg.expansionKeywordIdsInput = snap.expansionKeywordIds.filter((_, idx) => idx % cfg.workerTotal === cfg.workerIndex);
        cfg.hasExplicitExpansionIdsEnv = true;
      }
      if (snap.targetUtcDate) cfg.targetUtcDate = snap.targetUtcDate;
      if (snap.runStartedAt) cfg.runStartedAt = toIsoOrNull(snap.runStartedAt) || cfg.runStartedAt;
    }
  }
  cfg.runStartedAt = toIsoOrNull(cfg.runStartedAt) || toIsoOrNull(process.env.RUN_STARTED_AT) || null;
  const sysSettings = typeof dbSql === 'function' ? await getSystemSettings(dbSql) : null;
  cfg.enforceDailyFreshnessCap = resolveEffectiveDailyFreshnessCap(sysSettings, {
    env: process.env,
    explicitOverride: cfg.enforceDailyFreshnessCapOverride
  });
  console.log(`[Config] Daily Freshness: ${cfg.enforceDailyFreshnessCap ? 'ENFORCED (UTC day)' : 'BYPASSED (run checkpoint)'} | run_started_at=${cfg.runStartedAt || '<NONE>'}`);

  if (
    cfg.intakeBatchId &&
    cfg.workspaceIdInput &&
    typeof dbSql === 'function' &&
    (cfg.compactMatrix || cfg.velocityKeywordIdsInput.length === 0 || cfg.allSerpKeywordIdsInput.length === 0)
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
      cfg.hasExplicitAllKeywordIdsEnv = true;
    }
    if (cfg.allSerpKeywordIdsInput.length === 0 && serpIds.length > 0) {
      cfg.allSerpKeywordIdsInput = serpIds;
      cfg.hasExplicitAllSerpKeywordIdsEnv = true;
    }
    if (cfg.serpKeywordIdsInput.length === 0 && mySerpSlice.length > 0) {
      cfg.serpKeywordIdsInput = mySerpSlice;
      cfg.hasExplicitKeywordIdsEnv = true;
    }
    cfg.scopedKeywordsEnv = true;
  }

  try {
    if (cfg.mode === 'folder_pin_partition') return await runFolderPinPartitionMode({ sql: dbSql, signal, cfg });
    if (cfg.mode === 'pin_partition') return await runSingleKeywordPartitionMode({ sql: dbSql, signal, cfg });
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
