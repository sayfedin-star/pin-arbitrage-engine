#!/usr/bin/env node

/**
 * scripts/newborn-fleet.mjs
 *
 * Autonomous Newborn Breakout Hunter Fleet Orchestrator & Sharded Worker CLI.
 *
 * Modes (`--mode=<mode>` or `NEWBORN_MODE`):
 *   - `dispatch`       -> Stage 0 Orchestrator & Schedule Evaluator (emits `matrix_tasks` for 1..20 workers)
 *   - `auto_cycle`     -> Schedule-driven or forced Watchlist Poll + 8-Surface Discovery
 *   - `discovery`      -> Multi-Surface Discovery (supports query/board/pin sharding across workers)
 *   - `watchlist_poll` -> Deterministic modulo-partitioned (`worker_index` / `worker_total`) Watchlist Poll
 *   - `snowball`       -> Multi-hop `RelatedModulesResource` Golden Pin Snowball expansion
 *   - `consolidate`    -> Stage 2 Executive Telemetry & Crossover Step Summary Consolidator
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setDefaultDispatcher } from '../src/core/pinterest/index.mjs';
import { redactSecrets } from '../src/http/security-and-response.mjs';
import { redactText } from './lib/ci-redaction.mjs';
import { parseSmartHuntInput } from '../src/modules/newborn/surface-normalizers.mjs';
import {
  runFleetLifecycle,
  resolveWorkerPartition,
  parseCliFlags,
  DEFAULT_FLEET_WORKER_TOTAL
} from './lib/fleet-runner.mjs';
import {
  parsePositiveInt,
  parseOptionalWorkspaceId,
  runNewbornFleetDispatch
} from './lib/newborn-fleet-dispatch.mjs';
import {
  runNewbornFleetWorker,
  runNewbornFleetConsolidate
} from './lib/newborn-fleet-worker.mjs';

const MODE_ALIASES = Object.freeze({
  dispatch: 'dispatch',
  auto: 'auto_cycle',
  auto_cycle: 'auto_cycle',
  'auto-cycle': 'auto_cycle',
  discover: 'discovery',
  discovery: 'discovery',
  watchlist: 'watchlist_poll',
  watchlist_poll: 'watchlist_poll',
  'watchlist-poll': 'watchlist_poll',
  poll: 'watchlist_poll',
  snowball: 'snowball',
  db_run: 'db_run',
  'db-run': 'db_run',
  consolidate: 'consolidate'
});

export const VALID_NEWBORN_FLEET_MODES = Object.freeze([
  'dispatch',
  'auto_cycle',
  'discovery',
  'watchlist_poll',
  'snowball',
  'db_run',
  'consolidate'
]);

function parseBoolFlag(val, fallback = false) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'boolean') return val;
  const lower = String(val).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(lower)) return true;
  if (['false', '0', 'no', 'off'].includes(lower)) return false;
  return fallback;
}

function splitCsvInputs(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((x) => String(x || '').trim()).filter(Boolean);
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Parses and validates CLI flags + environment configuration for `newborn-fleet.mjs`.
 */
export function parseNewbornFleetArgs(argv = process.argv.slice(2), env = process.env) {
  const { flags } = parseCliFlags(argv);
  const rawMode = String(flags.mode ?? flags.stage ?? env?.NEWBORN_MODE ?? env?.MODE ?? 'auto_cycle')
    .trim()
    .toLowerCase();
  const mode = MODE_ALIASES[rawMode] || null;
  if (!mode) {
    throw new Error(
      `Invalid --mode="${rawMode}" for newborn-fleet.mjs. Expected one of: ${VALID_NEWBORN_FLEET_MODES.join(', ')}.`
    );
  }

  const rawTargetMode = String(flags['target-mode'] ?? flags.target_mode ?? env?.TARGET_MODE ?? 'auto_cycle')
    .trim()
    .toLowerCase();
  const targetMode = MODE_ALIASES[rawTargetMode] && MODE_ALIASES[rawTargetMode] !== 'dispatch' && MODE_ALIASES[rawTargetMode] !== 'consolidate'
    ? MODE_ALIASES[rawTargetMode]
    : 'auto_cycle';

  const profileId = String(flags.profile ?? flags['profile-id'] ?? env?.NEWBORN_PROFILE ?? '').trim() || null;
  const rawQuery = String(flags.query ?? flags.queries ?? env?.NEWBORN_QUERY ?? '').trim();
  const rawPins = String(flags.pins ?? flags['pin-ids'] ?? env?.NEWBORN_PIN_IDS ?? '').trim();
  const rawBoards = String(flags.boards ?? flags['board-urls'] ?? env?.NEWBORN_BOARDS ?? '').trim();
  const force = parseBoolFlag(flags.force ?? env?.NEWBORN_FORCE, false);
  const sliceInputs = parseBoolFlag(flags['slice-inputs'] ?? flags.slice_inputs ?? env?.NEWBORN_SLICE_INPUTS, false);
  const runId = parsePositiveInt(flags['run-id'] ?? flags.run_id ?? env?.NEWBORN_RUN_ID ?? env?.RUN_ID);
  const clusterId = parsePositiveInt(flags['cluster-id'] ?? flags.cluster_id ?? env?.NEWBORN_CLUSTER_ID ?? env?.CLUSTER_ID);
  const folderId = parsePositiveInt(flags['folder-id'] ?? flags.folder_id ?? env?.NEWBORN_FOLDER_ID ?? env?.FOLDER_ID);
  const rawWorkspaceInput = [flags['workspace-id'], flags.workspace_id, env?.NEWBORN_WORKSPACE_ID, env?.WORKSPACE_ID]
    .find((v) => v !== undefined && v !== null && String(v).trim() !== '');
  const workspaceId = parseOptionalWorkspaceId(rawWorkspaceInput);

  const rawShards = flags.shards ?? flags['worker-total'] ?? env?.NEWBORN_SHARDS ?? '';
  let shards = null;
  if (rawShards !== '' && rawShards !== null && rawShards !== undefined) {
    const parsedShards = Number(rawShards);
    if (!Number.isInteger(parsedShards) || parsedShards < 1 || parsedShards > DEFAULT_FLEET_WORKER_TOTAL) {
      throw new RangeError(`Invalid --shards="${rawShards}": must be an integer between 1 and ${DEFAULT_FLEET_WORKER_TOTAL}.`);
    }
    shards = parsedShards;
  }

  const seedInputs = splitCsvInputs(rawQuery);
  const explicitPinIds = splitCsvInputs(rawPins);
  const seedQueries = [];
  const seedPinIds = [...explicitPinIds];
  const seedBoards = [];
  const seenBoardKeys = new Set();

  const pushUniqueBoard = (boardObj) => {
    if (!boardObj || typeof boardObj !== 'object') return;
    const key = String(boardObj.clean_path || boardObj.url || boardObj.board_id || '').trim().toLowerCase();
    if (!key || seenBoardKeys.has(key)) return;
    seenBoardKeys.add(key);
    seedBoards.push(boardObj);
  };

  for (const item of seedInputs) {
    const parsed = parseSmartHuntInput(item);
    if (!parsed) continue;
    if (parsed.kind === 'pin') seedPinIds.push(parsed.pinId);
    else if (parsed.kind === 'board') {
      pushUniqueBoard(parsed.board);
      if (parsed.query) seedQueries.push(parsed.query);
    } else if (parsed.query) {
      seedQueries.push(parsed.query);
    }
  }

  if (rawBoards) {
    let parsedBoardsJson = null;
    if (rawBoards.startsWith('[')) {
      try {
        const arr = JSON.parse(rawBoards);
        if (Array.isArray(arr)) parsedBoardsJson = arr;
      } catch (_) {}
    }
    if (parsedBoardsJson) {
      for (const entry of parsedBoardsJson) {
        if (typeof entry === 'string') {
          const parsed = parseSmartHuntInput(entry);
          if (parsed?.kind === 'board') pushUniqueBoard(parsed.board);
        } else if (entry && typeof entry === 'object' && (entry.clean_path || entry.url || entry.board_id)) {
          pushUniqueBoard(entry);
        }
      }
    } else {
      for (const item of splitCsvInputs(rawBoards)) {
        const parsed = parseSmartHuntInput(item);
        if (parsed?.kind === 'board') {
          pushUniqueBoard(parsed.board);
        }
      }
    }
  }

  const hasExplicitWorker = Boolean(
    flags['worker-index'] !== undefined ||
    flags.worker_index !== undefined ||
    env?.WORKER_INDEX !== undefined ||
    env?.SHARD_NUMBER !== undefined
  );

  const partition = hasExplicitWorker
    ? resolveWorkerPartition({
        workerIndex: flags['worker-index'] ?? flags.worker_index,
        workerTotal: flags['worker-total'] ?? flags.worker_total ?? shards,
        env,
        defaultTotal: shards ?? 1
      })
    : {
        workerIndex: 0,
        workerTotal: shards ?? 1,
        workerSlot: 1,
        hasExplicitIndex: false
      };

  return {
    mode,
    targetMode,
    profileId,
    runId,
    clusterId,
    folderId,
    workspaceId,
    seedQueries,
    seedPinIds: [...new Set(seedPinIds)],
    seedBoards,
    rawQuery,
    force,
    sliceInputs,
    shards,
    ...partition,
    flags
  };
}

/**
 * Top-level injectable CLI lifecycle entry point (`runFleetLifecycle` + `sql.end()`).
 */
async function executeNewbornFleetCli(argv = process.argv.slice(2), options = {}) {
  const env = options.env || process.env;
  const parsedArgs = parseNewbornFleetArgs(argv, env);

  return await runFleetLifecycle(
    `newborn-fleet-${parsedArgs.mode}`,
    async ({ sql, signal }) => {
      if (parsedArgs.mode === 'dispatch') {
        return await runNewbornFleetDispatch({
          sql,
          parsedArgs,
          env,
          nowMs: options.nowMs ?? Date.now()
        });
      }
      if (parsedArgs.mode === 'consolidate') {
        return await runNewbornFleetConsolidate({
          sql,
          parsedArgs,
          env,
          nowMs: options.nowMs ?? Date.now()
        });
      }
      return await runNewbornFleetWorker({
        sql,
        parsedArgs,
        env,
        routerOptions: options.routerOptions || {},
        signal,
        nowMs: options.nowMs ?? Date.now()
      });
    },
    {
      setDefaultDispatcher: options.setDefaultDispatcher !== undefined ? options.setDefaultDispatcher : setDefaultDispatcher,
      sqlClient: options.sqlClient || null,
      lease: options.lease || null,
      leaseOptions: options.leaseOptions || {},
      loadEnv: options.loadEnv,
      dbUrl: options.dbUrl,
      worker: {
        workerIndex: parsedArgs.workerIndex,
        workerTotal: parsedArgs.workerTotal,
        env
      }
    }
  );
}

const isDirectRun = Boolean(
  process.argv[1] && (
    fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) ||
    process.argv[1].endsWith('newborn-fleet.mjs')
  )
);

if (isDirectRun) {
  executeNewbornFleetCli()
    .then((res) => {
      const consolidatedStatus = res?.consolidated_run?.status;
      console.log('[+] Newborn Fleet task completed:', redactSecrets(JSON.stringify({
        ok: res?.ok ?? res?.success ?? true,
        mode: res?.effectiveMode || res?.run_type || 'done',
        status: consolidatedStatus || res?.status || 'ok',
        taskCount: res?.taskCount,
        skipReason: res?.skipReason
      })));
      if (consolidatedStatus === 'failed') {
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error('[-] Newborn Fleet fatal error:', redactSecrets(redactText(err?.message || String(err))));
      process.exit(1);
    });
}
