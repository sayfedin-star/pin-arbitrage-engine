/**
 * scripts/lib/keyword-fleet-dispatch.mjs
 * Stage 0 Intelligent Dynamic 20-Runner Fleet Dispatcher (Modes A / B / C).
 * - Gates SERP vs Velocity switches via `activeSerpCampaignFilterSql` & `activeVelocityCampaignFilterSql`.
 * - Inherits SERP Top-N via `COALESCE(kfi.serp_top_n, kf.serp_top_n, ws.default_serp_top_n, 25)`.
 */
import { jsonbParam } from '../../src/db/client.mjs';
import { isFatalPgSqlError } from '../../src/db/retry.mjs';
import { redactSecrets } from '../../src/http/security-and-response.mjs';
import { parseJsonObject, toIsoOrNull, toTimestampMs } from '../../src/utils.mjs';
import { clampSerpQuota } from '../../src/modules/keywords/settings.mjs';
import { validateIntakeBatchId } from '../../src/modules/keywords/intake-helpers.mjs';
import { getWorkspaceSettings } from '../../src/modules/workspaces/context.mjs';
import { getSystemSettings, resolveEffectiveDailyFreshnessCap } from '../../src/modules/system/system-settings-store.mjs';
import { isCiRedactionEnabled, formatOpaqueShardLabel } from '../../src/lib/ci-redaction.mjs';
import { PHASE1B_ENVOY_MAX_SHARDS } from '../../src/lib/cookie-runtime-policy.mjs';
import { makeRawSqlFragment } from '../../src/lib/sql-guards.mjs';
import { TRENDS_CACHE_KINDS } from '../../src/lib/trends-cache-kinds.mjs';
import { resolveFleetLaneBudget } from '../../src/lib/fleet-lane-budget.mjs';
import { syncStage0OvernightHeartbeatOrCap } from '../../src/modules/overnight/overnight-collision-guard.mjs';
import { isWildcardTarget, parseBoolFlag, resolveOptionAShardCount, splitCsv } from './fleet-matrix.mjs';
import { emitFleetShardPlanOutputs, serializeFleetMatrixJson, writeGitHubOutput } from './fleet-runner.mjs';
import { buildDailyPulseManifestKey, saveDailyPulseManifestSnapshot } from './keyword-fleet-manifest.mjs';
import { dispatchFolderPinPartitionMode, resolvePhase1ACookieAwareCap } from './keyword-fleet-dispatch-folder-queries.mjs';
import { computePhase1BWorkloadPlan } from './keyword-fleet-dispatch-config.mjs';
import { countDueVelocityPins, resetDailyPulseScopeResumeBudget } from './keyword-fleet-resume.mjs';
import { buildDailyPulseResumeScopeKey } from './keyword-fleet-phase1a-resume.mjs';
import {
  clampSerpTopN, parseOptionalWorkspaceId, ensureKeywordRow, resolveStage0ExpansionConfig,
  resolveKeywordCampaignSwitches, fetchActiveSerpKeywords, fetchActiveVelocityKeywords, fetchIntakeBatchKeywordsForDispatch
} from './keyword-fleet-dispatch-queries.mjs';
import { buildDispatchStepSummary, buildBoundedShardedTasks, dispatchSinglePinPartitionMode } from './keyword-fleet-dispatch-modes.mjs';

const COOLDOWN_WAIT_MAX_MS = 600_000;
const COOLDOWN_WAIT_TICK_MS = 120_000;
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const toInt0 = (v) => Math.max(0, Math.trunc(Number(v) || 0));

async function queryCookieWaitState(sql, { workspaceId = null, serpKeywordIds = [], nowIso }) {
  const wsScopeSql = workspaceId !== null
    ? sql`AND wcp.workspace_id = ${workspaceId}`
    : sql`AND wcp.workspace_id IN (
        SELECT wk.workspace_id FROM workspace_keywords wk WHERE wk.keyword_id = ANY(${serpKeywordIds}::int[]) AND wk.is_active = TRUE
        UNION
        SELECT kfi.workspace_id FROM keyword_folder_items kfi WHERE kfi.keyword_id = ANY(${serpKeywordIds}::int[]) AND kfi.is_active = TRUE)`;
  const rows = await sql`
    SELECT
      COUNT(*) FILTER (WHERE wcp.auth_cooldown_until IS NULL OR wcp.auth_cooldown_until <= ${nowIso}::timestamptz)::int AS healthy_count,
      COUNT(*)::int AS recoverable_count,
      MIN(wcp.auth_cooldown_until) FILTER (WHERE wcp.auth_cooldown_until > ${nowIso}::timestamptz) AS min_cooldown_until
    FROM public.workspace_cookie_pool wcp
    WHERE wcp.is_enabled = TRUE
      AND COALESCE(NULLIF(LOWER(wcp.cookie_health), ''), 'untested') IN ('valid', 'untested') ${wsScopeSql};`;
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row || row.recoverable_count === undefined || row.recoverable_count === null) return null;
  const minCdMs = toTimestampMs(row.min_cooldown_until);
  return { recoverableCount: toInt0(row.recoverable_count), healthyCount: toInt0(row.healthy_count), minCooldownUntilMs: Number.isFinite(minCdMs) ? minCdMs : null };
}

async function waitForCoolingAuthCookies(sql, { workspaceId = null, serpKeywordIds = [], triggerSource = '', githubRunId = null, sleepImpl = defaultSleep, nowFn = Date.now } = {}) {
  const cleanIds = Array.isArray(serpKeywordIds) ? serpKeywordIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
  if (typeof sql !== 'function' || cleanIds.length === 0 || (triggerSource !== 'overnight' && triggerSource !== 'self_resume')) return { waited: false, waitedMs: 0, ticks: 0, reason: 'skipped' };
  const safeNow = () => { const n = Number(nowFn()); return Number.isFinite(n) ? n : Date.now(); };
  const probeCookies = async () => queryCookieWaitState(sql, { workspaceId, serpKeywordIds: cleanIds, nowIso: new Date(safeNow()).toISOString() });
  let state = null;
  try { state = await probeCookies(); } catch (err) { if (isFatalPgSqlError(err)) throw err; return { waited: false, waitedMs: 0, ticks: 0, reason: 'probe_error' }; }
  if (!state || state.recoverableCount === 0) return { waited: false, waitedMs: 0, ticks: 0, reason: 'no_recoverable' };
  if (state.healthyCount > 0) return { waited: false, waitedMs: 0, ticks: 0, reason: 'healthy_available' };
  let remainingMs = state.minCooldownUntilMs !== null ? (state.minCooldownUntilMs - safeNow()) : Number.NaN;
  if (!Number.isFinite(remainingMs) || remainingMs <= 0 || remainingMs > COOLDOWN_WAIT_MAX_MS) return { waited: false, waitedMs: 0, ticks: 0, reason: 'cooldown_out_of_window' };
  let [waitedMs, ticks] = [0, 0];
  const hbArgs = { stage: 'daily_pulse', workflowFile: 'keyword-intelligence-velocity.yml', workspaceScope: workspaceId ?? 'all', githubRunId, baseMaxShards: 20 };
  while (waitedMs < COOLDOWN_WAIT_MAX_MS && remainingMs > 0) {
    const tickMs = Math.min(COOLDOWN_WAIT_TICK_MS, remainingMs, COOLDOWN_WAIT_MAX_MS - waitedMs);
    if (tickMs <= 0) break;
    const tickNowMs = safeNow();
    if (triggerSource === 'overnight' || (await syncStage0OvernightHeartbeatOrCap(sql, { ...hbArgs, triggerSource, nowMs: tickNowMs })).overnightActive) {
      await syncStage0OvernightHeartbeatOrCap(sql, { ...hbArgs, triggerSource: 'overnight', nowMs: tickNowMs });
    }
    await sleepImpl(tickMs);
    waitedMs += tickMs; ticks += 1;
    try { state = await probeCookies(); } catch (err) { if (isFatalPgSqlError(err)) throw err; return { waited: true, waitedMs, ticks, reason: 'probe_error' }; }
    if (!state || state.recoverableCount === 0) return { waited: true, waitedMs, ticks, reason: 'no_recoverable' };
    if (state.healthyCount > 0) return { waited: true, waitedMs, ticks, reason: 'cookie_healthy' };
    remainingMs = state.minCooldownUntilMs !== null ? (state.minCooldownUntilMs - safeNow()) : 0;
  }
  return { waited: true, waitedMs, ticks, reason: 'wait_budget_exhausted' };
}

async function resolveOvernightPhase1BDeferredShardCap(sql, { todayUtcIso, workspaceId = null, folderId = null, targetKeyword = '', intakeBatchId = '' } = {}) {
  if (typeof sql !== 'function') return null;
  const [resumeKind, manifestKind] = [TRENDS_CACHE_KINDS.DAILY_PULSE_RESUME_COUNT, TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST];
  const [resumeKindSql, manifestKindSql] = [makeRawSqlFragment(sql, `'${resumeKind}'`), makeRawSqlFragment(sql, `'${manifestKind}'`)];
  const [resumeKey, scopeKey] = [`${resumeKind}:${todayUtcIso}`, buildDailyPulseResumeScopeKey({ workspaceId, folderId, targetKeyword, intakeBatchId })];
  try {
    const rows = await sql`
      (SELECT cache_kind, payload FROM trends_cache WHERE country = 'GL' AND expires_at > NOW() AND cache_kind = ${resumeKindSql} AND filter_key = ${resumeKey} LIMIT 1)
      UNION ALL
      (SELECT cache_kind, payload FROM trends_cache WHERE country = 'GL' AND expires_at > NOW() AND cache_kind = ${manifestKindSql}
        AND COALESCE(payload->>'target_utc_date', '') = ${todayUtcIso}
        AND LOWER(BTRIM(COALESCE(payload->>'trigger_source', ''))) = 'overnight'
        AND COALESCE(payload->>'scope_key', '') = ${scopeKey}
        AND (CASE WHEN BTRIM(COALESCE(payload->>'transient_deferred_count', '')) ~ '^[0-9]{1,9}$' THEN BTRIM(COALESCE(payload->>'transient_deferred_count', ''))::int ELSE 0 END) > 0
        ORDER BY updated_at DESC LIMIT 1);`;
    let [hasTransientDeferral, resumeCount] = [false, 0];
    for (const row of Array.isArray(rows) ? rows : []) {
      const p = parseJsonObject(row?.payload, { fallback: null });
      if (!p) continue;
      if (row.cache_kind === manifestKind) {
        if (String(p.target_utc_date || '').trim() === todayUtcIso && String(p.trigger_source || '').trim().toLowerCase() === 'overnight'
          && String(p.scope_key || '').trim() === scopeKey && Number(p.transient_deferred_count) > 0) hasTransientDeferral = true;
      } else if (row.cache_kind === resumeKind) {
        const byScope = (p.resume_count_by_scope && typeof p.resume_count_by_scope === 'object') ? p.resume_count_by_scope : {};
        const rawCnt = Object.prototype.hasOwnProperty.call(byScope, scopeKey) ? byScope[scopeKey]
          : (Object.keys(byScope).length === 0 && (!p.scope_key || p.scope_key === scopeKey) ? p.resume_count : 0);
        resumeCount = Math.max(resumeCount, toInt0(rawCnt));
      }
    }
    return hasTransientDeferral ? (resumeCount >= 2 ? 5 : 10) : null;
  } catch (err) {
    if (isFatalPgSqlError(err)) throw err;
    return null;
  }
}

/** Stage 0: Intelligent Dynamic Fleet Dispatcher (20-Runner Matrix) */
export async function runKeywordFleetDispatch({ sql, env = process.env, sleepImpl = defaultSleep, nowFn = Date.now }) {
  const [rawTargetKeyword, rawFolderId, parsedWid] = [String(env.TARGET_KEYWORD || '').trim(), String(env.FOLDER_ID || '').trim(), parseOptionalWorkspaceId(env.WORKSPACE_ID)];
  const batchCheck = validateIntakeBatchId(env.INTAKE_BATCH_ID || '', parsedWid);
  if (!batchCheck.ok) throw new RangeError(batchCheck.message);
  const intakeBatchId = batchCheck.batchId;
  const workspaceId = parsedWid ?? batchCheck.batchWorkspaceId;
  const [stepSummaryPath, githubOutputPath] = [env.GITHUB_STEP_SUMMARY || null, env.GITHUB_OUTPUT || null];
  console.log('=== KEYWORD INTELLIGENCE & VELOCITY FLEET DISPATCHER (20-RUNNER) ===');
  const [wsSettings, sysSettings] = await Promise.all([workspaceId !== null ? getWorkspaceSettings(sql, workspaceId) : Promise.resolve(null), getSystemSettings(sql)]);
  const enforceDailyFreshnessCap = resolveEffectiveDailyFreshnessCap(sysSettings, { env });
  const runStartedAt = toIsoOrNull(env?.RUN_STARTED_AT) || null;
  const envHarvest = env.ENABLE_SERP_HARVEST?.trim();
  const enableSerpHarvest = (envHarvest !== undefined && envHarvest !== '') ? (envHarvest === 'true' || envHarvest === '1') : true;
  const forceRefresh = parseBoolFlag(env.FORCE_REFRESH, false) || parseBoolFlag(env.FORCE_DEEP_REFRESH, false);

  const envSerpPins = env.MAX_SERP_PINS?.trim();
  let explicitEnvSerpPins = null;
  if (envSerpPins) {
    const parsedPins = Number(envSerpPins);
    if (!Number.isFinite(parsedPins) || parsedPins <= 0) throw new RangeError(`Invalid MAX_SERP_PINS "${envSerpPins}": must be a positive number.`);
    explicitEnvSerpPins = clampSerpQuota(parsedPins);
  }
  const globalFallbackSerpPins = clampSerpTopN(wsSettings?.default_serp_top_n, 25);
  const maxSerpPins = explicitEnvSerpPins ?? globalFallbackSerpPins;
  const envCatalogInspect = env.MAX_CATALOG_INSPECT?.trim();
  let maxCatalogInspect = 0;
  if (envCatalogInspect !== undefined && envCatalogInspect !== '') {
    const parsedInspect = Number(envCatalogInspect);
    if (!Number.isFinite(parsedInspect) || parsedInspect < 0) throw new RangeError(`Invalid MAX_CATALOG_INSPECT "${envCatalogInspect}": must be a non-negative integer.`);
    maxCatalogInspect = Math.floor(parsedInspect);
  }
  const [isSweepAll, commaKeywords, ciRedact] = [!intakeBatchId && isWildcardTarget(rawTargetKeyword), splitCsv(rawTargetKeyword, { lower: true }), isCiRedactionEnabled(env)];
  const targetInputLog = intakeBatchId ? `<INTAKE_BATCH:${intakeBatchId}>` : (isSweepAll ? (rawTargetKeyword || '<EMPTY: ALL ACTIVE KEYWORDS>') : (ciRedact ? `[redacted: ${commaKeywords.length} keyword(s)]` : rawTargetKeyword));
  console.log(`[Config] Target="${targetInputLog}" Folder="${rawFolderId || '<NONE>'}" WS="${workspaceId ?? 'all'}" Batch="${intakeBatchId || '<NONE>'}" FreshnessCap=${enforceDailyFreshnessCap}`);
  console.log(`[Config] SERP=${explicitEnvSerpPins !== null ? `${explicitEnvSerpPins} pins` : `DB (default ${globalFallbackSerpPins})`} (${enableSerpHarvest ? 'ENABLED' : 'AUDIT ONLY'}) | Inspect=${maxCatalogInspect === 0 ? 'ALL' : maxCatalogInspect}`);

  const [todayUtcIso, triggerSource] = [new Date().toISOString().slice(0, 10), String(env.TRIGGER_SOURCE || '').trim().toLowerCase()];
  if (triggerSource === 'overnight') {
    await syncStage0OvernightHeartbeatOrCap(sql, { stage: 'daily_pulse', workflowFile: 'keyword-intelligence-velocity.yml', triggerSource, workspaceScope: workspaceId ?? 'all', githubRunId: env.GITHUB_RUN_ID || null, baseMaxShards: 20 });
  }
  const applyOvernightBudgetCap = async (baseBudget) => {
    if (triggerSource === 'overnight') {
      if (enableSerpHarvest) return baseBudget;
      const passCap = await resolveOvernightPhase1BDeferredShardCap(sql, { todayUtcIso, workspaceId, folderId: parseOptionalWorkspaceId(rawFolderId), targetKeyword: isSweepAll ? '' : commaKeywords.join(','), intakeBatchId });
      return passCap !== null && baseBudget.maxShards > passCap ? { ...baseBudget, maxShards: passCap } : baseBudget;
    }
    const sync = await syncStage0OvernightHeartbeatOrCap(sql, { stage: 'daily_pulse', workflowFile: 'keyword-intelligence-velocity.yml', triggerSource, workspaceScope: workspaceId ?? 'all', githubRunId: env.GITHUB_RUN_ID || null, baseMaxShards: baseBudget.maxShards });
    return sync.capped ? { ...baseBudget, maxShards: sync.maxShards } : baseBudget;
  };
  let authCooldownWait = { waited: false, waitedMs: 0, ticks: 0, reason: 'skipped' };
  const waitForAuthCookies = async (serpKeywordIds) => {
    authCooldownWait = await waitForCoolingAuthCookies(sql, { workspaceId, serpKeywordIds, triggerSource, githubRunId: env.GITHUB_RUN_ID || null, sleepImpl, nowFn });
    return authCooldownWait;
  };
  const runExpansionEnabled = (Boolean(intakeBatchId) || (!isSweepAll && commaKeywords.length > 0)) && !['false', '0'].includes(String(env.RUN_KEYWORD_EXPANSION || '').trim().toLowerCase());
  const emitEmptyOutputs = (outMode) => emitFleetShardPlanOutputs({
    mode: outMode, matrixTasks: [], githubOutputPath,
    extraOutputs: { phase1a_task_count: '0', phase1a_matrix_tasks: '[]', phase1b_task_count: '0', manifest_key: '' }
  });
  const sharedCtx = {
    todayUtcIso, rawFolderId, workspaceId, env, envHarvest, enableSerpHarvest, forceRefresh, globalFallbackSerpPins,
    enforceDailyFreshnessCap, runStartedAt, waitForAuthCookies, intakeBatchId, runExpansionEnabled, commaKeywords, maxSerpPins,
    explicitEnvSerpPins, envCatalogInspect, maxCatalogInspect, isSweepAll, ciRedact, stepSummaryPath, emitEmptyOutputs,
    ensureKeywordRow, fetchIntakeBatchKeywordsForDispatch, buildBoundedShardedTasks, applyOvernightBudgetCap
  };

  let mode = 'keyword_sweep', phase1aMatrixTasks = [], matrixTasks = [], laneBudget = null, manifestPayload = null, summaryDetails = {}, expansionSummary = null;
  if (rawFolderId) {
    const out = await dispatchFolderPinPartitionMode(sql, sharedCtx);
    if (out.earlyResult) return out.earlyResult;
    ({ mode, phase1aMatrixTasks, matrixTasks, laneBudget, manifestPayload, summaryDetails, expansionSummary } = out);
  } else if (isSweepAll || Boolean(intakeBatchId) || commaKeywords.length > 1) {
    let serpTargetRows = [], velocityTargetRows = [], expansionTargetRows = [], expansionCountry = 'US';
    if (intakeBatchId) {
      const batchRes = await fetchIntakeBatchKeywordsForDispatch(sql, { workspaceId, intakeBatchId, folderId: null, globalFallbackSerpPins });
      ({ serpTargetRows, velocityTargetRows } = batchRes);
      if (runExpansionEnabled && workspaceId !== null && batchRes.batchRows.length > 0) {
        const eligible = batchRes.batchRows.filter((r) => !r.expansionBlockedByFolder);
        const expCfg = resolveStage0ExpansionConfig(env, eligible, workspaceId, intakeBatchId);
        const targetExpRows = Array.isArray(expCfg.eligibleRows) ? expCfg.eligibleRows : eligible;
        if (expCfg.shouldRun && targetExpRows.length > 0) { expansionTargetRows = targetExpRows; expansionCountry = expCfg.country; }
      }
    } else if (commaKeywords.length > 1) {
      const expansionTargets = [];
      for (const kwStr of commaKeywords) {
        const sw = await resolveKeywordCampaignSwitches(sql, kwStr, workspaceId);
        if (sw.foreignBlocked) continue;
        const canExpandKw = runExpansionEnabled && !sw.expansionBlockedByFolder && workspaceId !== null;
        const row = (canExpandKw || !sw.blocked) ? await ensureKeywordRow(sql, kwStr, maxSerpPins || globalFallbackSerpPins, workspaceId) : null;
        if (row && canExpandKw) expansionTargets.push(row);
        if (sw.blocked || !row) continue;
        if (sw.serpAllowed) serpTargetRows.push(row);
        if (sw.velocityAllowed) velocityTargetRows.push(row);
      }
      if (runExpansionEnabled && workspaceId !== null && expansionTargets.length > 0) {
        const expCfg = resolveStage0ExpansionConfig(env, expansionTargets, workspaceId);
        const targetExpRows = Array.isArray(expCfg.eligibleRows) ? expCfg.eligibleRows : expansionTargets;
        if (expCfg.shouldRun && targetExpRows.length > 0) { expansionTargetRows = targetExpRows; expansionCountry = expCfg.country; }
      }
    } else {
      [serpTargetRows, velocityTargetRows] = await Promise.all([
        fetchActiveSerpKeywords(sql, { workspaceId, globalFallbackSerpPins, forceRefresh, todayUtcIso }),
        fetchActiveVelocityKeywords(sql, { workspaceId })
      ]);
    }
    const hasExpansionTargets = expansionTargetRows.length > 0;
    if (hasExpansionTargets) expansionSummary = { enabled: true, deferred_to_stage1: true, target_count: expansionTargetRows.length, country: expansionCountry };
    if (!enableSerpHarvest) serpTargetRows = [];
    const existingDuePinsToday = (isSweepAll || velocityTargetRows.length > 0)
      ? await countDueVelocityPins(sql, { todayUtcIso, workspaceId, folderId: null, targetKeyword: isSweepAll ? '' : commaKeywords.join(','), intakeBatchId, velocityKeywordIds: velocityTargetRows.map((r) => r.id), forceRefresh, enforceDailyFreshnessCap, runStartedAt })
      : 0;
    if (serpTargetRows.length > 0 || velocityTargetRows.length > 0 || existingDuePinsToday > 0 || hasExpansionTargets) {
      if (enableSerpHarvest && serpTargetRows.length > 0) await waitForAuthCookies(serpTargetRows.map((r) => r.id));
      const sweepItemCount = Math.max(serpTargetRows.length, velocityTargetRows.length, expansionTargetRows.length);
      laneBudget = await applyOvernightBudgetCap(resolveFleetLaneBudget({ workflow: 'daily_pulse', triggerSource: env.TRIGGER_SOURCE || '', phase1bOnly: !enableSerpHarvest && !hasExpansionTargets, keywordCount: sweepItemCount, env }));
      const phase1aItems = Math.max(serpTargetRows.length, expansionTargetRows.length);
      const rawPhase1aWorkerCount = phase1aItems > 0 ? Math.min(phase1aItems, resolveOptionAShardCount({ workload: phase1aItems, itemsPerShard: 25, minShards: 1, maxShards: laneBudget.maxShards })) : 0;
      const phase1aWorkerCount = rawPhase1aWorkerCount > 0 ? Math.min(phase1aItems, await resolvePhase1ACookieAwareCap(sql, { plannedShards: rawPhase1aWorkerCount, workspaceId, serpKeywordIds: serpTargetRows.map((r) => r.id) })) : 0;
      const phase1bPlan = computePhase1BWorkloadPlan({ existingDuePinsToday, enableSerpHarvest, serpTargetRows, velocityTargetRows, explicitEnvSerpPins, fallbackTopN: globalFallbackSerpPins, maxShards: Math.min(laneBudget.maxShards, PHASE1B_ENVOY_MAX_SHARDS) });
      const phase1bWorkerCount = phase1bPlan.shardCount;
      const [topNExtra, idleLabel] = [`Top ${explicitEnvSerpPins ?? globalFallbackSerpPins}`, velocityTargetRows.length > 0 ? 'Velocity' : 'Standalone Velocity'];
      const commonSweepArgs = {
        mode, itemCount: sweepItemCount, hasDurableDbReloadKey: isSweepAll || Boolean(intakeBatchId), intakeBatchId, isSweepAll, ciRedact, commaKeywords,
        workspaceIdStr: workspaceId !== null ? String(workspaceId) : 'all', expansionCountry,
        resolvedMaxSerpPins: explicitEnvSerpPins !== null ? String(explicitEnvSerpPins) : '', resolvedMaxCatalogInspect: maxCatalogInspect
      };
      const mkSweepExtra = (total, isWorkStealing = false) => ({ w, serpChunk, expChunk }) => {
        const displayLabel = serpChunk.length > 0
          ? formatOpaqueShardLabel({ slot: w + 1, total, count: serpChunk.length, unit: 'kw', extra: topNExtra })
          : (expChunk.length > 0 ? formatOpaqueShardLabel({ slot: w + 1, total, count: expChunk.length, unit: 'kw', extra: 'Expand' }) : formatOpaqueShardLabel({ slot: w + 1, total, extra: idleLabel }));
        return {
          display_label: displayLabel, keyword: displayLabel,
          keyword_id: (isSweepAll && (total > 1 || isWorkStealing)) ? null : (serpChunk[0]?.id || expChunk[0]?.id || serpTargetRows[0]?.id || velocityTargetRows[0]?.id || expansionTargetRows[0]?.id || null),
          velocity_keywords_count: velocityTargetRows.length, due_velocity_pins_count: existingDuePinsToday, category: 'Global Pin Swarm'
        };
      };
      const usePhase1AWorkStealing = Boolean(isSweepAll && phase1aWorkerCount >= 1 && enableSerpHarvest && serpTargetRows.length > 0);
      if (phase1aWorkerCount > 0) phase1aMatrixTasks = buildBoundedShardedTasks({ ...commonSweepArgs, workerCount: phase1aWorkerCount, serpRows: serpTargetRows, velocityRows: [], expansionRows: expansionTargetRows, hasExpansionTargets, enableSerpHarvest, workStealingSerp: usePhase1AWorkStealing, buildExtraFields: mkSweepExtra(phase1aWorkerCount, usePhase1AWorkStealing) });
      if (phase1bWorkerCount > 0) matrixTasks = buildBoundedShardedTasks({ ...commonSweepArgs, workerCount: phase1bWorkerCount, serpRows: [], velocityRows: velocityTargetRows, expansionRows: [], hasExpansionTargets: false, enableSerpHarvest: false, buildExtraFields: mkSweepExtra(phase1bWorkerCount) });
    }
    manifestPayload = { workspaceId, folderId: null, intakeBatchId, serpKeywordIds: serpTargetRows.map((r) => r.id), velocityKeywordIds: velocityTargetRows.map((r) => r.id), expansionKeywordIds: expansionTargetRows.map((r) => r.id) };
    summaryDetails = { mode: `Global Two-Job Distributed Pin Swarm (1A:${phase1aMatrixTasks.length} / 1B:${matrixTasks.length})`, keywordsCount: serpTargetRows.length, keywordIds: serpTargetRows.map((r) => r.id), velocityKeywordsCount: velocityTargetRows.length, dueVelocityPinsCount: existingDuePinsToday, runnersAssigned: Math.max(phase1aMatrixTasks.length, matrixTasks.length) };
  } else {
    const out = await dispatchSinglePinPartitionMode(sql, sharedCtx);
    if (out.earlyResult) return out.earlyResult;
    ({ mode, phase1aMatrixTasks, matrixTasks, laneBudget, manifestPayload, summaryDetails, expansionSummary } = out);
  }

  let manifestKey = '';
  const hasSnapshotIds = Boolean(manifestPayload && (manifestPayload.serpKeywordIds.length > 0 || manifestPayload.velocityKeywordIds.length > 0 || manifestPayload.expansionKeywordIds.length > 0));
  const hasDispatchedTasks = phase1aMatrixTasks.length > 0 || matrixTasks.length > 0;
  const isOvernightZeroTaskResume = triggerSource === 'overnight' && !hasDispatchedTasks && !enableSerpHarvest;
  if (manifestPayload && (hasSnapshotIds || hasDispatchedTasks || isOvernightZeroTaskResume) && typeof sql === 'function') {
    if (hasDispatchedTasks && ['', 'manual', 'interactive', 'ui', 'api'].includes(triggerSource)) {
      await resetDailyPulseScopeResumeBudget(sql, { todayUtcIso, workspaceId: manifestPayload.workspaceId, folderId: manifestPayload.folderId, targetKeyword: isSweepAll ? '' : commaKeywords.join(','), intakeBatchId: manifestPayload.intakeBatchId }).catch((err) => {
        if (isFatalPgSqlError(err)) throw err;
        console.warn('[Stage 0] Resume counter reset warning:', redactSecrets(err?.message || String(err)));
      });
    }
    const manifestTriggerSource = triggerSource || 'manual';
    const manifestScopeKey = buildDailyPulseResumeScopeKey({ workspaceId: manifestPayload.workspaceId, folderId: manifestPayload.folderId, targetKeyword: isSweepAll ? '' : commaKeywords.join(','), intakeBatchId: manifestPayload.intakeBatchId });
    const rawGithubRunId = env.GITHUB_RUN_ID ?? null;
    const cleanGithubRunId = (rawGithubRunId !== null && rawGithubRunId !== undefined && typeof rawGithubRunId !== 'boolean' && String(rawGithubRunId).trim()) ? String(rawGithubRunId).trim().slice(0, 64) : null;
    manifestKey = buildDailyPulseManifestKey({ mode, workspaceId: manifestPayload.workspaceId, folderId: manifestPayload.folderId, intakeBatchId: manifestPayload.intakeBatchId });
    if (isOvernightZeroTaskResume) {
      const createdAt = new Date().toISOString();
      const zeroPayload = {
        version: 1, mode, workspace_id: manifestPayload.workspaceId ?? null, folder_id: manifestPayload.folderId ?? null,
        intake_batch_id: String(manifestPayload.intakeBatchId || '').trim(),
        serp_keyword_ids: [], velocity_keyword_ids: manifestPayload.velocityKeywordIds || [], expansion_keyword_ids: [],
        target_utc_date: todayUtcIso, trigger_source: manifestTriggerSource, scope_key: manifestScopeKey,
        ...(cleanGithubRunId ? { github_run_id: cleanGithubRunId } : {}),
        transient_deferred_count: 0, zero_tasks: true, run_started_at: runStartedAt || createdAt, created_at: createdAt
      };
      await sql`
        INSERT INTO trends_cache (cache_kind, country, filter_key, payload, expires_at, updated_at)
        VALUES (${TRENDS_CACHE_KINDS.DAILY_PULSE_MANIFEST}, 'GL', ${manifestKey}, ${jsonbParam(sql, zeroPayload)}, NOW() + INTERVAL '24 hours', NOW())
        ON CONFLICT (cache_kind, country, filter_key) DO UPDATE SET payload = EXCLUDED.payload, expires_at = EXCLUDED.expires_at, updated_at = NOW();`;
    } else {
      await saveDailyPulseManifestSnapshot(sql, { key: manifestKey, mode, ...manifestPayload, targetUtcDate: todayUtcIso, triggerSource: manifestTriggerSource, scopeKey: manifestScopeKey, githubRunId: env.GITHUB_RUN_ID || null, runStartedAt, env });
    }
  }

  const { matrixJson: phase1aMatrixJson } = serializeFleetMatrixJson(phase1aMatrixTasks, { label: 'phase1a_matrix_tasks' });
  const totalTaskCount = Math.max(phase1aMatrixTasks.length, matrixTasks.length);
  const planOut = await emitFleetShardPlanOutputs({
    mode, matrixTasks, githubOutputPath, stepSummaryPath,
    stepSummaryMarkdown: stepSummaryPath ? buildDispatchStepSummary({ mode, matrixTasks, phase1aMatrixTasks, summaryDetails, globalFallbackSerpPins, laneBudget }) : '',
    extraOutputs: { phase1a_task_count: String(phase1aMatrixTasks.length), phase1a_matrix_tasks: phase1aMatrixJson, phase1b_task_count: String(matrixTasks.length), manifest_key: manifestKey }
  });
  if (totalTaskCount !== matrixTasks.length) await writeGitHubOutput('task_count', String(totalTaskCount), githubOutputPath);
  return { mode: planOut.mode, taskCount: totalTaskCount, matrixTasks: planOut.matrixTasks, phase1aTaskCount: phase1aMatrixTasks.length, phase1aMatrixTasks, phase1bTaskCount: matrixTasks.length, manifestKey, laneBudget, expansionSummary, authCooldownWait };
}
